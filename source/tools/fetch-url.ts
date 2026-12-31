import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import { ResponseDecoder } from "../utils/response-text.js";
import { assertSafeUrl, pinnedLookup, UnsafeUrlError } from "../utils/safe-url.js";
import { tempOutputManager, type TemporaryOutput } from "../utils/temp-output.js";
import type { ToolDefinition, ToolResult } from "./types.js";

const MAX_OUTPUT = 40_000;
const PREVIEW_HALF = 19_000;
const SPILL_THRESHOLD = 38_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = new Set([
  "content-length", "content-type", "content-encoding", "content-language", "content-location", "transfer-encoding",
]);

/** Methods that only read; everything else mutates and must be confirmed. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** Headers that must never follow a redirect to a different origin. */
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);

function utf8Prefix(buffer: Buffer, bytes: number): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(0, bytes), { stream: true });
}

function utf8Tail(buffer: Buffer, bytes: number): string {
  let start = Math.max(0, buffer.length - bytes);
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString("utf8");
}

class ResponseCapture {
  private total = 0;
  private small: Buffer[] = [];
  private first = Buffer.alloc(0);
  private last = Buffer.alloc(0);
  private log?: TemporaryOutput;
  private unavailable = false;
  private failure = "could not save";
  partial = false;

  private discardLog(error?: unknown): void {
    this.unavailable = true;
    if (error instanceof Error && error.message.includes("quota")) this.failure = "retention quota reached";
    this.log?.discard();
    this.log = undefined;
  }

  private spill(): void {
    try {
      if (!this.log && !this.unavailable) {
        this.log = tempOutputManager.create(MAX_RESPONSE_BYTES);
        for (const previous of this.small) this.log.write(previous);
      }
    } catch (error) {
      this.discardLog(error);
    }
    this.small = [];
  }

  capture(text: string): void {
    if (!text) return;
    let chunk = Buffer.from(text, "utf8");
    // Invalid UTF8 can expand on decoding. Bound decoded storage as well as
    // the incoming byte stream, without leaving a partial codepoint in the log.
    const remaining = MAX_RESPONSE_BYTES - this.total;
    if (chunk.length > remaining) {
      this.partial = true;
      chunk = Buffer.from(utf8Prefix(chunk, remaining));
    }
    if (!chunk.length) return;
    this.total += chunk.length;
    if (this.first.length < PREVIEW_HALF) {
      this.first = Buffer.concat([this.first, chunk.subarray(0, PREVIEW_HALF - this.first.length)]);
    }
    this.last = Buffer.from(chunk.length >= PREVIEW_HALF
      ? chunk.subarray(chunk.length - PREVIEW_HALF)
      : Buffer.concat([this.last, chunk]).subarray(-PREVIEW_HALF));
    if (this.total <= SPILL_THRESHOLD) {
      this.small.push(Buffer.from(chunk));
      return;
    }
    this.spill();
    try {
      this.log?.write(chunk);
    } catch {
      // Disk failures must not turn an HTTP success into a failed request.
      this.discardLog();
    }
  }

  finish(status: string, readError?: string, headerBlock = ""): string {
    const warning = (this.partial
      ? "\nWarning: partial response capture (16 MiB limit reached); remaining response was cancelled."
      : "") + (readError ? `\nWarning: response read failed: ${utf8Prefix(Buffer.from(readError), 1_000)}; capture is partial.` : "");
    const prefix = `${utf8Prefix(Buffer.from(status), 1_000)}\n${headerBlock}`;
    if (this.total <= SPILL_THRESHOLD) {
      const output = prefix + Buffer.concat(this.small).toString("utf8") + warning;
      if (Buffer.byteLength(output) <= MAX_OUTPUT) return output;
      this.spill();
    }
    let path: string | undefined;
    if (this.log) {
      try { path = this.log.publish(); }
      catch (error) { this.discardLog(error); }
    }
    const retrieval = path
      ? `\n${this.partial || readError ? "Partial" : "Full"} response saved to: ${path}\nUse read_file with path and line ranges, or grep_search with path and a pattern, to retrieve more.`
      : `\nWarning: full response log unavailable (${this.failure}); omitted content is unavailable; only the bounded preview is retained.`;
    const marker = `\n...(${this.total} captured bytes; middle omitted)...\n`;
    const suffix = warning + retrieval;
    const budget = Math.max(0, MAX_OUTPUT - Buffer.byteLength(prefix + marker + suffix));
    const half = Math.min(PREVIEW_HALF, Math.floor(budget / 2));
    return prefix + utf8Prefix(this.first, half) + marker + utf8Tail(this.last, half) + suffix;
  }
}

