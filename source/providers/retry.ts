import type { LLMProvider, StreamParams, StreamEvent } from "./types.js";
import { setTimeout as delayWithSignal } from "node:timers/promises";
import { APIConnectionError as AnthropicConnectionError } from "@anthropic-ai/sdk/core/error";
import { APIConnectionError as OpenAIConnectionError } from "openai/core/error";
import { classifyStructuredFailoverError, hasRetryVeto } from "./failover.js";

const DEFAULT_MAX_RETRIES = 5;
const MAX_RETRY_AFTER_MS = 120_000;

export function providerHttpError(provider: string, { status, headers }: Response, detail: string): Error {
  return Object.assign(new Error(`${provider} API error ${status}: ${detail}`), { status, headers });
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return;
  const value = headers instanceof Headers ? headers.get(name) : (headers as Record<string, unknown>)[name];
  return typeof value === "string" ? value.trim() : undefined;
}

function retryAfterMs(headers: unknown): number | undefined {
  const ms = readHeader(headers, "retry-after-ms");
  if (ms && /^\d+(\.\d+)?$/.test(ms)) return Number(ms);

  const after = readHeader(headers, "retry-after");
  if (!after) return;
  if (/^\d+(\.\d+)?$/.test(after)) return Number(after) * 1000;
  // Date.parse also accepts bare numbers (including negative delays) as dates.
  if (/^[a-z]+[,\s]/i.test(after)) {
    const date = Date.parse(after);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
}

// A provider's delay is a minimum. If we can't wait that long, don't retry early.
function getRetryDelay(attempt: number, err: unknown): number | undefined {
  if (err && typeof err === "object" && "headers" in err) {
    const hinted = retryAfterMs(err.headers);
    if (hinted !== undefined) return hinted <= MAX_RETRY_AFTER_MS ? hinted : undefined;
  }
  // Use bounded exponential backoff so transient outages cool down without hanging forever.
  return Math.min(1000 * Math.pow(2, attempt), 8000);
}

function isRetryable(err: unknown): boolean {
  if (!err || typeof err !== "object" || hasRetryVeto(err)) return false;

  // Keep the SDKs' HTTP policy without stacking their retries on top of ours.
  if ("status" in err && typeof err.status === "number") {
    const hint = "headers" in err && readHeader(err.headers, "x-should-retry");
    if (hint === "true") return true;
    if (hint === "false") return false;
    const { status } = err;
    return status === 408 || status === 409 || status === 429 || (status >= 500 && status < 600);
  }
  if (err instanceof OpenAIConnectionError || err instanceof AnthropicConnectionError) return true;
  if (classifyStructuredFailoverError(err)) return true;

  // Network errors
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      msg.includes("econnreset") ||
      msg.includes("econnrefused") ||
      msg.includes("etimedout") ||
      msg.includes("fetch failed") ||
      msg.includes("network")
    ) {
      return true;
    }
  }

  return false;
}

// Wrap a provider with retry-on-transient-failure behavior without changing its outward interface.
export class RetryProvider implements LLMProvider {
  readonly name: string;
  private inner: LLMProvider;
  private maxRetries: number;
  /**
   * Optional capabilities must be forwarded explicitly. The agent loop probes
   * `provider.getContextWindow` on this wrapper, so dropping the method here
   * would silently disable context-window discovery for wrapped providers.
   */
  readonly getThinkingPrefix?: LLMProvider["getThinkingPrefix"];
  readonly getContextWindow?: LLMProvider["getContextWindow"];
  readonly isContextWindowConfirmedMissing?: LLMProvider["isContextWindowConfirmedMissing"];
  readonly reportsCachedInputSeparately?: LLMProvider["reportsCachedInputSeparately"];

  constructor(inner: LLMProvider, maxRetries = DEFAULT_MAX_RETRIES) {
    this.inner = inner;
    this.name = inner.name;
    this.maxRetries = maxRetries;
    if (inner.getThinkingPrefix) {
      this.getThinkingPrefix = inner.getThinkingPrefix.bind(inner);
    }
    if (inner.getContextWindow) {
      this.getContextWindow = inner.getContextWindow.bind(inner);
    }
    if (inner.isContextWindowConfirmedMissing) {
      this.isContextWindowConfirmedMissing = inner.isContextWindowConfirmedMissing.bind(inner);
    }
    if (inner.reportsCachedInputSeparately) {
      this.reportsCachedInputSeparately = inner.reportsCachedInputSeparately.bind(inner);
    }
  }

  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let emittedContent = false;
      let failure: Error | undefined;
      try {
        params.signal?.throwIfAborted();
        for await (const event of this.inner.stream(params)) {
          // A structured error event before any output is the streamed form of
          // a thrown request failure. Give it the same retry budget instead of
          // committing it as output and skipping straight to failover.
          if (event.type === "error" && !emittedContent && !params.signal?.aborted
            && isRetryable(event.error)) {
            failure = event.error instanceof Error ? event.error : new Error(String(event.error));
            break;
          }
          // Replaying committed thinking, visible output, or a partial tool call cannot be rolled back
          // safely, especially when stdout is streamed in headless mode.
          if ((event.type === "text_delta" || event.type === "thinking_delta") && event.text.length > 0
            || event.type === "tool_call_start" || event.type === "tool_call_delta"
            || event.type === "tool_call_end" || event.type === "message_end"
            || event.type === "thinking_block" || event.type === "error") {
            emittedContent = true;
          }
          yield event;
        }
        if (!failure) return;
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
      }

      if (!emittedContent && !params.signal?.aborted && attempt < this.maxRetries && isRetryable(failure)) {
        const delay = getRetryDelay(attempt, failure);
        if (delay === undefined) throw failure;
        // Print mode writes `message` to stderr, where "attempt" counts retries. The TUI
        // counts requests from the structured fields instead (attempt + 1 of maxRetries + 1).
        yield {
          type: "retry",
          message: `Request failed (${failure.message}). Retrying in ${Math.ceil(delay / 1000)}s... (attempt ${attempt + 1}/${this.maxRetries})`,
          delayMs: delay,
          reason: failure.message,
          attempt: attempt + 1,
          maxRetries: this.maxRetries,
        };
        await delayWithSignal(delay, undefined, { signal: params.signal });
        continue;
      }

      throw failure;
    }

    throw new Error("Maximum retries exceeded");
  }
}
