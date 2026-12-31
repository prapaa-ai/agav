import { createHash } from "node:crypto";
import { APIConnectionError as AnthropicConnectionError } from "@anthropic-ai/sdk/core/error";
import { APIConnectionError as OpenAIConnectionError } from "openai/core/error";
import type {
  FailoverReason,
  LLMProvider,
  ProviderRoute,
  StreamEvent,
  StreamParams,
} from "./types.js";

export type { FailoverReason } from "./types.js";

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return;
  const value = headers instanceof Headers ? headers.get(name) : (headers as Record<string, unknown>)[name];
  return typeof value === "string" ? value.trim() : undefined;
}

function errorStatus(error: object): number | undefined {
  for (const key of ["status", "statusCode"] as const) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === "number") return value;
  }
  return undefined;
}

function classifyNetworkCause(error: unknown, depth: number): FailoverReason | null {
  if (depth > 2 || !error || typeof error !== "object") return null;
  if (error instanceof OpenAIConnectionError || error instanceof AnthropicConnectionError) return "network";
  const code = "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code.toUpperCase()
    : undefined;
  if (code && NETWORK_ERROR_CODES.has(code)) return "network";
  if ("cause" in error) return classifyNetworkCause((error as { cause?: unknown }).cause, depth + 1);
  return null;
}

/**
 * Classify a provider error as failover-worthy. Rate limits (429), overload
 * (529), server outages (5xx), request timeouts (408), and network failures
 * qualify; authentication, validation, and "do not retry" responses do not.
 */
export function classifyFailoverError(error: unknown): FailoverReason | null {
  if (!error || typeof error !== "object") return null;

  const status = errorStatus(error);
  if (status !== undefined) {
    const hint = "headers" in error
      ? readHeader((error as { headers?: unknown }).headers, "x-should-retry")
      : undefined;
    if (hint === "false") return null;
    if (status === 429) return "rate_limit";
    if (status === 529) return "overloaded";
    if (status === 408) return "network";
    if (status >= 500 && status < 600) return "outage";
    return null;
  }

  const network = classifyNetworkCause(error, 0);
  if (network) return network;

  if (error instanceof Error) {
    const message = error.message;
    if (/\b429\b|rate.?limit|too many requests/i.test(message)) return "rate_limit";
    if (/\b529\b|overloaded/i.test(message)) return "overloaded";
    if (/\b(?:api error|http|status)\s*[:=]?\s*5\d\d\b/i.test(message)
      || /\b(?:500|502|503|504)\b.*(?:error|unavailable|gateway|timeout|internal)/i.test(message)
      || /service unavailable|bad gateway|gateway timeout|internal server error/i.test(message)) {
      return "outage";
    }
    if (/econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|fetch failed|network error|network is unreachable|socket hang up|connection (?:closed|reset|refused|timed out)/i.test(message)) {
      return "network";
    }
  }

  return null;
}

export function describeFailoverReason(reason: FailoverReason): string {
  switch (reason) {
    case "rate_limit": return "rate limit";
    case "overloaded": return "provider overloaded";
    case "outage": return "provider outage";
    case "network": return "network failure";
  }
}

/** User-visible notification emitted when failover activates. */
export function failoverNotice(reason: FailoverReason, from: ProviderRoute, to: ProviderRoute): string {
  return `Failover activated: ${from.provider}/${from.model} failed (${describeFailoverReason(reason)}). Switching to ${to.provider}/${to.model}.`;
}

function isContentEvent(event: StreamEvent): boolean {
  return ((event.type === "text_delta" || event.type === "thinking_delta") && event.text.length > 0)
    || event.type === "tool_call_start" || event.type === "tool_call_delta"
    || event.type === "tool_call_end" || event.type === "message_end"
    || event.type === "thinking_block" || event.type === "failover";
}

export interface FailoverProviderOptions {
  primary: LLMProvider;
  fallback: LLMProvider;
  fallbackModel: string;
}

/**
 * Wraps a primary provider with an optional fallback route. After a
 * failover-worthy failure with no emitted content, it projects the request to
 * the fallback provider/model, emits a `failover` notification, and stays on
 * the fallback for the same primary model until the requested model changes.
 */
export class FailoverProvider implements LLMProvider {
  readonly name: string;
  private readonly primary: LLMProvider;
  private readonly fallback: LLMProvider;
  private readonly fallbackModel: string;
  private activeFor: string | undefined;

