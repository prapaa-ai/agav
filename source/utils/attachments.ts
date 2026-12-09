import { readFile, stat } from "node:fs/promises";
import { resolve, extname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContentBlock } from "../providers/types.js";
import { registerAttachment, unregisterAttachment } from "./attachment-registry.js";
import { readImageDimensions } from "./image-dimensions.js";
import { estimateTokens } from "./tokens.js";

export type AttachmentKind = "paste" | "image" | "file";

export type AttachmentSource =
  | { type: "text"; text: string }
  | { type: "image"; base64?: string; mediaType: string; width?: number; height?: number; spoolPath?: string }
  | { type: "file"; absPath: string };

export interface Attachment {
  /** Session-unique, monotonic. Never `Date.now()` — two attachments created in
   * the same millisecond must still resolve to distinct records. */
  id: number;
  kind: AttachmentKind;
  /** Short human-readable description shown in the tile, e.g. "2k chars, 40 lines · ~600 tokens" or "800x600". */
  summary: string;
  source: AttachmentSource;
  /** What the model sees when this attachment is sent as part of a turn. */
  contentBlock: ContentBlock;
  createdAt: number;
  /** The `<<...>>` placeholder rendered in the prompt / transcript for this attachment. */
  label: string;
  /** Approximate token count for text/file attachments (omitted for image tiles). */
  estimatedTokens?: number;
}

/** Fraction of remaining context above which a single attachment triggers a pre-send warning. */
export const LARGE_ATTACHMENT_REMAINING_RATIO = 0.5;

/** Format an approximate token count compactly (e.g. `600`, `1.5k`, `1.2m`). */
export function formatApproxTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}m`;
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}k`;
  return String(tokens);
}

/** Format an approximate token label for tiles and warnings (e.g. `~600 tokens`). */
export function formatApproxTokenLabel(tokens: number): string {
  return `~${formatApproxTokens(tokens)} ${tokens === 1 ? "token" : "tokens"}`;
}

export interface AttachmentTokenEstimate {
  name: string;
  kind?: AttachmentKind;
  estimatedTokens?: number;
}

/**
 * Return a short pre-send warning if any single non-image attachment exceeds
 * most of the remaining context window.
 */
