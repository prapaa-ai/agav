import type { LLMProvider, StreamParams, StreamEvent } from "./types.js";
import { setTimeout as delayWithSignal } from "node:timers/promises";

const DEFAULT_MAX_RETRIES = 5;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 529]);

// Respect provider hints when possible, then fall back to a small exponential backoff.
function getRetryDelay(attempt: number, err: unknown): number {
  // Check for Retry-After header in API errors
  if (err && typeof err === "object" && "headers" in err) {
    const headers = (err as any).headers;
    const retryAfter = headers?.["retry-after"];
    if (retryAfter) {
      const seconds = parseInt(retryAfter, 10);
      if (!isNaN(seconds)) return seconds * 1000;
    }
  }
  // Use bounded exponential backoff so transient outages cool down without hanging forever.
  return Math.min(1000 * Math.pow(2, attempt), 8000);
}

function isRetryable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;

  // Check for status code on API errors
  if ("status" in err) {
    const status = (err as any).status;
    if (typeof status === "number" && RETRYABLE_STATUS.has(status)) return true;
  }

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
  }

  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let emittedContent = false;
      try {
        params.signal?.throwIfAborted();
        for await (const event of this.inner.stream(params)) {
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
        return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        if (!emittedContent && !params.signal?.aborted && attempt < this.maxRetries && isRetryable(err)) {
          const delay = getRetryDelay(attempt, err);
          // Print mode writes `message` to stderr, where "attempt" counts retries. The TUI
          // counts requests from the structured fields instead (attempt + 1 of maxRetries + 1).
          yield {
            type: "retry",
            message: `Request failed (${lastError.message}). Retrying in ${Math.ceil(delay / 1000)}s... (attempt ${attempt + 1}/${this.maxRetries})`,
            delayMs: delay,
            reason: lastError.message,
            attempt: attempt + 1,
            maxRetries: this.maxRetries,
          };
          await delayWithSignal(delay, undefined, { signal: params.signal });
          continue;
        }

        throw lastError;
      }
    }

    throw lastError ?? new Error("Maximum retries exceeded");
  }
}
