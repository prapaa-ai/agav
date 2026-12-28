import { extname, resolve } from "node:path";
import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { checkPathBoundary } from "../utils/path-guard.js";
import type { FileContextOptions } from "../utils/file-context.js";
import { leanFeatureEnabled } from "../agent/optimization.js";
import type { ToolDefinition, ToolResult } from "./types.js";
import { readFileContext } from "../utils/file-context.js";

export interface InflightTextReadEntry {
  readonly ok: boolean;
  readonly result?: ToolResult;
  readonly truncated: boolean;
  readonly stable: boolean;
  readonly error?: unknown;
}

export type InflightTextReadMap = Map<string, Promise<InflightTextReadEntry>>;

interface TextFileIdentity {
  canonicalPath: string;
  version: string;
}

interface LineSpan {
  startLine: number;
  endLine: number;
  lines: string[];
  bytes: number;
  lastUsed: number;
}

interface FileRangeCacheEntry {
  readonly fileGroupKey: string;
  spans: LineSpan[];
  eofLine?: number;
  bytes: number;
  lastUsed: number;
}

interface LoopTextRangeCache {
  readonly entries: Map<string, FileRangeCacheEntry>;
  readonly keyByFileGroup: Map<string, string>;
  totalBytes: number;
  clock: number;
}

type RangeReusePlan =
  | { kind: "hit"; endLine: number }
  | { kind: "overlap"; missStart: number; missEnd: number | undefined }
  | { kind: "miss" };

const MAX_CACHE_ENTRIES = 16;
const MAX_CACHE_BYTES = 256 * 1024;
const MAX_SPANS_PER_ENTRY = 8;
const MAX_SINGLE_SPAN_BYTES = 64 * 1024;

const loopRangeCaches = new WeakMap<InflightTextReadMap, LoopTextRangeCache>();

function getLoopRangeCache(inflight: InflightTextReadMap): LoopTextRangeCache {
  let cache = loopRangeCaches.get(inflight);
  if (!cache) {
    cache = {
      entries: new Map(),
      keyByFileGroup: new Map(),
      totalBytes: 0,
      clock: 0,
    };
    loopRangeCaches.set(inflight, cache);
  }
  return cache;
}

function buildFileGroupKey(
  cwd: string,
  filePath: string,
  canonicalPath: string,
  encoding?: TextEncoding,
): string {
  return JSON.stringify([cwd, filePath, canonicalPath, encoding ?? null]);
}

function buildRangeCacheKey(
  cwd: string,
  filePath: string,
  identity: TextFileIdentity,
  encoding?: TextEncoding,
): string {
  return JSON.stringify([cwd, filePath, identity.canonicalPath, identity.version, encoding ?? null]);
}

function measureLinesBytes(lines: readonly string[]): number {
  let bytes = 0;
  for (const lineText of lines) {
    bytes += Buffer.byteLength(lineText) + 1;
  }
  return bytes;
}

function deleteCacheEntry(cache: LoopTextRangeCache, key: string): void {
  const existing = cache.entries.get(key);
  if (!existing) return;
  cache.entries.delete(key);
  cache.totalBytes = Math.max(0, cache.totalBytes - existing.bytes);
  if (cache.keyByFileGroup.get(existing.fileGroupKey) === key) {
    cache.keyByFileGroup.delete(existing.fileGroupKey);
  }
}

function mergeSpanIntoSorted(existing: LineSpan[], incoming: LineSpan): LineSpan[] {
  const result: LineSpan[] = [];
  let merged: LineSpan = {
    startLine: incoming.startLine,
    endLine: incoming.endLine,
    lines: incoming.lines.slice(),
    bytes: incoming.bytes,
    lastUsed: incoming.lastUsed,
  };
  let inserted = false;

  for (const span of existing) {
    if (span.endLine + 1 < merged.startLine) {
      result.push(span);
    } else if (merged.endLine + 1 < span.startLine) {
      if (!inserted) {
        result.push(merged);
        inserted = true;
      }
      result.push(span);
    } else {
      const newStart = Math.min(span.startLine, merged.startLine);
      const newEnd = Math.max(span.endLine, merged.endLine);
      const lines: string[] = [];
      let bytes = 0;
      for (let ln = newStart; ln <= newEnd; ln++) {
        const lineText = (ln >= merged.startLine && ln <= merged.endLine)
          ? merged.lines[ln - merged.startLine]!
          : span.lines[ln - span.startLine]!;
        lines.push(lineText);
        bytes += Buffer.byteLength(lineText) + 1;
      }
      merged = {
        startLine: newStart,
        endLine: newEnd,
        lines,
        bytes,
        lastUsed: Math.max(span.lastUsed, merged.lastUsed),
      };
    }
  }
  if (!inserted) {
    result.push(merged);
  }
  return result;
}