export function getLargeAttachmentWarning(
  attachments: ReadonlyArray<AttachmentTokenEstimate>,
  remainingTokens: number | undefined,
): string | null {
  if (remainingTokens === undefined) return null;
  const remaining = Math.max(0, remainingTokens);
  let largest: { name: string; estimatedTokens: number } | null = null;
  for (const attachment of attachments) {
    if (attachment.kind === "image") continue;
    const tokens = attachment.estimatedTokens;
    if (tokens === undefined || tokens <= 0) continue;
    if (tokens > remaining * LARGE_ATTACHMENT_REMAINING_RATIO) {
      if (!largest || tokens > largest.estimatedTokens) {
        largest = { name: attachment.name, estimatedTokens: tokens };
      }
    }
  }
  if (!largest) return null;
  const tokenLabel = formatApproxTokenLabel(largest.estimatedTokens);
  if (remaining <= 0) {
    return `${largest.name} (${tokenLabel}) — context window is full`;
  }
  if (largest.estimatedTokens >= remaining) {
    return `${largest.name} (${tokenLabel}) exceeds remaining context (~${formatApproxTokens(remaining)} left)`;
  }
  return `${largest.name} (${tokenLabel}) uses most of the remaining context (~${formatApproxTokens(remaining)} left)`;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const IMAGE_MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

/** Largest image that can be attached; dropped paths over this get a notice. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

let counter = 0;

export function resetAttachmentCounter(): void {
  counter = 0;
}

/** Reserve ids already present in a restored transcript, preventing stale tiles from resolving to new attachments. */
export function reserveAttachmentIds(messages: Iterable<string>): void {
  for (const message of messages) {
    for (const match of message.matchAll(attachmentTileScanner())) {
      counter = Math.max(counter, Number(match[1]));
    }
  }
}

/** Allocate the next session-unique attachment id. */
export function nextAttachmentId(): number {
  return ++counter;
}

/**
 * Matches a single attachment tile placeholder: `<<Pasted #1 · ...>>`,
 * `<<Image #2 · ...>>`, or `<<File #3 · ...>>`.
 *
 * `[^>]*` stops at the first `>` rather than lazily matching past it, so a
 * filename containing `>` can never make the match run into (or past) the
 * tile's own closing `>>` — such characters are substituted at tile-build
 * time instead (see `sanitizeTileSummary`). Two adjacent tiles with no space
 * between them still match separately for the same reason.
 */
export const ATTACHMENT_TILE_RE = /<<(?:Pasted|Image|File) #(\d+) · [^>]*>>/;

/** A fresh global copy of `ATTACHMENT_TILE_RE`, for scanning every tile in a string. */
export function attachmentTileScanner(): RegExp {
  return new RegExp(ATTACHMENT_TILE_RE.source, "g");
}

/** Matches the specific tile for attachment `id`, wherever it sits in a string. */
export function attachmentTileForId(id: number): RegExp {
  return new RegExp(`<<(?:Pasted|Image|File) #${id}(?!\\d) · [^>]*>>`);
}

/** Display-only substitution so a summary can never contain the tile's own closing delimiter. */
function sanitizeTileSummary(summary: string): string {
  return summary.replace(/>/g, "?");
}

const KIND_LABEL: Record<AttachmentKind, string> = {
  paste: "Pasted",
  image: "Image",
  file: "File",
};

function buildLabel(kind: AttachmentKind, id: number, summary: string): string {
  return `<<${KIND_LABEL[kind]} #${id} · ${sanitizeTileSummary(summary)}>>`;
}

export function createTextAttachment(text: string): Attachment {
  const id = nextAttachmentId();
  const chars = text.length;
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n").length;
  const charsStr = chars >= 1000 ? `${(chars / 1000).toFixed(0)}k` : String(chars);
  const estimatedTokens = estimateTokens(normalized);
  const summary = `${charsStr} chars, ${lines} lines · ${formatApproxTokenLabel(estimatedTokens)}`;

  const attachment: Attachment = {
    id,
    kind: "paste",
    summary,
    source: { type: "text", text: normalized },
    contentBlock: { type: "text", text: normalized },
    createdAt: Date.now(),
    label: buildLabel("paste", id, summary),
    estimatedTokens,
  };
  registerAttachment(attachment);
  return attachment;
}

export async function createImageAttachment(filePath: string): Promise<Attachment | null> {
  const resolved = resolve(filePath);
  const ext = extname(resolved).toLowerCase();

  if (!IMAGE_EXTS.has(ext)) return null;

  try {
    const info = await stat(resolved);
    if (info.size > MAX_IMAGE_BYTES) return null;

    const data = await readFile(resolved);
    const base64 = data.toString("base64");
    const mediaType = IMAGE_MEDIA[ext] ?? "image/png";

    // Read the size from the image header. The `file` command used before put the
    // path first in its output, so a name like icon-64x64.png or a JPEG's pixel
    // density ("density 72x72") was taken as the size, and Windows has no `file`.
    const { width, height } = readImageDimensions(data) ?? { width: 0, height: 0 };

    const id = nextAttachmentId();
    const dimStr = width && height ? `${width}x${height}` : "unknown size";

    const attachment: Attachment = {
      id,
      kind: "image",
      summary: dimStr,
      source: { type: "image", base64, mediaType, width: width || undefined, height: height || undefined },
      contentBlock: {
        type: "image",
        imageData: base64,
        imageMediaType: mediaType,
        imageWidth: width,
        imageHeight: height,
      },
      createdAt: Date.now(),
      label: buildLabel("image", id, dimStr),
    };
    registerAttachment(attachment);
    return attachment;
  } catch {
    return null;
  }
}

/**
 * Build an image attachment straight from already-decoded data — used for a
 * clipboard screenshot, which arrives as bytes rather than a path on disk.
 *
 * This is also the fix for the id bug in the old `handleClipboardImage`: that
 * code minted its own id via `Date.now()`, which collided with attachments
 * created in the same millisecond and was never in the shared counter, so a
 * clipboard image's tile could never be resolved back to a record.
 */
export function createImageAttachmentFromData(
  base64: string,
  mediaType: string,
  width?: number,
  height?: number,
): Attachment {
  const id = nextAttachmentId();
  const dimStr = width && height ? `${width}x${height}` : "image";

  const attachment: Attachment = {
    id,
    kind: "image",
    summary: dimStr,
    source: { type: "image", base64, mediaType, width, height },
    contentBlock: {
      type: "image",
      imageData: base64,
      imageMediaType: mediaType,
      imageWidth: width,
      imageHeight: height,
    },
    createdAt: Date.now(),
    label: buildLabel("image", id, dimStr),
  };
  registerAttachment(attachment);
  return attachment;
}

/**
 * Build a file attachment for a resolved `@mention`, so the tile shown for it
 * can be resolved back to a record and opened.
 *
 * File mentions inline their content directly into the prompt text via
 * `expandFileMentions` — the attachment here is a display/open record, not a
 * message payload, so `contentBlock` is a lightweight text marker rather than
 * a duplicate of the (potentially large) file content already sent.
 */
export function createFileAttachment(absPath: string, relPath: string, estimatedTokens?: number): Attachment {
  const id = nextAttachmentId();
  const summary = estimatedTokens !== undefined
    ? `${relPath} · ${formatApproxTokenLabel(estimatedTokens)}`
    : relPath;

  const attachment: Attachment = {
    id,
    kind: "file",
    summary,
    source: { type: "file", absPath },
    contentBlock: { type: "text", text: absPath },
    createdAt: Date.now(),
    label: buildLabel("file", id, summary),
    estimatedTokens,
  };
  registerAttachment(attachment);
  return attachment;
}

/**
 * Split a pasted string into shell-style words: single or double quotes group
 * text, and a backslash escapes a following space, quote, or shell
 * metacharacter. Any other backslash stays literal so Windows paths such as
 * `C:\pics\a.png` survive intact. Returns null on an unterminated quote.
 */
function splitPastedWords(text: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < text.length && /[\s'"\\()[\]&;$!#]/.test(text[i + 1]!)) {
      current += text[++i]!;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
    } else {
      current += ch;
      inWord = true;
    }
  }
  if (quote) return null;
  if (inWord) words.push(current);
  return words;
}

