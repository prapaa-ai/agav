import { open, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import type { ContentBlock, Message } from "../providers/types.js";
import { loadSession } from "../config/history.js";
import { expandHome } from "../config/config.js";
import { stripTerminalLinks } from "../utils/hyperlink.js";
import { isInternalUserMessage } from "../agent/internal-prompts.js";
import { createExportRedactor } from "../utils/export-redaction.js";
import { buildOpenAISftRecord, describeMissingReasoning, formatOpenAISftJsonl } from "../utils/sft-export.js";

const USAGE = "Usage: /export [json|jsonl|openai|--full] [sanitize|--sanitize] [--branch-only] [--dir <directory>]\n\n"
  + "  /export                 Markdown preview (existing format)\n"
  + "  /export --full          Markdown with complete retained tool text\n"
  + "  /export json            Structured retained conversation\n"
  + "  /export jsonl           Distillation JSONL with reasoning_content when recorded\n"
  + "  /export openai          Strict OpenAI SFT JSONL without reasoning_content\n"
  + "  /export sanitize        Markdown with best-effort redaction\n"
  + "  /export json sanitize   JSON with best-effort redaction\n"
  + "  /export jsonl sanitize  Distillation JSONL with best-effort redaction\n"
  + "  /export openai sanitize Strict OpenAI SFT JSONL with best-effort redaction\n"
  + "  /export --branch-only   Only messages added to the active branch\n"
  + "  /export --dir <path>    Save into an existing directory (quote paths with spaces)\n\n"
  + "Saves a timestamped file in the working directory, or in --dir. Options may appear in either order.\n"
  + "Both JSONL formats include the system prompt and tool schemas when recorded. JSON preserves retained tool data; Markdown previews tool inputs/results unless --full is set.\n"
  + "Sanitization masks common credentials and home paths, and omits image bytes from JSON/JSONL. Review before sharing; arbitrary secrets and personal data may remain.\n"
  + "JSON excludes opaque provider replay metadata and is not a session backup. See the Sessions and Memory guide for schemas.";

interface ExportBlock extends Omit<ContentBlock, "providerMetadata" | "toolResultContent"> {
  toolResultContent?: ExportBlock[];
  imageDataOmitted?: true;
}

interface ExportMessage extends Omit<Message, "content" | "internal" | "inherited"> {
  content: ExportBlock[];
}

function projectMessages(messages: Message[], sanitize: boolean) {
  const omissions = { imagePayloads: 0, providerMetadata: 0 };
  const redactor = sanitize ? createExportRedactor(homedir()) : undefined;
  const text = (value: string) => redactor ? redactor.text(value) : value;

  function block(source: ContentBlock): ExportBlock {
    const result: ExportBlock = { type: source.type };
    for (const key of ["text", "thinking", "toolCallId", "toolName", "toolResult", "imageMediaType"] as const) {
      if (source[key] !== undefined) result[key] = text(source[key]);
    }
    for (const key of ["imageWidth", "imageHeight"] as const) {
      if (source[key] !== undefined) result[key] = source[key];
    }
    if (source.isError !== undefined) result.isError = source.isError;
    if (source.toolInput !== undefined) {
      const input = structuredClone(source.toolInput);
      result.toolInput = (redactor ? redactor.value(input) : input) as Record<string, unknown>;
    }
    if (source.toolResultContent !== undefined) result.toolResultContent = source.toolResultContent.map(block);
    if (source.providerMetadata !== undefined) omissions.providerMetadata++;
    if (source.imageData !== undefined) {
      if (sanitize) {
        result.imageDataOmitted = true;
        omissions.imagePayloads++;
      } else {
        result.imageData = source.imageData;
      }
    }
    return result;
  }

  const projected: ExportMessage[] = messages.map((source) => ({
    role: source.role,
    content: source.content.map(block),
    ...(source.reasoning !== undefined ? { reasoning: text(source.reasoning) } : {}),
    ...(source.displayText !== undefined ? { displayText: text(source.displayText) } : {}),
    ...(source.sourceText !== undefined ? { sourceText: text(source.sourceText) } : {}),
    ...(source.invocationReason ? { invocationReason: {
      source: source.invocationReason.source,
      detail: text(source.invocationReason.detail),
    } } : {}),
  }));
  return { messages: projected, omissions, text };
}

/** The first 500 code units, or one less where that would cut a surrogate pair in two. */
function previewOf(text: string): string {
  const cut = /[\uD800-\uDBFF]/.test(text.charAt(499)) && /[\uDC00-\uDFFF]/.test(text.charAt(500));
  return text.slice(0, cut ? 499 : 500);
}

function quotedCode(text: string): string {
  // Markdown ends a line at a lone carriage return too.
  text = text.replace(/\r\n?/g, "\n");
  // Use a fence longer than any backtick run in the retained tool text.
  let length = 3;
  for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
  const fence = "`".repeat(length);
  return [fence, ...text.split("\n"), fence].map((line) => `> ${line}`).join("\n") + "\n";
}

function toolResultText(block: ExportBlock): string[] {
  const structured = block.toolResultContent?.flatMap(toolResultText) ?? [];
  const plain = block.toolResult;
  // Hooks include their own line breaks; other result blocks may need a separator.
  const mirror = plain !== undefined && structured.length > 0
    && (structured.join("") === plain || structured.join("\n") === plain);
  if (mirror) return block.type === "text" && block.text !== undefined ? [block.text, plain] : [plain];
  return [
    ...(block.type === "text" && block.text !== undefined ? [block.text] : []),
    ...(plain !== undefined ? [plain] : []),
    ...structured,
  ];
}

function markdown(messages: ExportMessage[], model: string, provider: string, exportedAt: string, full: boolean, branchSessionId?: string): string {
  const lines: string[] = [];
  lines.push("# Agav Conversation\n");
  lines.push(`**Model:** ${model}  `);
  lines.push(`**Provider:** ${provider}  `);
  lines.push(`**Date:** ${exportedAt}\n`);
  if (branchSessionId) lines.push(`**Branch session ID:** ${branchSessionId}\n`);
  if (full) lines.push("*Full Markdown includes retained tool text; images are omitted.*\n");
  lines.push("---\n");

  for (const msg of messages) {
    if (msg.role === "user") {
      const text = stripTerminalLinks(msg.displayText ?? msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n"));
      const toolResults = msg.content.filter((b) => b.type === "tool_result");

      if (text) {
        lines.push(`## You\n\n${text}\n`);
      }
      for (const tr of toolResults) {
        lines.push(`> **Tool Result** (${tr.toolCallId}): ${tr.isError ? "ERROR" : "OK"}`);
        if (full) {
          lines.push(quotedCode(toolResultText(tr).join("\n")));
        } else {
          lines.push(quotedCode(previewOf(tr.toolResult ?? "")));
        }
      }
    } else if (msg.role === "assistant") {
      const text = msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      const toolCalls = msg.content.filter((b) => b.type === "tool_use");

      lines.push(`## Agav\n`);
      if (text) lines.push(`${text}\n`);
      for (const tc of toolCalls) {
        if (full) {
          lines.push(`> **${tc.toolName}**`);
          lines.push(quotedCode(JSON.stringify(tc.toolInput, null, 2) ?? ""));
        } else {
          lines.push(`> **${tc.toolName}** \`${JSON.stringify(tc.toolInput).slice(0, 200)}\`\n`);
        }
      }
    }
  }

  return lines.join("\n");
}

// Splits on whitespace, honouring "double" and 'single' quotes. Returns undefined for an unmatched quote.
function splitArgs(args: string): string[] | undefined {
  if (/["']/.test(args.replace(/"[^"]*"|'[^']*'/g, ""))) return undefined;
  const tokens = args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  return tokens.map((token) => token.replace(/"([^"]*)"|'([^']*)'/g, (_, double: string | undefined, single: string | undefined) => double ?? single ?? ""));
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}

class PartialExportError extends Error {
  constructor(readonly path: string) { super("Partial export could not be removed"); }
}

async function saveExport(directory: string, stem: string, extension: string, output: string): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const path = join(directory, `${stem}${attempt ? `-${attempt}` : ""}.${extension}`);
    let file;
    try {
      file = await open(path, "wx", 0o600);
    } catch (error) {
      if (errorCode(error) === "EEXIST") continue;
      throw error;
    }
    try {
      await file.writeFile(output, "utf8");
      await file.close();
      return path;
    } catch (error) {
      await file.close().catch(() => {});
      // Only a successful exclusive open authorizes removal of this partial file.
      try {
        await unlink(path);
      } catch (cleanupError) {
        if (errorCode(cleanupError) !== "ENOENT") throw new PartialExportError(path);
      }
      throw error;
    }
  }
  throw Object.assign(new Error("Export filename collisions"), { code: "EEXIST" });
}

export const exportCommand: SlashCommand = {
  name: "export",
  description: "Export the conversation as Markdown, JSON, distillation JSONL, or strict OpenAI SFT JSONL",
  argumentHint: "[json|jsonl|openai|--full] [sanitize] [--branch-only] [--dir <directory>]",
  usage: USAGE,
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const options = splitArgs(args);
    if (!options) return { type: "message", text: `Unmatched quote in export options.\n\n${USAGE}` };
    let dirArg: string | undefined;
    const dirIndex = options.findIndex(option => option === "--dir" || option.startsWith("--dir="));
    if (dirIndex !== -1) {
      const option = options[dirIndex];
      const inlineValue = option.startsWith("--dir=");
      dirArg = inlineValue ? option.slice("--dir=".length) : options[dirIndex + 1];
      if (!dirArg || dirArg.startsWith("-")) {
        return { type: "message", text: `--dir needs a directory path that does not start with an option.\n\n${USAGE}` };
      }
      options.splice(dirIndex, inlineValue ? 1 : 2);
    }
    if (options.some((option) => !["json", "jsonl", "openai", "sanitize", "--sanitize", "--help", "--full", "--branch-only"].includes(option))) {
      return { type: "message", text: `Unknown export option.\n\n${USAGE}` };
    }
    if (options.includes("--help")) return { type: "message", text: USAGE };
    const json = options.includes("json");
    const distillation = options.includes("jsonl");
    const openai = options.includes("openai");
    const jsonl = distillation || openai;
    const full = options.includes("--full");
    if ((json && jsonl) || (distillation && openai)) {
      return { type: "message", text: "Choose only one export format: json, jsonl, openai, or Markdown." };
    }
    if (json && full) {
      return { type: "message", text: "JSON already preserves retained tool data. Use --full only with Markdown." };
    }
    if (jsonl && full) {
      return { type: "message", text: "JSONL already preserves full tool data. Use --full only with Markdown." };
    }
    const sanitize = options.includes("sanitize") || options.includes("--sanitize");
    const branchOnly = options.includes("--branch-only");
    const includeMessage = (message: Message) => (!branchOnly || !message.inherited) && !isInternalUserMessage(message);
    const emptyMessage = branchOnly ? "No new branch messages to export." : "No messages to export.";
    const { currentSessionId, conversation } = context;
    const branchSessionId = branchOnly ? currentSessionId : undefined;
    const branchUnavailable = "Branch-only export requires an active session with recorded fork metadata. Use /branch <name> to create one.";
    if (branchOnly && !branchSessionId) return { type: "message", text: branchUnavailable };

    // Validate the destination before any conversation work or file creation.
    let directory = process.cwd();
    if (dirArg !== undefined) {
      const target = resolve(process.cwd(), expandHome(dirArg));
      const info = await stat(target).catch(() => undefined);
      if (!info?.isDirectory()) {
        return { type: "message", text: `Export directory does not exist or is not a directory: ${target}\nNo export file was created.`, preservePaths: true };
      }
      directory = target;
    }

    let output: string;
    let stem: string;
    let compacted: boolean;
    let imagePayloads = 0;
    let reasoningWarning: string | undefined;
    try {
      const now = new Date();
      // History I/O may overlap a turn or session switch. Capture all live inputs
      // for the selected format before consulting the saved record.
      if (jsonl) {
        // getTranscript and getTools return deep copies; getMessages alone does not.
        const transcript = conversation.getTranscript?.() ?? structuredClone(conversation.getMessages());
        compacted = !(conversation.isTranscriptComplete ?? !conversation.wasCompacted);
        const systemPrompt = conversation.getSystemPrompt?.();
        const tools = conversation.getTools?.();
        const savedSession = currentSessionId && (branchOnly || systemPrompt === undefined || tools === undefined)
          ? await loadSession(currentSessionId) : null;
        if (branchOnly && savedSession?.branchMarkers !== true) return { type: "message", text: branchUnavailable };
        const sft = buildOpenAISftRecord(transcript, {
          format: openai ? "openai" : "distillation",
          systemPrompt: systemPrompt ?? savedSession?.systemPrompt,
          tools: tools ?? savedSession?.tools,
          sanitize,
          branchOnly,
        });
        if (!sft.record) {
          const text = transcript.some(includeMessage) ? "No trainable assistant turn to export." : emptyMessage;
          return { type: "message", text };
        }
        imagePayloads = sft.omissions.imagePayloads;
        if (distillation) reasoningWarning = describeMissingReasoning(sft.reasoning);
        output = formatOpenAISftJsonl([sft.record]);
      } else {
        const messages = conversation.getMessages().filter(includeMessage);
        const snapshot = projectMessages(messages, sanitize);
        const model = snapshot.text(context.config.model);
        const provider = snapshot.text(context.config.provider);
        compacted = conversation.wasCompacted;
        imagePayloads = snapshot.omissions.imagePayloads;
        const usage = json ? context.getDebugState()?.tokenUsage : undefined;
        const tokenUsage = usage && {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
        };
        if (branchSessionId && (await loadSession(branchSessionId))?.branchMarkers !== true) {
          return { type: "message", text: branchUnavailable };
        }
        if (!messages.length) return { type: "message", text: emptyMessage };
        if (json) {
          output = JSON.stringify({
            schemaVersion: 1,
            model,
            provider,
            exportedAt: now.toISOString(),
            scope: branchOnly ? "branch-only" : "retained-conversation",
            ...(branchSessionId ? { sessionId: branchSessionId } : {}),
            compacted,
            sanitized: sanitize,
            tokenUsage,
            omissions: snapshot.omissions,
            messages: snapshot.messages,
          }, null, 2) + "\n";
        } else {
          output = markdown(snapshot.messages, model, provider, now.toISOString(), full, branchSessionId);
        }
      }
      stem = `agav-export-${now.getTime()}${sanitize ? "-sanitized" : ""}`;
    } catch {
      return { type: "message", text: "Could not prepare the conversation for export. No export file was created." };
    }

    try {
      const extension = jsonl ? "jsonl" : json ? "json" : "md";
      const formatLabel = openai ? "OpenAI SFT JSONL" : distillation ? "distillation JSONL" : json ? "JSON" : "Markdown";
      const path = await saveExport(directory, stem, extension, output);
      const lines = [json || jsonl || sanitize
        ? `Exported ${sanitize ? "sanitized " : ""}${formatLabel} to ${path}`
        : `Exported to ${path}`];
      if (sanitize) lines.push("Best-effort redaction applied to common credentials and home paths. Review before sharing.");
      if ((json || jsonl) && imagePayloads) lines.push(`Omitted ${imagePayloads} image payload(s); image contents cannot be sanitized.`);
      if (compacted) lines.push("Earlier messages were compacted; this export contains only the retained conversation.");
      if (reasoningWarning) lines.push(reasoningWarning);
      return { type: "message", text: lines.join("\n"), preservePaths: true };
    } catch (error) {
      if (error instanceof PartialExportError) {
        return { type: "message", text: `Export failed. A partial file may remain at ${error.path}; remove it before sharing.`, preservePaths: true };
      }
      const code = errorCode(error);
      const reason = code === "EACCES" || code === "EPERM" || code === "EROFS"
        ? "The working directory is not writable. Check its permissions and try again."
        : code === "ENOSPC" || code === "EDQUOT" ? "Free some disk space and try again."
        : code === "EEXIST" ? "Export filenames are already in use. Try again."
        : "Check the working directory and available disk space, then try again.";
      return { type: "message", text: `Could not save the export. ${reason}`, preservePaths: true };
    }
  },
};
