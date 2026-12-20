import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { isInternalUserMessage } from "../agent/internal-prompts.js";
import type { Message } from "../providers/types.js";

/** Longest slice of a message inspected; a preview only ever shows its start. */
const MAX_SCANNED_CHARS = 2000;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface SessionPreview {
  /** Start of the last prompt the user typed, or undefined when there is none. */
  prompt?: string;
  /** Start of the last assistant reply that contained text, or undefined. */
  reply?: string;
}

/**
 * Make untrusted transcript text safe to draw on one terminal line: control
 * characters, line/paragraph separators and bidi controls are dropped (line
 * breaks and tabs become a space) and runs of whitespace collapse to one space.
 */
export function sanitizePreviewText(raw: string): string {
  let text = "";
  for (const ch of raw.slice(0, MAX_SCANNED_CHARS)) {
    const code = ch.codePointAt(0)!;
    if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) {
      text += " ";
    } else if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e || code === 0x200f || code === 0x061c
    ) {
      continue;
    } else {
      text += ch;
    }
  }
  return text.replace(/\s+/g, " ").trim();
}

/** Strip ANSI escape sequences and control characters for single-line live display. */
export function sanitizeLiveOutputLine(raw: string): string {
  // Strip complete OSC / string-terminated / CSI sequences explicitly so OSC
  // payloads with spaces are removed consistently across Node versions, then
  // drop any incomplete trailing ESC sequence split across a chunk boundary.
  const withoutEscapes = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, "")
    .replace(/[\x1b\x9b]\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|[P^_X][\s\S]*|[ -/]*)?$/, "");
  return sanitizePreviewText(stripVTControlCharacters(withoutEscapes));
}

function promptText(msg: Message): string {
  // Same source order as `/copy prompt`: what the user typed, then the display text.
  const modern = [msg.sourceText, msg.displayText];
  const typed = modern.find((value) => typeof value === "string" && value.trim());
  if (typed !== undefined) return typed;
  if (modern.some((value) => typeof value === "string")) return "";
  return msg.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
}

function replyText(msg: Message): string {
  return msg.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
}

/**
 * Pick the last user prompt and last assistant reply worth previewing.
 * Tool results (user-role messages without text), injected internal turns, plan
 * continuations and tool-only or thinking-only assistant turns are skipped.
 */
export function sessionPreview(messages: readonly Message[]): SessionPreview {
  const preview: SessionPreview = {};
  for (let i = messages.length - 1; i >= 0 && (preview.prompt === undefined || preview.reply === undefined); i--) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      if (preview.prompt !== undefined || isInternalUserMessage(msg) || msg.autoContinuation) continue;
      const text = sanitizePreviewText(promptText(msg));
      if (text) preview.prompt = text;
    } else if (preview.reply === undefined) {
      const text = sanitizePreviewText(replyText(msg));
      if (text) preview.reply = text;
    }
  }
  return preview;
}

/**
 * Split text into at most `lines` rows of at most `budget` terminal cells each,
 * breaking between grapheme clusters. When text is cut, the last row ends in
 * "..." so the preview never looks complete when it is not.
 */
export function wrapCells(text: string, budget: number, lines: number): string[] {
  if (budget < 1 || lines < 1) return [];
  const rows: string[] = [];
  let row = "";
  let width = 0;
  const parts = Array.from(segmenter.segment(text), (s) => s.segment);
  for (let i = 0; i < parts.length; i++) {
    const cells = stringWidth(parts[i]!);
    if (cells > budget) continue; // a single glyph wider than the row cannot be drawn
    if (width + cells > budget) {
      if (rows.length === lines - 1) {
        // Out of rows with text left over: end this row with an ellipsis.
        const ellipsis = budget >= 3 ? "..." : ".".repeat(budget);
        let kept = row;
        let keptWidth = width;
        const keptParts = Array.from(segmenter.segment(kept), (s) => s.segment);
        while (keptParts.length > 0 && keptWidth + ellipsis.length > budget) {
          keptWidth -= stringWidth(keptParts.pop()!);
        }
        kept = keptParts.join("");
        rows.push(kept + ellipsis);
        return rows;
      }
      rows.push(row);
      row = "";
      width = 0;
      // A row never starts with the space the break fell on.
      if (parts[i] === " ") continue;
    }
    row += parts[i];
    width += cells;
  }
  if (row) rows.push(row);
  return rows;
}
