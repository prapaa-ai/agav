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
  | { role: "assistant"; reasoning_content?: string; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: "tool"; tool_call_id: string; name?: string; content: string };

export interface OpenAISftRecord {
  messages: OpenAIChatMessage[];
  tools?: OpenAIFunctionTool[];
}

export interface SftExportOptions {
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
  record: OpenAISftRecord | null;
  omissions: { imagePayloads: number };
  reasoning: SftReasoningCoverage;
}

/** Explain an export without any reasoning traces; undefined when traces exist or nothing was exported. */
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

function toOpenAITools(
  tools: ToolSchema[] | undefined,
  textFn: (value: string) => string,
  valueFn: (value: unknown) => unknown,
): OpenAIFunctionTool[] {
  if (!tools?.length) return [];
  return tools.map((schema) => ({
    type: "function",
    function: {
      name: schema.name,
      description: textFn(schema.description),
      parameters: valueFn(structuredClone(schema.inputSchema)) as Record<string, unknown>,
    },
  }));
}

/**
 * Convert an Agav conversation into a single OpenAI tool-calling SFT/distillation
 * training record (`{ messages, tools? }`), preserving full reasoning traces on
 * assistant turns (`reasoning_content`) and enforcing valid tool-call/result pairing.
 */
export function buildOpenAISftRecord(
  messages: Message[],
  options: SftExportOptions = {},
): SftExportResult {
  const sanitize = options.sanitize === true;
  const redactor = sanitize
    ? createExportRedactor(options.homeDir ?? homedir(), options.platform)
    : undefined;
  const textFn = (value: string) => (redactor ? redactor.text(value) : value);
  const valueFn = (value: unknown) => (redactor ? redactor.value(value) : value);
  const omissions = { imagePayloads: 0 };
  const reasoningCoverage: SftReasoningCoverage = { assistantTurns: 0, withReasoning: 0, hidden: 0 };

  const filtered = messages.filter((message) =>
    (!options.branchOnly || !message.inherited) && !isInternalUserMessage(message));

  // Only emit tool calls that have a matching tool_result later in the slice so
  // interrupted or truncated conversations never produce dangling tool_calls.
  const answeredToolCallIds = new Set<string>();
  const seenToolUses = new Set<string>();
  for (const msg of filtered) {
    if (msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "tool_use" && block.toolCallId && block.toolName) {
          seenToolUses.add(block.toolCallId);
        }
      }
    } else if (msg.role === "user") {
      for (const block of msg.content) {
        if (block.type === "tool_result" && block.toolCallId && seenToolUses.has(block.toolCallId)) {
          answeredToolCallIds.add(block.toolCallId);
        }
      }
    }
  }

  const emittedToolCallNames = new Map<string, string>();
  const outMessages: OpenAIChatMessage[] = [];

  for (const msg of filtered) {
    if (msg.role === "assistant") {
      const rawReasoning = extractMessageReasoning(msg);
      const reasoning = rawReasoning ? textFn(rawReasoning) : undefined;
      const assistantText = msg.content
        .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.length > 0)
        .map((block) => textFn(block.text!))
        .join("");

      const toolCalls: OpenAIToolCall[] = [];
      for (const block of msg.content) {
        if (block.type !== "tool_use" || !block.toolCallId || !block.toolName) continue;
        if (!answeredToolCallIds.has(block.toolCallId)) continue;
        const clonedInput = block.toolInput !== undefined ? structuredClone(block.toolInput) : {};
        const safeInput = valueFn(clonedInput);
        emittedToolCallNames.set(block.toolCallId, block.toolName);
        toolCalls.push({
          id: block.toolCallId,
          type: "function",
          function: {
            name: block.toolName,
            arguments: JSON.stringify(safeInput ?? {}),
          },
        });
      }

      if (toolCalls.length === 0 && assistantText.length === 0 && !reasoning) continue;

      reasoningCoverage.assistantTurns++;
      if (reasoning) reasoningCoverage.withReasoning++;
      else if (msg.content.some((block) => block.type === "redacted_thinking" || block.type === "thinking")) reasoningCoverage.hidden++;
      outMessages.push({
        role: "assistant",
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        content: toolCalls.length > 0 ? (assistantText.length > 0 ? assistantText : null) : assistantText,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    if (msg.role === "user") {
      const toolResults = msg.content.filter((block) => block.type === "tool_result");
      const previewImages: ContentBlock[] = [];

      for (const tr of toolResults) {
        const nestedImages = collectNestedImages(tr.toolResultContent);
        if (!tr.toolCallId || !emittedToolCallNames.has(tr.toolCallId)) continue;
        const toolName = emittedToolCallNames.get(tr.toolCallId);
        const content = collectToolResultStrings(tr, textFn).join("\n");
        outMessages.push({
          role: "tool",
          tool_call_id: tr.toolCallId,
          ...(toolName ? { name: toolName } : {}),
          content,
        });
        previewImages.push(...nestedImages);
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

  if (outMessages.length === 0) {
    return { record: null, omissions, reasoning: reasoningCoverage };
  }

  const systemPrompt = options.systemPrompt ? textFn(options.systemPrompt) : undefined;
  const finalMessages: OpenAIChatMessage[] = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...outMessages]
    : outMessages;
  const tools = toOpenAITools(options.tools, textFn, valueFn);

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
