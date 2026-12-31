import { marked, type Tokens } from "marked";
import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import { isInternalUserMessage } from "../agent/internal-prompts.js";
import { writeClipboard } from "../ink/termio/clipboard.js";
import type { Message } from "../providers/types.js";

/**
 * Every code token marked emits, in document order. Marked also emits indented
 * and unclosed code tokens; only a token with a closing fence is `complete`.
 */
export function codeBlocks(text: string): { text: string; complete: boolean }[] {
  const blocks: { text: string; complete: boolean }[] = [];
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== "code") return;
    const code = token as Tokens.Code;
    const lines = code.raw.replace(/(?:\r?\n)+$/, "").split("\n");
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0] ?? "")?.[1];
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines.at(-1) ?? "")?.[1];
    blocks.push({
      text: code.text,
      complete: lines.length > 1 && !!opening && !!closing && closing[0] === opening[0] && closing.length >= opening.length,
    });
  });
  return blocks;
}

/** Only copy complete fences. */
export function completeFencedBlocks(text: string): string[] {
  return codeBlocks(text).filter((block) => block.complete).map((block) => block.text);
}

function promptText(msg: Message): string | undefined {
  // Automatic plan continuations stay visible in the transcript but were not typed by the user.
  if (msg.role !== "user" || isInternalUserMessage(msg) || msg.autoContinuation) return undefined;
  const modern = [msg.sourceText, msg.displayText];
  let text = modern.find((value) => typeof value === "string" && value.trim());
  if (text === undefined && !modern.some((value) => typeof value === "string")) {
    text = msg.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  }
  return text?.trim() ? text : undefined;
}

/**
 * Tool-only turns have no copyable text and should not consume an index slot:
 * without this, /copy 2 would land on a tool-only turn and report "no text"
 * instead of reaching the previous real response.
 */
function responseText(msg: Message): string | undefined {
  if (msg.role !== "assistant") return undefined;
  const text = msg.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  return text.trim() ? text : undefined;
}

/** `count` covers the whole history only when `text` is undefined: the walk stops at the nth match. */
function nthNewest(
  messages: Message[],
  n: number,
  read: (msg: Message) => string | undefined,
): { text?: string; count: number } {
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = read(messages[i]);
    if (text !== undefined && ++count === n) return { text, count };
  }
  return { count };
}

/** Handles the /copy command. */
export const copyCommand: SlashCommand = {
  name: "copy",
  description: "Copy an assistant response or user prompt to the clipboard",
  argumentHint: "[N | prompt [N] | code [N] [--response M]]",
  usage: "Usage: /copy [N | prompt [N] | code [N] [--response M]]\n\n"
    + "Use /copy [N] to copy the Nth-most-recent assistant response (default: latest).\n"
    + "Use /copy prompt [N] to copy the Nth-most-recent user prompt (default: latest).\n"
    + "Use /copy code [N] to copy the Nth complete fenced code block in the latest response (default: first).\n"
    + "Add --response M to take the block from the Mth-most-recent response, numbered as in /copy M.",
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const messages = context.conversation.getMessages();
    const input = args.trim();
    if (/^prompt(?:\s|$)/.test(input)) {
      const index = input.slice("prompt".length).trim();
      const n = index ? Number(index) : 1;
      if ((index && !/^\d+$/.test(index)) || !Number.isSafeInteger(n) || n < 1) {
        return { type: "message", text: "Invalid prompt number. Expected a positive integer." };
      }
      const { text, count } = nthNewest(messages, n, promptText);
      if (text === undefined) {
        return { type: "message", text: count === 0
          ? "Nothing to copy (no user prompts found)."
          : `Nothing to copy (only ${count} user prompt${count === 1 ? "" : "s"} available).` };
      }
      writeClipboard(process.stdout, text);
      return { type: "message", text: n === 1 ? "Copied last prompt to clipboard." : `Copied prompt - ${n} to clipboard.` };
    }
    const missing = (count: number): CommandResult => ({
      type: "message",
      text: count === 0
        ? "Nothing to copy (no assistant messages found)."
        : `Nothing to copy (only ${count} assistant message${count === 1 ? "" : "s"} available).`,
    });

    if (/^code(?:\s|$)/.test(input)) {
      const rest = input.slice("code".length).trim();
      const flag = /(?:^|\s)--response(?:\s+(.*))?$/.exec(rest);
      const index = flag ? rest.slice(0, flag.index).trim() : rest;
      const n = index ? Number(index) : 1;
      if ((index && !/^\d+$/.test(index)) || !Number.isSafeInteger(n) || n < 1) {
        return { type: "message", text: "Invalid code block number. Expected a positive integer." };
      }
      const response = flag?.[1]?.trim() ?? "";
      const m = flag ? Number(response) : 1;
      if (flag && (!/^\d+$/.test(response) || !Number.isSafeInteger(m) || m < 1)) {
        return { type: "message", text: "Invalid response number. Expected a positive integer." };
      }
      const { text, count } = nthNewest(messages, m, responseText);
      if (text === undefined) return missing(count);
      const where = m === 1 ? "the latest response" : `response -${m}`;
      const blocks = completeFencedBlocks(text);
      if (blocks.length === 0) {
        return { type: "message", text: `Nothing to copy (no complete fenced code blocks in ${where}).` };
      }
      const block = blocks[n - 1];
      if (block === undefined) {
        return {
          type: "message",
          text: `Nothing to copy (only ${blocks.length} fenced code block${blocks.length === 1 ? "" : "s"} available${m === 1 ? "" : ` in ${where}`}).`,
        };
      }
      writeClipboard(process.stdout, block);
      return { type: "message", text: `Copied code block ${n}${m === 1 ? "" : ` from ${where}`} to clipboard.` };
    }

    let n = 1;
    if (input) {
      const parsed = Number(input);
      if (!Number.isInteger(parsed) || parsed < 1) {
        // An empty history is reported before a bad number.
        const { count } = nthNewest(messages, 1, responseText);
        return count === 0 ? missing(0) : { type: "message", text: "Invalid message number. Expected a positive integer." };
      }
      n = parsed;
    }

    const { text, count } = nthNewest(messages, n, responseText);
    if (text === undefined) return missing(count);

    writeClipboard(process.stdout, text);

    return { 
      type: "message", 
      text: n === 1 ? "Copied last response to clipboard." : `Copied response -${n} to clipboard.` 
    };
  },
};