function storeRangeInCache(
  cache: LoopTextRangeCache,
  cwd: string,
  filePath: string,
  identity: TextFileIdentity,
  encoding: TextEncoding | undefined,
  startLine: number,
  lines: string[],
  eofLine: number | undefined,
): void {
  const spanBytes = measureLinesBytes(lines);
  if (spanBytes > MAX_SINGLE_SPAN_BYTES || spanBytes > MAX_CACHE_BYTES) return;

  const fileGroupKey = buildFileGroupKey(cwd, filePath, identity.canonicalPath, encoding);
  const key = buildRangeCacheKey(cwd, filePath, identity, encoding);

  // Evict any superseded version of the same file/encoding immediately.
  const previousKey = cache.keyByFileGroup.get(fileGroupKey);
  if (previousKey && previousKey !== key) {
    deleteCacheEntry(cache, previousKey);
  }

  const now = ++cache.clock;
  let entry = cache.entries.get(key);
  if (!entry) {
    entry = {
      fileGroupKey,
      spans: [],
      eofLine,
      bytes: 0,
      lastUsed: now,
    };
    cache.entries.set(key, entry);
    cache.keyByFileGroup.set(fileGroupKey, key);
  } else {
    entry.lastUsed = now;
    if (eofLine !== undefined) {
      entry.eofLine = eofLine;
    }
  }

  const oldBytes = entry.bytes;
  if (lines.length > 0) {
    const incoming: LineSpan = {
      startLine,
      endLine: startLine + lines.length - 1,
      lines,
      bytes: spanBytes,
      lastUsed: now,
    };
    entry.spans = mergeSpanIntoSorted(entry.spans, incoming);
    while (entry.spans.length > MAX_SPANS_PER_ENTRY) {
      let evictIndex = 0;
      for (let i = 1; i < entry.spans.length; i++) {
        if (entry.spans[i]!.lastUsed < entry.spans[evictIndex]!.lastUsed) {
          evictIndex = i;
        }
      }
      entry.spans.splice(evictIndex, 1);
    }
  }

  entry.bytes = entry.spans.reduce((sum, s) => sum + s.bytes, 0);
  cache.totalBytes = Math.max(0, cache.totalBytes - oldBytes + entry.bytes);

  while (cache.entries.size > MAX_CACHE_ENTRIES || cache.totalBytes > MAX_CACHE_BYTES) {
    let victimKey: string | undefined;
    let victimLastUsed = Number.POSITIVE_INFINITY;
    for (const [candidateKey, candidate] of cache.entries) {
      if (candidateKey === key && cache.entries.size > 1) continue;
      if (candidate.lastUsed < victimLastUsed) {
        victimLastUsed = candidate.lastUsed;
        victimKey = candidateKey;
      }
    }
    if (!victimKey) break;
    deleteCacheEntry(cache, victimKey);
  }
}

