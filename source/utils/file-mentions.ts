import { extname, relative } from "node:path";
import type { ContentBlock } from "../providers/types.js";
import {
  MAX_MENTION_BYTES,
  readFileContext,
  readDirectoryContext,
  resolveMentionPath,
  type FileContextKind,
  type FileContextResult,
} from "./file-context.js";
import {
  createFileAttachment,
  LARGE_ATTACHMENT_REMAINING_RATIO,
  type AttachmentTokenEstimate,
} from "./attachments.js";
import { estimateTokens } from "./tokens.js";
import { stat } from "node:fs/promises";
import type { Stats } from "node:fs";

const MAX_FILES_PER_PROMPT = 5;
const ESCAPED_AT = "\uE000";
const MENTION_PATTERN = /(^|[\s([{])@(?:"([^"]+)"|([^\s)\]}>,;]+))/gm;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff"]);
const MAX_MENTION_CACHE_ENTRIES = 8;
// `estimateTokens` counts words * 1.3 + non-word chars / 3, which reaches ~0.82
// tokens/byte on dense content (e.g. single-char CSV or minified code). Using
// 1 token/byte as an upper bound safely skips small files without missing dense ones.
const MAX_TOKENS_PER_BYTE = 1;

interface CachedMentionContext {
  mtimeMs: number;
  size: number;
  result: FileContextResult;
}

const mentionWarningCache = new Map<string, CachedMentionContext>();

async function readMentionWarningContext(path: string, info: Stats): Promise<FileContextResult> {
  const cached = mentionWarningCache.get(path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.result;
  }
  const result = await readFileContext(path, { mentionMode: true });
  mentionWarningCache.delete(path);
  mentionWarningCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, result });
  if (mentionWarningCache.size > MAX_MENTION_CACHE_ENTRIES) {
    const oldest = mentionWarningCache.keys().next().value;
    if (oldest !== undefined) mentionWarningCache.delete(oldest);
  }
  return result;
}

/** Clear the internal pre-send warning cache (used by tests). */
export function clearMentionContextCache(): void {
  mentionWarningCache.clear();
}

export interface ResolvedFile {
  path: string;
  relativePath: string;
  kind: FileContextKind;
  size: number;
  lineCount?: number;
  pageCount?: number;
  summarized?: boolean;
  estimatedTokens?: number;
}

export interface FileMentionExpansion {
  expanded: string;
  files: ResolvedFile[];
  contentBlocks: ContentBlock[];
  displayText: string;
  warnings: string[];
}

interface MentionMatch {
  start: number;
  end: number;
  path: string;
  quoted: boolean;
}

function findMentions(text: string): MentionMatch[] {
  const matches: MentionMatch[] = [];
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const full = match[0];
    const prefix = match[1] ?? "";
    const path = match[2] ?? match[3];
    if (!path || path.startsWith("@")) continue;
    const index = match.index ?? 0;
    matches.push({ start: index + prefix.length, end: index + full.length, path, quoted: match[2] !== undefined });
  }
  return matches;
}

/**
 * Resolve a mention to an absolute path. In "fix @src/app.ts." the last dot
 * belongs to the sentence, so if no such file exists, try again without it and
 * shorten the match so the punctuation stays in the prompt.
 */
async function resolveMention(match: MentionMatch, cwd: string): Promise<string> {
  try {
    return await resolveMentionPath(match.path, cwd);
  } catch (error) {
    const path = match.quoted ? match.path : match.path.replace(/[.:!?]+$/, "");
    if (!path || path === match.path) throw error;
    const resolved = await resolveMentionPath(path, cwd).catch(() => { throw error; });
    match.end -= match.path.length - path.length;
    match.path = path;
    return resolved;
  }
}

function replaceMentions(text: string, matches: MentionMatch[], replacements: Map<string, string>): string {
  let output = "";
  let cursor = 0;
  for (const match of matches) {
    output += text.slice(cursor, match.start);
    output += replacements.get(match.path) ?? text.slice(match.start, match.end);
    cursor = match.end;
  }
  return output + text.slice(cursor);
}