  readonly getThinkingPrefix?: LLMProvider["getThinkingPrefix"];
  readonly getContextWindow?: LLMProvider["getContextWindow"];
  readonly isContextWindowConfirmedMissing?: LLMProvider["isContextWindowConfirmedMissing"];
  readonly reportsCachedInputSeparately?: LLMProvider["reportsCachedInputSeparately"];

  constructor(options: FailoverProviderOptions) {
    this.primary = options.primary;
    this.fallback = options.fallback;
    this.fallbackModel = options.fallbackModel;
    // Keep the primary identity stable for host checks that compare against
    // configuration; `projectRoute` reports the active route explicitly.
    this.name = options.primary.name;

    if (this.primary.getThinkingPrefix || this.fallback.getThinkingPrefix) {
      this.getThinkingPrefix = (params) => this.thinkingPrefix(params);
    }
    if (this.primary.getContextWindow || this.fallback.getContextWindow) {
      this.getContextWindow = async (model, signal) => {
        const route = this.routeFor(model);
        return route.provider.getContextWindow?.(route.model, signal);
      };
    }
    if (this.primary.isContextWindowConfirmedMissing || this.fallback.isContextWindowConfirmedMissing) {
      this.isContextWindowConfirmedMissing = (model) => {
        const route = this.routeFor(model);
        return route.provider.isContextWindowConfirmedMissing?.(route.model) ?? false;
      };
    }
    if (this.primary.reportsCachedInputSeparately || this.fallback.reportsCachedInputSeparately) {
      this.reportsCachedInputSeparately = (model) => {
        const route = this.routeFor(model);
        return route.provider.reportsCachedInputSeparately?.(route.model) ?? false;
      };
    }
  }

  projectRoute(model: string): ProviderRoute {
    if (this.activeFor !== undefined && model !== this.activeFor) this.activeFor = undefined;
    if (this.activeFor !== undefined) {
      return { provider: this.fallback.name, model: this.fallbackModel };
    }
    return { provider: this.primary.name, model };
  }

  private routeFor(model: string): { provider: LLMProvider; model: string; fallback: boolean } {
    if (this.activeFor !== undefined) {
      if (model === this.activeFor || model === this.fallbackModel) {
        return { provider: this.fallback, model: this.fallbackModel, fallback: true };
      }
      this.activeFor = undefined;
    }
    return { provider: this.primary, model, fallback: false };
  }

  private thinkingPrefix(params: StreamParams): string {
    const route = this.routeFor(params.model);
    const projected = route.model === params.model ? params : { ...params, model: route.model };
    const inner = route.provider.getThinkingPrefix;
    if (inner) return inner.call(route.provider, projected);
    return createHash("sha256")
      .update(JSON.stringify([route.provider.name, route.model, projected.systemPrompt ?? "", projected.tools, projected.effort]))
      .digest("hex");
  }

  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    const current = this.routeFor(params.model);
    if (current.fallback) {
      yield* current.provider.stream({ ...params, model: current.model });
      return;
    }

    let emittedContent = false;
    let failure: { error: unknown; thrown: boolean } | undefined;
    try {
      for await (const event of this.primary.stream(params)) {
        if (event.type === "error") {
          if (!emittedContent && !params.signal?.aborted && classifyFailoverError(event.error)) {
            failure = { error: event.error, thrown: false };
            break;
          }
          emittedContent = true;
          yield event;
          continue;
        }
        if (isContentEvent(event)) emittedContent = true;
        yield event;
      }
    } catch (err) {
      if (emittedContent || params.signal?.aborted) throw err;
      failure = { error: err, thrown: true };
    }

    if (!failure) return;
    const reason = classifyFailoverError(failure.error);
    if (!reason) {
      if (failure.thrown) throw failure.error;
      yield {
        type: "error",
        error: failure.error instanceof Error ? failure.error : new Error(String(failure.error)),
      };
      return;
    }

    this.activeFor = params.model;
    const from: ProviderRoute = { provider: this.primary.name, model: params.model };
    const to: ProviderRoute = { provider: this.fallback.name, model: this.fallbackModel };
    yield { type: "failover", message: failoverNotice(reason, from, to), reason, from, to };
    params.signal?.throwIfAborted();
    yield* this.fallback.stream({ ...params, model: this.fallbackModel });
  }
}