function planRangeReuse(
  entry: FileRangeCacheEntry,
  reqStart: number,
  reqEnd: number | undefined,
): RangeReusePlan {
  if (entry.eofLine !== undefined && reqStart > entry.eofLine) {
    return { kind: "miss" };
  }

  const targetEnd = reqEnd !== undefined && entry.eofLine !== undefined
    ? Math.min(reqEnd, entry.eofLine)
    : (reqEnd ?? entry.eofLine);

  if (targetEnd !== undefined) {
    let cursor = reqStart;
    let hasOverlap = false;
    const missing: Array<{ start: number; end: number }> = [];
    for (const span of entry.spans) {
      if (span.endLine < reqStart) continue;
      if (span.startLine > targetEnd) break;
      hasOverlap = true;
      if (span.startLine > cursor) {
        missing.push({ start: cursor, end: span.startLine - 1 });
      }
      cursor = Math.max(cursor, span.endLine + 1);
      if (cursor > targetEnd) break;
    }
    if (cursor <= targetEnd) {
      missing.push({ start: cursor, end: targetEnd });
    }
    if (missing.length === 0) {
      return { kind: "hit", endLine: targetEnd };
    }
    if (hasOverlap && missing.length === 1) {
      return { kind: "overlap", missStart: missing[0]!.start, missEnd: missing[0]!.end };
    }
    return { kind: "miss" };
  }

  // Open-ended request (reqEnd === undefined) and eofLine is not yet known:
  // reuse only if the last cached span covers reqStart (single missing suffix).
  const lastSpan = entry.spans[entry.spans.length - 1];
  if (lastSpan && lastSpan.startLine <= reqStart && lastSpan.endLine >= reqStart) {
    return { kind: "overlap", missStart: lastSpan.endLine + 1, missEnd: undefined };
  }
  return { kind: "miss" };
}

function assembleRangedResultFromCache(
  entry: FileRangeCacheEntry,
  filePath: string,
  originalPath: string,
  start: number,
  end: number,
): ToolResult | null {
  const span = entry.spans.find((s) => s.startLine <= start && s.endLine >= end);
  if (!span) return null;

  const lineBudget = 1995;
  const count = end - start + 1;
  if (count <= 0 || count > lineBudget) return null;

  const byteBudget = Math.max(0, 40_000 - Buffer.byteLength(filePath + originalPath) * 2 - 1024);
  const offset = start - span.startLine;
  const slice = span.lines.slice(offset, offset + count);

  let bytes = 0;
  for (const lineText of slice) {
    const size = Buffer.byteLength(lineText) + 1;
    if (bytes + size > byteBudget) return null;
    bytes += size;
  }

  const output = `[Lines ${start}-${end} from ${filePath}]\n${slice.join("\n")}`;
  return {
    output,
    contentBlocks: [{ type: "text", text: output }],
    isError: false,
  };
}

async function verifyReadableWithIdentity(
  filePath: string,
  expected: TextFileIdentity,
): Promise<boolean> {
  try {
    const canonicalPath = await realpath(filePath);
    if (canonicalPath !== expected.canonicalPath) return false;
    if (isPseudoFilesystemPath(canonicalPath)) return false;
    const handle = await open(filePath, "r");
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) return false;
      if (
        typeof info.dev !== "bigint"
        || typeof info.ino !== "bigint"
        || typeof info.size !== "bigint"
        || typeof info.mtimeNs !== "bigint"
        || typeof info.ctimeNs !== "bigint"
      ) {
        return false;
      }
      const version = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      return version === expected.version;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

const DOCUMENT_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff",
  ".pdf", ".doc", ".docx", ".ppt", ".pptx",
]);

const TEXT_ENCODINGS = ["utf-8", "utf-16le", "utf-16be", "latin1"] as const;
type TextEncoding = typeof TEXT_ENCODINGS[number];

function isTextEncoding(value: unknown): value is TextEncoding {
  return TEXT_ENCODINGS.some((encoding) => encoding === value);
}

function isPseudoFilesystemPath(canonicalPath: string): boolean {
  return (
    canonicalPath === "/proc" || canonicalPath.startsWith("/proc/")
    || canonicalPath === "/sys" || canonicalPath.startsWith("/sys/")
    || canonicalPath === "/dev" || canonicalPath.startsWith("/dev/")
  );
}