export async function expandFileMentions(
  text: string,
  options: { cwd: string },
): Promise<FileMentionExpansion> {
  const escapedText = text.replaceAll("@@", ESCAPED_AT);
  const matches = findMentions(escapedText);
  if (matches.length === 0) {
    const literalText = escapedText.replaceAll(ESCAPED_AT, "@");
    return { expanded: literalText, files: [], contentBlocks: [], displayText: literalText, warnings: [] };
  }

  const resolvedByMention = new Map<string, string>();
  for (const match of matches) {
    const resolved = await resolveMention(match, options.cwd);
    resolvedByMention.set(match.path, resolved);
  }
  const uniquePaths = [...new Set(resolvedByMention.values())];
  if (uniquePaths.length > MAX_FILES_PER_PROMPT) {
    throw new Error(`A prompt can attach at most ${MAX_FILES_PER_PROMPT} files.`);
  }

  const contexts = await Promise.all(uniquePaths.map(async (path) => {
    const info = await stat(path);
    if (info.isDirectory()) return readDirectoryContext(path);
    return readFileContext(path, { mentionMode: true });
  }));
  const estimatedTokensByPath = new Map<string, number | undefined>(
    contexts.map((context) => [
      context.path,
      context.kind === "image" ? undefined : estimateTokens(context.output),
    ]),
  );
  const files: ResolvedFile[] = contexts.map((context) => ({
    path: context.path,
    relativePath: relative(options.cwd, context.path) || context.path,
    kind: context.kind,
    size: context.size,
    lineCount: context.lineCount,
    pageCount: context.pageCount,
    summarized: context.summarized,
    estimatedTokens: estimatedTokensByPath.get(context.path),
  }));
  const contextByPath = new Map(contexts.map((context) => [context.path, context]));
  // One attachment record per unique file — registered once here so its tile
  // (however many mentions of the same file appear in the prompt) resolves
  // back to a single, clickable, openable record.
  const fileAttachmentLabel = new Map(uniquePaths.map((path) => {
    const rel = relative(options.cwd, path) || path;
    return [path, createFileAttachment(path, rel, estimatedTokensByPath.get(path)).label];
  }));
  const absoluteReplacements = new Map<string, string>();
  const displayReplacements = new Map<string, string>();
  for (const [mention, absolute] of resolvedByMention) {
    absoluteReplacements.set(mention, absolute);
    displayReplacements.set(mention, fileAttachmentLabel.get(absolute)!);
  }

  const expandedPrompt = replaceMentions(escapedText, matches, absoluteReplacements).replaceAll(ESCAPED_AT, "@");
  const displayText = replaceMentions(escapedText, matches, displayReplacements).replaceAll(ESCAPED_AT, "@");
  const contextText = uniquePaths.map((path) => contextByPath.get(path)!.output).join("\n\n");
  const contentBlocks = uniquePaths.flatMap((path) =>
    contextByPath.get(path)!.contentBlocks.filter((block) => block.type === "image"),
  );

  return {
    expanded: `${expandedPrompt}\n\n${contextText}`,
    files,
    contentBlocks,
    displayText,
    warnings: contexts.flatMap((context) => context.warnings),
  };
}

/**
 * Lightweight pre-send token estimator for `@file` mentions currently in the
 * composer. Avoids reading very large files (> MAX_MENTION_BYTES, which
 * mention mode summarizes to a short outline) and skips small files that
 * cannot plausibly exceed the remaining context threshold; results are cached
 * by `(path, mtimeMs, size)` for composer warning checks only, while
 * `expandFileMentions` always reads fresh bytes on submit.
 */
export async function estimateMentionedFilesForWarning(
  text: string,
  options: { cwd: string; remainingTokens: number },
): Promise<AttachmentTokenEstimate[]> {
  const escapedText = text.replaceAll("@@", ESCAPED_AT);
  const matches = findMentions(escapedText);
  if (matches.length === 0) return [];

  const uniquePaths = new Set<string>();
  for (const match of matches) {
    try {
      uniquePaths.add(await resolveMention(match, options.cwd));
    } catch {
      // Ignore incomplete or invalid paths while the user is typing.
    }
    if (uniquePaths.size >= MAX_FILES_PER_PROMPT) break;
  }

  const remaining = Math.max(0, options.remainingTokens);
  const tokenThreshold = remaining * LARGE_ATTACHMENT_REMAINING_RATIO;
  const estimates: AttachmentTokenEstimate[] = [];

  for (const absPath of uniquePaths) {
    try {
      const info = await stat(absPath);
      if (!info.isFile()) continue;
      if (IMAGE_EXTENSIONS.has(extname(absPath).toLowerCase())) continue;
      // Very large files (> 100KB) are summarized to an outline in mention mode;
      // avoid streaming huge files on keystrokes.
      if (info.size > MAX_MENTION_BYTES) continue;
      // Upper-bound shortcut: skip disk read only when even dense content
      // cannot reach the remaining-context warning threshold.
      if (info.size * MAX_TOKENS_PER_BYTE <= tokenThreshold) continue;
      const context = await readMentionWarningContext(absPath, info);
      if (context.kind === "image") continue;
      const rel = relative(options.cwd, absPath) || absPath;
      estimates.push({
        name: rel,
        kind: "file",
        estimatedTokens: estimateTokens(context.output),
      });
    } catch {
      // Skip unreadable or binary files while composing.
    }
  }

  return estimates;
}