/** The minimal response surface the capture loop consumes. */
export interface TransportResponse {
  status: number;
  statusText: string;
  /** Alternating header names and values, in wire order. */
  rawHeaders?: readonly string[];
  /** Async byte stream of the response body, or undefined for an empty body. */
  body?: AsyncIterable<Uint8Array>;
  /** Cancel an in-progress body read (quota reached / streamed error). */
  cancel(): void | Promise<void>;
}

export interface TransportRequest {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

/**
 * Pluggable transport. The default implementation resolves + validates DNS,
 * pins the socket to the checked IP, and re-validates every redirect. Tests
 * inject a fake transport to exercise the capture path without real network
 * access (the SSRF guard itself is tested directly against `assertSafeUrl`).
 */
export type Transport = (url: string, request: TransportRequest) => Promise<TransportResponse>;

let activeTransport: Transport | undefined;

/** Test-only hook to replace the network transport. Pass undefined to restore. */
export function setFetchTransport(transport: Transport | undefined): void {
  activeTransport = transport;
}

/** Convert a Node IncomingMessage into the small transport response contract. */
function fromIncoming(message: IncomingMessage, method: string): TransportResponse {
  const status = message.statusCode ?? 0;
  const encoding = message.headers["content-encoding"]?.trim().toLowerCase();
  // HEAD and bodyless statuses can describe an encoded representation without
  // sending any compressed bytes (which would otherwise fail decompression).
  const hasBody = method !== "HEAD" && status !== 204 && status !== 205 && status !== 304;
  const decoder = !hasBody ? undefined
    : encoding === "gzip" ? createGunzip()
    : encoding === "deflate" ? createInflate()
    : encoding === "br" ? createBrotliDecompress() : undefined;
  if (decoder) {
    // Unlike pipe(), pipeline forwards source failures and tears down both
    // streams on decoder failure/cancellation. The iterator reports the error;
    // the callback observes completion without an unhandled rejected promise.
    pipeline(message, decoder, () => {});
  }
  return {
    status,
    statusText: message.statusMessage ?? "",
    rawHeaders: message.rawHeaders,
    body: decoder ?? message,
    cancel: () => { decoder?.destroy(); message.destroy(); },
  };
}

/** Bound DNS validation by the same deadline as every HTTP hop and body read. */
async function validateUrl(input: string, signal: AbortSignal): Promise<Awaited<ReturnType<typeof assertSafeUrl>>> {
  signal.throwIfAborted();
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([assertSafeUrl(input), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Headers minus credential headers, used when a redirect crosses origins. */
export function stripCredentials(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase())),
  );
}

export function sameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.host === b.host;
}

/**
 * Default transport: validated, IP-pinned request with manual redirect
 * re-validation and cross-origin credential stripping. Never follows a redirect
 * to a private/reserved/metadata target, because every hop runs back through
 * `assertSafeUrl` and the connection is pinned to the checked address.
 */
async function nodeTransport(initialUrl: string, request: TransportRequest): Promise<TransportResponse> {
  let currentUrl = initialUrl;
  let headers = request.headers;
  let method = request.method;
  let body = request.body;

  for (let hop = 0; ; hop++) {
    const target = await validateUrl(currentUrl, request.signal);
    request.signal.throwIfAborted();
    const response = await sendOnce(target.url, target, { method, headers, body, signal: request.signal });

    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    const redirect = REDIRECT_STATUSES.has(status) && typeof location === "string" && location.length > 0;
    if (!redirect) return fromIncoming(response, method);

    response.destroy(); // Drain the redirect body; we only need the Location.
    if (hop >= MAX_REDIRECTS) {
      throw new UnsafeUrlError(`Too many redirects (> ${MAX_REDIRECTS}) starting from ${initialUrl}.`);
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, target.url);
    } catch {
      throw new UnsafeUrlError(`Redirect to invalid URL "${location}".`);
    }
    // Strip credentials when the redirect leaves the original origin so an
    // open redirect cannot forward Authorization/Cookie to a third party.
    if (!sameOrigin(nextUrl, target.url)) headers = stripCredentials(headers);
    // Fetch rewrites only POST for 301/302, and non-GET/HEAD for 303.
    if ((status === 303 && method !== "GET" && method !== "HEAD") ||
      ((status === 301 || status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !BODY_HEADERS.has(name.toLowerCase())));
    }
    currentUrl = nextUrl.toString();
  }
}