async function captureTextFileIdentity(filePath: string): Promise<TextFileIdentity | null> {
  try {
    const canonicalPath = await realpath(filePath);
    if (isPseudoFilesystemPath(canonicalPath)) return null;
    if (
      DOCUMENT_EXTENSIONS.has(extname(filePath).toLowerCase())
      || DOCUMENT_EXTENSIONS.has(extname(canonicalPath).toLowerCase())
    ) {
      return null;
    }
    const info = await stat(canonicalPath, { bigint: true });
    if (!info.isFile()) return null;
    if (
      typeof info.dev !== "bigint"
      || typeof info.ino !== "bigint"
      || typeof info.size !== "bigint"
      || typeof info.mtimeNs !== "bigint"
      || typeof info.ctimeNs !== "bigint"
    ) {
      return null;
    }
    return {
      canonicalPath,
      version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    };
  } catch {
    return null;
  }
}

function buildCoalesceKey(
  cwd: string,
  requestedPath: string,
  filePath: string,
  identity: TextFileIdentity,
  options: FileContextOptions,
  encoding?: TextEncoding,
): string {
  return JSON.stringify([
    cwd,
    requestedPath,
    filePath,
    identity.canonicalPath,
    identity.version,
    options.startLine ?? null,
    options.endLine ?? null,
    encoding ?? null,
  ]);
}

function cloneToolResult(result: ToolResult): ToolResult {
  return {
    output: result.output,
    isError: result.isError,
    ...(result.contentBlocks
      ? { contentBlocks: result.contentBlocks.map((block) => ({ ...block })) }
      : {}),
  };
}

async function* readTextChunks(path: string, encoding?: TextEncoding): AsyncGenerator<string> {
  const stream = createReadStream(path, { encoding: encoding === undefined ? "utf8" : undefined, highWaterMark: 8192 });
  const decoder = encoding && encoding !== "latin1" ? new TextDecoder(encoding, { fatal: true }) : undefined;
  const validate = (text: string) => {
    if (/[\x00-\x08\x0e-\x1f]/.test(text)) throw new Error("Cannot attach binary file");
    return text;
  };
  const decode = (bytes?: Uint8Array) => {
    try {
      return decoder!.decode(bytes, { stream: bytes !== undefined });
    } catch {
      throw new Error(`Invalid text for encoding ${encoding}`);
    }
  };
  try {
    for await (const chunk of stream) {
      if (typeof chunk === "string") yield chunk;
      else yield validate(decoder ? decode(chunk) : chunk.toString("latin1"));
    }
    if (decoder) yield validate(decode());
  } finally {
    stream.destroy();
  }
}

function validateLineRange(start?: number, end?: number): void {
  if (start !== undefined && (!Number.isInteger(start) || start < 1)) {
    throw new Error("Line range start must be a positive integer");
  }
  if (end !== undefined && (!Number.isInteger(end) || end < 1)) {
    throw new Error("Line range end must be a positive integer");
  }
  if (start !== undefined && end !== undefined && end < start) {
    throw new Error("Line range end must be greater than or equal to start");
  }
}

interface BoundedTextReadResult {
  result: ToolResult;
  truncated: boolean;
  startLine: number;
  lines: string[];
  reachedEof: boolean;
  totalLines?: number;
  outOfRange: boolean;
}

