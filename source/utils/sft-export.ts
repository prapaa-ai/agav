import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ContentBlock, Message, ToolSchema } from "../providers/types.js";
import { isInternalUserMessage } from "../agent/internal-prompts.js";
import { createExportRedactor } from "./export-redaction.js";

export interface OpenAIFunctionTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type OpenAIUserContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type OpenAIChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | OpenAIUserContentPart[] }
  | { role: "assistant"; reasoning_content?: string; content?: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: "tool"; tool_call_id: string; name?: string; content: string };

export interface OpenAISftRecord {
  messages: OpenAIChatMessage[];
  tools?: OpenAIFunctionTool[];
}

export type SftExportFormat = "openai" | "distillation";

export interface SftExportOptions {
  /** Defaults to distillation, which retains provider reasoning and trailing context. */
  format?: SftExportFormat;
  systemPrompt?: string;
  tools?: ToolSchema[];
  sanitize?: boolean;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /** Only include messages added after a `/branch` fork point. */
  branchOnly?: boolean;
}

export interface SftReasoningCoverage {
  /** Assistant turns emitted into the record. */
  assistantTurns: number;
  /** Emitted assistant turns that carry `reasoning_content`. */
  withReasoning: number;
  /** Emitted turns without reasoning text whose provider returned hidden (signature-only or redacted) thinking. */
  hidden: number;
}

export interface SftExportResult {
  /** Null when filtering and projection leave no trainable assistant turn. */
  record: OpenAISftRecord | null;
  omissions: { imagePayloads: number };
  reasoning: SftReasoningCoverage;
}

/** Explain a distillation export without traces. Not applicable to OpenAI SFT, which omits reasoning by design. */
export function describeMissingReasoning(coverage: SftReasoningCoverage): string | undefined {
  if (coverage.assistantTurns === 0 || coverage.withReasoning > 0) return undefined;
  const turns = coverage.assistantTurns === 1 ? "the only assistant turn" : `all ${coverage.assistantTurns} assistant turns`;
  const cause = coverage.hidden > 0
    ? `${coverage.hidden} had reasoning the provider hid (signature-only thinking), so no text was saved.`
    : "The model returned no reasoning text, or the session was recorded before reasoning capture.";
  return `No reasoning traces: reasoning_content is missing from ${turns}. ${cause}`;
}

/**
 * Extract the full reasoning trace for an assistant message across all providers.
 *
 * New turns persist `message.reasoning` directly from `thinking_delta` /
 * `thinking_block` across every provider (Anthropic, OpenAI, Gemini, Vertex AI,
 * DeepSeek, OpenRouter, NVIDIA, Ollama). Legacy saved sessions fall back to
 * Claude `thinking` blocks or Gemini `geminiRawTurnParts` thought parts.
 */
export function extractMessageReasoning(message: Message): string | undefined {
  if (typeof message.reasoning === "string" && message.reasoning.length > 0) {
    return message.reasoning;
  }

  const claudeThinking = message.content
    .filter((block) => block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0)
    .map((block) => block.thinking!)
    .join("");
  if (claudeThinking.length > 0) return claudeThinking;

  for (const block of message.content) {
    const rawParts = block.providerMetadata?.geminiRawTurnParts;
    if (!Array.isArray(rawParts)) continue;
    const geminiThoughts = rawParts
      .filter((part): part is { thought: true; text: string } =>
        Boolean(part)
        && typeof part === "object"
        && (part as { thought?: unknown }).thought === true
        && typeof (part as { text?: unknown }).text === "string"
        && (part as { text: string }).text.length > 0)
      .map((part) => part.text)
      .join("");
    if (geminiThoughts.length > 0) return geminiThoughts;
  }

  return undefined;
}

function collectToolResultStrings(block: ContentBlock, textFn: (value: string) => string): string[] {
  const structured = block.toolResultContent?.flatMap((item) => collectToolResultStrings(item, textFn)) ?? [];
  const plain = block.toolResult !== undefined ? textFn(block.toolResult) : undefined;
  const mirror = plain !== undefined && structured.length > 0
    && (structured.join("") === plain || structured.join("\n") === plain);
  if (mirror) {
    return block.type === "text" && block.text !== undefined ? [textFn(block.text), plain] : [plain];
  }
  return [
    ...(block.type === "text" && block.text !== undefined ? [textFn(block.text)] : []),
    ...(plain !== undefined ? [plain] : []),
    ...structured,
  ];
}

function collectNestedImages(blocks: ContentBlock[] | undefined): ContentBlock[] {
  if (!blocks?.length) return [];
  const images: ContentBlock[] = [];
  for (const block of blocks) {
    if (block.type === "image" && block.imageData) images.push(block);
    if (block.toolResultContent?.length) images.push(...collectNestedImages(block.toolResultContent));
  }
  return images;
}

