import type { LLMProvider, StreamParams, StreamEvent } from "./types.js";
import { setTimeout as delayWithSignal } from "node:timers/promises";
import { APIConnectionError as AnthropicConnectionError } from "@anthropic-ai/sdk/core/error";
import { APIConnectionError as OpenAIConnectionError } from "openai/core/error";

const DEFAULT_MAX_RETRIES = 5;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
const MAX_RETRY_AFTER_MS = 120_000;

export function providerHttpError(provider: string, { status, headers }: Response, detail: string): Error {
  return Object.assign(new Error(`${provider} API error ${status}: ${detail}`), { status, headers });
}

function retryAfterMs(headers: unknown): number | undefined {
  if (!headers || typeof headers !== "object") return;
  const get = (name: string) => {
    const value = headers instanceof Headers ? headers.get(name) : (headers as Record<string, unknown>)[name];
    return typeof value === "string" ? value.trim() : undefined;
  };
  const ms = get("retry-after-ms");
  if (ms && /^\d+(\.\d+)?$/.test(ms)) return Number(ms);

  const after = get("retry-after");
  if (!after) return;
  if (/^\d+(\.\d+)?$/.test(after)) return Number(after) * 1000;
  // Date.parse also accepts bare numbers (including negative delays) as dates.
  if (/^[a-z]+[,\s]/i.test(after)) {
    const date = Date.parse(after);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
}

// Respect provider hints when possible, then fall back to a small exponential backoff.
function getRetryDelay(attempt: number, err: unknown): number {
  if (err && typeof err === "object" && "headers" in err) {
    const hinted = retryAfterMs(err.headers);
    if (hinted !== undefined) return Math.min(hinted, MAX_RETRY_AFTER_MS);
  }
  // Use bounded exponential backoff so transient outages cool down without hanging forever.
  return Math.min(1000 * Math.pow(2, attempt), 8000);
}

function isRetryable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;

  // An HTTP rejection is authoritative even if its body mentions a network error.
  if ("status" in err && typeof err.status === "number") return RETRYABLE_STATUS.has(err.status);
  if (err instanceof OpenAIConnectionError || err instanceof AnthropicConnectionError) return true;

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
          yield {
            type: "retry",
            message: `Request failed (${lastError.message}). Retrying in ${Math.ceil(delay / 1000)}s... (attempt ${attempt + 1}/${this.maxRetries})`,
            delayMs: delay,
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