interface IncomingRequest { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }

/** Issue a single pinned request (no redirect handling) and resolve the raw IncomingMessage. */
function sendOnce(url: URL, target: Awaited<ReturnType<typeof assertSafeUrl>>, request: IncomingRequest): Promise<IncomingMessage> {
  const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = requestFn(url, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      // Pin DNS to the already-validated address: the socket connects to the
      // exact IP we checked, closing the rebinding window.
      lookup: pinnedLookup(target),
    }, resolve);
    req.on("error", reject);
    if (request.body !== undefined) req.write(request.body);
    req.end();
  });
}

const RESPONSE_CREDENTIAL_HEADERS = new Set([...CREDENTIAL_HEADERS, "set-cookie"]);

function escapeHttpControls(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function renderResponseHeaders(headers: readonly string[]): string {
  const lines: string[] = [];
  let bytes = 0;
  for (let index = 0; index + 1 < headers.length; index += 2) {
    const name = headers[index]!;
    const value = RESPONSE_CREDENTIAL_HEADERS.has(name.toLowerCase()) ? "[redacted]" : headers[index + 1]!;
    const line = `${escapeHttpControls(name)}: ${escapeHttpControls(value)}`;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > 8_000) {
      lines.push("[Response header output truncated]");
      break;
    }
    lines.push(line);
  }
  return `Response headers:\n${lines.join("\n")}\n\n`;
}

export const fetchUrlTool: ToolDefinition = {
  schema: {
    name: "fetch_url",
    description:
      "Fetch content from a URL. Supports custom headers for authenticated API access. " +
      "Returns the response body as text (raw HTML for pages), or only the status for HEAD.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "The URL to fetch" },
        method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"], description: "HTTP method (default: GET)" },
        headers: {
          type: "object",
          description: "Custom headers (e.g. Authorization, Content-Type)",
          additionalProperties: { type: "string" },
        },
        body: { type: "string", description: "Request body for POST/PUT/PATCH" },
        include_headers: { type: "boolean", description: "Include redacted response headers before the body (default: false)." },
      },
      required: ["url"],
    },
  },

  async execute(input): Promise<ToolResult> {
    if (input.include_headers !== undefined && typeof input.include_headers !== "boolean") {
      return { output: "Invalid include_headers: expected a boolean.", isError: true };
    }
    const url = String(input.url);
    const method = String(input.method ?? "GET").toUpperCase();
    if (method === "HEAD" && input.body != null) {
      return { output: "HEAD requests cannot include a body.", isError: true };
    }
    const headers = (input.headers ?? {}) as Record<string, string>;
    const body = input.body ? String(input.body) : undefined;
    const transport = activeTransport ?? nodeTransport;
    try {
      const res = await transport(url, {
        method,
        headers: { "User-Agent": "Agav-CLI/0.1", ...headers },
        body,
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      const capture = new ResponseCapture();
      let readError: string | undefined;
      if (method === "HEAD") {
        // Only the status is useful for HEAD; release the stream without reading it.
        try { await res.cancel(); } catch { }
      } else if (res.body) {
        const names = res.rawHeaders ?? [];
        const type = names.findIndex((name, index) => index % 2 === 0 && name.toLowerCase() === "content-type");
        const decoder = new ResponseDecoder(type < 0 ? undefined : names[type + 1]);
        let received = 0;
        let cancelled = false;
        try {
          for await (const value of res.body) {
            const remaining = MAX_RESPONSE_BYTES - received;
            const accepted = value.subarray(0, remaining);
            received += accepted.length;
            capture.capture(decoder.decode(accepted));
            if (value.length > remaining || capture.partial) {
              capture.partial = true;
              cancelled = true;
              // Cancellation can itself reject on a broken connection. Retain
              // the quota warning and original HTTP status in either case.
              await Promise.resolve(res.cancel()).catch(() => {});
              break;
            }
          }
        } catch (error) {
          readError = error instanceof Error ? error.message : String(error);
          if (!cancelled) await Promise.resolve(res.cancel()).catch(() => {});
        } finally {
          capture.capture(decoder.decode());
        }
      }
      const ok = res.status >= 200 && res.status < 300;
      return {
        output: capture.finish(
          `HTTP ${res.status} ${escapeHttpControls(res.statusText)}`, readError,
          input.include_headers ? renderResponseHeaders(res.rawHeaders ?? []) : undefined,
        ),
        isError: !ok || readError !== undefined,
      };
    } catch (error) {
      return {
        output: `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  },
};

export { SAFE_METHODS };