/** Match positions, not IDs or block identities: providers can reuse either. The
 * map iterates in reply order; its keys index the originating assistant turn. */
function matchToolCycle(messages: Message[], index: number, include: (msg: Message) => boolean) {
  const pending = new Map<string, number[]>();
  const uses = messages[index].content;
  // Build stacks backwards so the first result consumes the first use of its ID.
  for (let i = uses.length - 1; i >= 0; i--) {
    const use = uses[i];
    if (use.type !== "tool_use" || !use.toolCallId || !use.toolName) continue;
    const positions = pending.get(use.toolCallId);
    if (positions) positions.push(i);
    else pending.set(use.toolCallId, [i]);
  }
  const matched = new Map<number, ContentBlock>();
  for (let i = index + 1; pending.size && i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "user" || !include(msg)) break;
    for (const result of msg.content) {
      if (result.type !== "tool_result" || !result.toolCallId) continue;
      const positions = pending.get(result.toolCallId);
      if (!positions) continue;
      matched.set(positions.pop()!, result);
      if (!positions.length) pending.delete(result.toolCallId);
    }
    // A mixed turn delivers its tool results before the ordinary user content.
    if (msg.content.some(block => block.type !== "tool_result")) break;
  }
  return matched;
}

/** Keep original identifiers where possible. Redacted/invalid values need a
 * protocol-safe alias rather than the text redactor's shared ***REDACTED***. */