/**
 * If a paste consists only of one or more image file paths (quoted, with
 * backslash-escaped spaces, or as `file://` URLs), return those paths.
 * Returns null for any other paste. Existence is not checked here.
 */
export function parseDroppedImagePaths(text: string): string[] | null {
  const words = splitPastedWords(text.trim());
  if (!words || words.length === 0) return null;
  const paths: string[] = [];
  for (const word of words) {
    let path = word;
    if (/^file:/i.test(word)) {
      try {
        path = fileURLToPath(word);
      } catch {
        return null;
      }
    } else if (/^[a-z][a-z0-9+.-]+:/i.test(word)) {
      // Other URL schemes (https:, etc.) are not local files.
      return null;
    }
    if (!IMAGE_EXTS.has(extname(path).toLowerCase())) return null;
    paths.push(path);
  }
  return paths;
}

export type DroppedImageResult =
  | { status: "attached"; attachments: Attachment[] }
  | { status: "text"; notice?: string };

/**
 * Turn every dropped image path into an attachment. If any path cannot be
 * attached, nothing is kept and the caller should insert the original paste as
 * text. A too-large image gets a notice; missing or unsupported files do not.
 */
export async function attachDroppedImages(paths: string[]): Promise<DroppedImageResult> {
  const attachments: Attachment[] = [];
  for (const path of paths) {
    const attachment = await createImageAttachment(path);
    if (!attachment) {
      for (const made of attachments) unregisterAttachment(made.id);
      const size = await stat(resolve(path)).then((info) => info.size, () => 0);
      if (size > MAX_IMAGE_BYTES) {
        return { status: "text", notice: `Image too large to attach (over 20 MB): ${basename(path)}` };
      }
      return { status: "text" };
    }
    attachments.push(attachment);
  }
  return { status: "attached", attachments };
}

const LARGE_TEXT_THRESHOLD = 500;

export function isLargeText(text: string): boolean {
  return text.length > LARGE_TEXT_THRESHOLD || text.split("\n").length > 10;
}