async function readBoundedText(
  path: string,
  originalPath: string,
  options: FileContextOptions,
  encoding?: TextEncoding,
  extra?: { allowOutOfRange?: boolean },
): Promise<BoundedTextReadResult> {
  if (options.startPage !== undefined || options.endPage !== undefined) {
    throw new Error("Page ranges can only be used with PDF or Office documents");
  }
  validateLineRange(options.startLine, options.endLine);
  if (encoding === undefined) {
    // Match the context helper's binary probe without loading the entire file.
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(8192);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const sample = buffer.subarray(0, bytesRead);
      if (sample.includes(0)) throw new Error("Cannot attach binary file");
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: true });
      } catch {
        throw new Error("Cannot attach binary file");
      }
    } finally {
      await handle.close();
    }
  }

  const start = options.startLine ?? 1;
  const ranged = options.startLine !== undefined || options.endLine !== undefined;
  // Leave room for the range header and recovery instructions, including paths.
  const byteBudget = Math.max(0, 40_000 - Buffer.byteLength(path + originalPath) * 2 - 1024);
  const lineBudget = 1995;
  const selected: string[] = [];
  const rawLines: string[] = [];
  let bytes = 0;
  let line = 1;
  let current = "";
  let currentBytes = 0;
  let hasContent = false;
  let skipLF = false;
  let stopped = false;
  let nextLine: number | undefined;
  let longLine = false;
  let lastLine = start - 1;

  const finishLine = (ending: string) => {
    if (line >= start) {
      const text = current + (ranged ? "\n" : ending);
      const size = Buffer.byteLength(text);
      if (selected.length >= lineBudget || bytes + size > byteBudget) {
        if (selected.length === 0 && size > byteBudget) {
          const buffer = Buffer.from(text);
          let length = Math.min(byteBudget, buffer.length);
          while (length > 0 && (buffer[length]! & 0xc0) === 0x80) length--;
          selected.push(buffer.subarray(0, length).toString("utf8"));
          longLine = true;
        }
        nextLine = line;
        stopped = true;
      } else {
        selected.push(text);
        rawLines.push(current);
        bytes += size;
        lastLine = line;
      }
    }
    current = "";
    currentBytes = 0;
    hasContent = false;
    if (options.endLine !== undefined && line >= options.endLine) stopped = true;
    line++;
  };

  outer: for await (const text of readTextChunks(path, encoding)) {
    for (let offset = 0; offset < text.length;) {
      if (skipLF) {
        skipLF = false;
        if (text[offset] === "\n") {
          if (!ranged && selected.length > 0 && selected[selected.length - 1]!.endsWith("\r")) {
            selected[selected.length - 1] += "\n";
            bytes++;
          }
          offset++;
          continue;
        }
      }
      const end = text.slice(offset).search(/[\r\n]/);
      const stop = end < 0 ? text.length : offset + end;
      if (stop > offset) hasContent = true;
      if (line >= start && stop > offset) {
        if (selected.length >= lineBudget) { nextLine = line; break outer; }
        const part = text.slice(offset, stop);
        current += part;
        currentBytes += Buffer.byteLength(part);
        if (bytes + currentBytes + 1 > byteBudget) {
          nextLine = line;
          if (selected.length === 0) {
            // An oversized first line must produce a useful excerpt, not an
            // empty page that tells callers to retry the same line forever.
            const buffer = Buffer.from(current);
            let length = Math.min(byteBudget, buffer.length);
            while (length > 0 && (buffer[length]! & 0xc0) === 0x80) length--;
            selected.push(buffer.subarray(0, length).toString("utf8"));
            longLine = true;
          }
          break outer;
        }
      }
      if (end < 0) break;
      const cr = text[stop] === "\r";
      const crlf = cr && text[stop + 1] === "\n";
      finishLine(crlf ? "\r\n" : text[stop]!);
      skipLF = cr && !crlf;
      offset = stop + (crlf ? 2 : 1);
      if (stopped) break outer;
    }
  }
  const streamEnded = !stopped && nextLine === undefined;
  if (streamEnded && hasContent) finishLine("");
  const truncated = longLine || nextLine !== undefined;
  const reachedEof = streamEnded && !truncated;
  const totalLines = reachedEof ? line - 1 : undefined;

  if (ranged && selected.length === 0 && nextLine === undefined) {
    if (extra?.allowOutOfRange) {
      return {
        result: { output: "", contentBlocks: [{ type: "text", text: "" }], isError: false },
        truncated: false,
        startLine: start,
        lines: [],
        reachedEof,
        totalLines,
        outOfRange: true,
      };
    }
    throw new Error(`Line ${start} is outside the file (${line - 1} lines)`);
  }
  let output = selected.join("");
  if (ranged && !longLine) {
    output = `[Lines ${start}-${lastLine} from ${path}]\n` + output.replace(/\n$/, "");
  }
  if (longLine) {
    output += `\n\n[Warning: Line ${line} is too long; showing a bounded excerpt. Use run_command to extract targeted bytes from ${JSON.stringify(originalPath)} instead of repeating this line range.]`;
  } else if (nextLine !== undefined) {
    output += `\n\n[Output limited to 40,000 UTF8 bytes / 2000 lines. Continue with read_file path=${JSON.stringify(originalPath)} start_line=${nextLine}${encoding === undefined ? "" : ` encoding=${encoding}`}${options.endLine === undefined ? "" : ` end_line=${options.endLine}`} (original file).]`;
  }
  return {
    result: { output, contentBlocks: [{ type: "text", text: output }], isError: false },
    truncated,
    startLine: start,
    lines: rawLines,
    reachedEof,
    totalLines,
    outOfRange: false,
  };
}