function identifierAllocator(prefix: string, originals: Set<string>, keep: (raw: string) => boolean) {
  const used = new Set<string>();
  let sequence = 0;
  return (raw: string) => {
    let value = raw;
    if (!keep(raw) || used.has(raw)) {
      const base = `${prefix}_${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
      value = base;
      while (used.has(value) || originals.has(value)) value = `${base}_${++sequence}`;
    }
    used.add(value);
    return value;
  };
}

function toOpenAITools(
  tools: ToolSchema[] | undefined,
  nameFn: (name: string) => string,
  textFn: (value: string) => string,
  valueFn: (value: unknown) => unknown,
): OpenAIFunctionTool[] {
  if (!tools?.length) return [];
  return tools.map((schema) => ({
    type: "function",
    function: {
      name: nameFn(schema.name),
      description: textFn(schema.description),
      parameters: valueFn(structuredClone(schema.inputSchema)) as Record<string, unknown>,
    },
  }));
}

/**
 * Convert an Agav conversation into a single OpenAI tool-calling SFT/distillation
 * training record (`{ messages, tools? }`). Only distillation records include
 * reasoning_content; OpenAI records end at the last observed assistant target.
 */
export function buildOpenAISftRecord(
  messages: Message[],
  options: SftExportOptions = {},
): SftExportResult {
  const strict = options.format === "openai";
  const sanitize = options.sanitize === true;
  const redactor = sanitize
    ? createExportRedactor(options.homeDir ?? homedir(), options.platform)
    : undefined;
  const textFn = (value: string) => (redactor ? redactor.text(value) : value);
  const valueFn = (value: unknown) => (redactor ? redactor.value(value) : value);
  const omissions = { imagePayloads: 0 };
  const reasoningCoverage: SftReasoningCoverage = { assistantTurns: 0, withReasoning: 0, hidden: 0 };

  const include = (msg: Message) => (!options.branchOnly || !msg.inherited) && !isInternalUserMessage(msg);
  // Reserve even later literals so an alias never forces an unrelated tool to be renamed.
  const rawNames = new Set(options.tools?.map(tool => tool.name));
  const rawIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !include(msg)) continue;
    for (const block of msg.content) {
      if (block.type !== "tool_use") continue;
      if (block.toolName) rawNames.add(block.toolName);
      if (block.toolCallId) rawIds.add(block.toolCallId);
    }
  }
  function keepIdentifier(raw: string, maxLength: number): boolean {
    if (!strict && !sanitize) return true;
    if (!raw.length || raw.length > maxLength || /[^a-zA-Z0-9_-]/.test(raw)) return false;
    if (redactor) {
      // Underscores are word characters to the prose redactor, but separators
      // in MCP tool names and Ollama's call_<tool name>_<index> IDs.
      for (let i = 0; i < raw.length; i++) {
        if (i && raw[i - 1] !== "_") continue;
        const suffix = raw.slice(i);
        if (redactor.text(suffix) !== suffix) return false;
      }
    }
    return true;
  }
  const allocateId = identifierAllocator("call", rawIds, raw => keepIdentifier(raw, 40));
  const allocateName = identifierAllocator("tool", rawNames, raw => keepIdentifier(raw, 64));
  const names = new Map<string, string>();
  const nameFn = (raw: string) => {
    if (!names.has(raw)) names.set(raw, allocateName(raw));
    return names.get(raw)!;
  };
  const outMessages: OpenAIChatMessage[] = [];
  let targetEnd = 0;

  for (const [index, msg] of messages.entries()) {
    if (!include(msg)) continue;
    if (msg.role === "assistant") {
      const rawReasoning = strict ? undefined : extractMessageReasoning(msg);
      const reasoning = rawReasoning ? textFn(rawReasoning) : undefined;
      const assistantText = msg.content
        .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.length > 0)
        .map((block) => textFn(block.text!))
        .join("");

      const matched = matchToolCycle(messages, index, include);
      const calls = new Map<number, OpenAIToolCall>();
      for (const [i, block] of msg.content.entries()) {
        if (!matched.has(i)) continue;
        calls.set(i, {
          id: allocateId(block.toolCallId!),
          type: "function",
          function: {
            name: nameFn(block.toolName!),
            arguments: JSON.stringify(valueFn(structuredClone(block.toolInput ?? {}))),
          },
        });
      }
      if (!calls.size && !assistantText.trim() && !reasoning?.trim()) continue;

      reasoningCoverage.assistantTurns++;
      if (reasoning) reasoningCoverage.withReasoning++;
      else if (!strict && msg.content.some((block) => block.type === "redacted_thinking" || block.type === "thinking")) reasoningCoverage.hidden++;
      const content = assistantText || !calls.size ? assistantText : null;
      outMessages.push({
        role: "assistant",
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(!strict || content !== null ? { content } : {}),
        ...(calls.size ? { tool_calls: [...calls.values()] } : {}),
      });
      targetEnd = outMessages.length;

      const previewImages: ContentBlock[] = [];
      for (const [i, result] of matched) {
        const call = calls.get(i)!;
        outMessages.push({
          role: "tool",
          tool_call_id: call.id,
          ...(!strict ? { name: call.function.name } : {}),
          content: collectToolResultStrings(result, textFn).join("\n"),
        });
        previewImages.push(...collectNestedImages(result.toolResultContent));
      }

      if (previewImages.length > 0) {
        if (sanitize) {
          omissions.imagePayloads += previewImages.length;
        } else {
          outMessages.push({
            role: "user",
            content: [
              { type: "text", text: "Visual previews returned by the preceding tool results." },
              ...previewImages.map((image): OpenAIUserContentPart => ({
                type: "image_url",
                image_url: { url: `data:${image.imageMediaType ?? "image/jpeg"};base64,${image.imageData}` },
              })),
            ],
          });
        }
      }

      continue;
    }

    if (msg.role === "user") {
      const nonToolBlocks = msg.content.filter((block) => block.type !== "tool_result");
      if (nonToolBlocks.length === 0) continue;

      const userImages = nonToolBlocks.filter((block) => block.type === "image" && Boolean(block.imageData));
      const userTexts = nonToolBlocks
        .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.length > 0)
        .map((block) => textFn(block.text!));

      if (userImages.length > 0 && sanitize) {
        omissions.imagePayloads += userImages.length;
      }

      if (userImages.length > 0 && !sanitize) {
        const parts: OpenAIUserContentPart[] = [];
        for (const block of nonToolBlocks) {
          if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
            parts.push({ type: "text", text: textFn(block.text) });
          } else if (block.type === "image" && block.imageData) {
            parts.push({
              type: "image_url",
              image_url: { url: `data:${block.imageMediaType ?? "image/png"};base64,${block.imageData}` },
            });
          }
        }
        if (parts.length > 0) outMessages.push({ role: "user", content: parts });
      } else if (userTexts.length > 0) {
        outMessages.push({ role: "user", content: userTexts.join("\n") });
      }
    }
  }

  if (!targetEnd) {
    return { record: null, omissions, reasoning: reasoningCoverage };
  }

  // A final tool call is itself an OpenAI SFT target. Its result was observed
  // (never synthesize one) but belongs after the target, not in the prompt.
  if (strict) outMessages.length = targetEnd;
  const systemPrompt = options.systemPrompt ? textFn(options.systemPrompt) : undefined;
  const finalMessages: OpenAIChatMessage[] = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...outMessages]
    : outMessages;
  const tools = toOpenAITools(options.tools, nameFn, textFn, valueFn);

  return {
    record: {
      messages: finalMessages,
      ...(tools.length > 0 ? { tools } : {}),
    },
    omissions,
    reasoning: reasoningCoverage,
  };
}

/** Serialize one or more OpenAI SFT records as strict JSONL (one JSON object per line). */
export function formatOpenAISftJsonl(records: OpenAISftRecord[]): string {
  if (records.length === 0) return "";
  return records
    .map((record) => JSON.stringify(record).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029"))
    .join("\n") + "\n";
}

/** Atomically write a JSONL export file with owner-only permissions on POSIX. */
export async function writeSftJsonlFile(path: string, content: string): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(dirname(path), ".agav-sft-"));
  try {
    const temporaryPath = join(temporaryDirectory, "export.jsonl");
    await writeFile(temporaryPath, content, { encoding: "utf-8", mode: 0o600 });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