async function readFreshFallback(
  filePath: string,
  requestedPath: string,
  options: FileContextOptions,
  encoding?: TextEncoding,
): Promise<ToolResult> {
  const fallbackDenied = await checkPathBoundary(filePath, "read");
  if (fallbackDenied) return { output: fallbackDenied, isError: true };
  const fallbackInfo = await stat(filePath);
  if (fallbackInfo.isFile() && !DOCUMENT_EXTENSIONS.has(extname(filePath).toLowerCase())) {
    return (await readBoundedText(filePath, requestedPath, options, encoding)).result;
  }
  const fallbackResult = await readFileContext(filePath, options);
  return { output: fallbackResult.output, contentBlocks: fallbackResult.contentBlocks, isError: false };
}

export const fileReadTool: ToolDefinition = {
  schema: {
    name: "read_file",
    description:
      "Read a file. Text files support inclusive line ranges; PDF and Office documents support inclusive page ranges; images and document pages return compressed visual previews.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "The file path to read (absolute or relative to cwd)",
        },
        encoding: { type: "string", enum: [...TEXT_ENCODINGS], description: "Explicit text encoding. Omit for default UTF-8 detection." },
        start_line: { type: "number", description: "First text line to read (1-based, inclusive)" },
        end_line: { type: "number", description: "Last text line to read (1-based, inclusive)" },
        start_page: { type: "number", description: "First document page to read (1-based, inclusive)" },
        end_page: { type: "number", description: "Last document page to read (1-based, inclusive; at most 10 pages are returned)" },
      },
      required: ["path"],
    },
  },

  async execute(input, context): Promise<ToolResult> {
    const requestedPath = String(input.path);
    const filePath = resolve(requestedPath);
    const encoding = input.encoding;
    if (encoding !== undefined && !isTextEncoding(encoding)) {
      return { output: "Invalid encoding: expected utf-8, utf-16le, utf-16be, or latin1.", isError: true };
    }

    try {
      const denied = await checkPathBoundary(filePath, "read");
      if (denied) return { output: denied, isError: true };
      const options: FileContextOptions = {
        startLine: input.start_line === undefined ? undefined : Number(input.start_line),
        endLine: input.end_line === undefined ? undefined : Number(input.end_line),
        startPage: input.start_page === undefined ? undefined : Number(input.start_page),
        endPage: input.end_page === undefined ? undefined : Number(input.end_page),
      };

      const policy = context?.optimizationPolicy;
      const inflight = policy?.mode === "lean"
        && leanFeatureEnabled(policy, "reads") ? context?.inflightTextReads : undefined;
      if (inflight && options.startPage === undefined && options.endPage === undefined) {
        const preIdentity = await captureTextFileIdentity(filePath);
        if (preIdentity) {
          validateLineRange(options.startLine, options.endLine);
          const cwd = process.cwd();
          const key = buildCoalesceKey(cwd, requestedPath, filePath, preIdentity, options, encoding);
          const existing = inflight.get(key);
          if (existing) {
            const shared = await existing;
            if (shared.ok && shared.result && !shared.truncated && shared.stable) {
              const postIdentity = await captureTextFileIdentity(filePath);
              if (
                postIdentity
                && postIdentity.canonicalPath === preIdentity.canonicalPath
                && postIdentity.version === preIdentity.version
              ) {
                return cloneToolResult(shared.result);
              }
            }
            return await readFreshFallback(filePath, requestedPath, options, encoding);
          }

          const ranged = options.startLine !== undefined || options.endLine !== undefined;
          const cache = getLoopRangeCache(inflight);
          const cacheKey = buildRangeCacheKey(cwd, filePath, preIdentity, encoding);
          if (ranged) {
            const cached = cache.entries.get(cacheKey);
            if (cached) {
              const reqStart = options.startLine ?? 1;
              const plan = planRangeReuse(cached, reqStart, options.endLine);
              if (plan.kind === "hit") {
                const recheckDenied = await checkPathBoundary(filePath, "read");
                if (recheckDenied) {
                  deleteCacheEntry(cache, cacheKey);
                  return { output: recheckDenied, isError: true };
                }
                const openOk = await verifyReadableWithIdentity(filePath, preIdentity);
                if (openOk) {
                  const assembled = assembleRangedResultFromCache(cached, filePath, requestedPath, reqStart, plan.endLine);
                  if (assembled) {
                    cached.lastUsed = ++cache.clock;
                    return assembled;
                  }
                } else {
                  deleteCacheEntry(cache, cacheKey);
                  return await readFreshFallback(filePath, requestedPath, options, encoding);
                }
              } else if (plan.kind === "overlap") {
                let partial: BoundedTextReadResult;
                try {
                  partial = await readBoundedText(
                    filePath,
                    requestedPath,
                    { startLine: plan.missStart, endLine: plan.missEnd },
                    encoding,
                    { allowOutOfRange: true },
                  );
                } catch {
                  deleteCacheEntry(cache, cacheKey);
                  return await readFreshFallback(filePath, requestedPath, options, encoding);
                }
                if (!partial.truncated) {
                  const postDenied = await checkPathBoundary(filePath, "read");
                  if (postDenied) {
                    deleteCacheEntry(cache, cacheKey);
                    return { output: postDenied, isError: true };
                  }
                  const postIdentity = await captureTextFileIdentity(filePath);
                  if (
                    postIdentity
                    && postIdentity.canonicalPath === preIdentity.canonicalPath
                    && postIdentity.version === preIdentity.version
                  ) {
                    storeRangeInCache(
                      cache,
                      cwd,
                      filePath,
                      preIdentity,
                      encoding,
                      partial.startLine,
                      partial.lines,
                      partial.totalLines,
                    );
                    const updated = cache.entries.get(cacheKey);
                    const finalEnd = options.endLine !== undefined && updated?.eofLine !== undefined
                      ? Math.min(options.endLine, updated.eofLine)
                      : (options.endLine ?? updated?.eofLine);
                    if (updated && finalEnd !== undefined && finalEnd >= reqStart) {
                      const assembled = assembleRangedResultFromCache(updated, filePath, requestedPath, reqStart, finalEnd);
                      if (assembled) {
                        updated.lastUsed = ++cache.clock;
                        return assembled;
                      }
                    }
                  } else {
                    deleteCacheEntry(cache, cacheKey);
                  }
                }
                return await readFreshFallback(filePath, requestedPath, options, encoding);
              }
            }
          }

          const run = async (): Promise<InflightTextReadEntry> => {
            try {
              const read = await readBoundedText(filePath, requestedPath, options, encoding);
              const postIdentity = await captureTextFileIdentity(filePath);
              const stable = postIdentity !== null
                && postIdentity.canonicalPath === preIdentity.canonicalPath
                && postIdentity.version === preIdentity.version;
              if (!read.truncated && stable) {
                storeRangeInCache(
                  cache,
                  cwd,
                  filePath,
                  preIdentity,
                  encoding,
                  read.startLine,
                  read.lines,
                  read.totalLines,
                );
              }
              return { ok: true, result: read.result, truncated: read.truncated, stable };
            } catch (error) {
              return { ok: false, truncated: false, stable: false, error };
            }
          };
          const entryPromise = run();
          inflight.set(key, entryPromise);
          try {
            const own = await entryPromise;
            if (!own.ok) throw own.error;
            return cloneToolResult(own.result!);
          } finally {
            if (inflight.get(key) === entryPromise) {
              inflight.delete(key);
            }
          }
        }
      }

      const info = await stat(filePath);
      if (info.isFile() && !DOCUMENT_EXTENSIONS.has(extname(filePath).toLowerCase())) {
        return (await readBoundedText(filePath, requestedPath, options, encoding)).result;
      }
      const result = await readFileContext(filePath, options);
      return { output: result.output, contentBlocks: result.contentBlocks, isError: false };
    } catch (err) {
      return {
        output: `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};
