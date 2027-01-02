import { createHash } from "node:crypto";
import { APIConnectionError as AnthropicConnectionError } from "@anthropic-ai/sdk/core/error";
import { APIConnectionError as OpenAIConnectionError } from "openai/core/error";
import type {
  ContentBlock,
  FailoverReason,
  LLMProvider,
  Message,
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

const GOOGLE_RPC_STATUS_CODES: Record<string, number> = {
  unavailable: 503,
  resource_exhausted: 429,
  deadline_exceeded: 408,
  internal: 500,
  unknown: 500,
  data_loss: 500,
  unimplemented: 501,
  unauthenticated: 401,
  permission_denied: 403,
  invalid_argument: 400,
  failed_precondition: 400,
  out_of_range: 400,
  not_found: 404,
  already_exists: 409,
  aborted: 409,
};

function normalizeSymbolicStatus(value: string): number | undefined {
  return GOOGLE_RPC_STATUS_CODES[value.trim().toLowerCase().replace(/[\s-]+/g, "_")];
}

function errorStatus(error: object): number | undefined {
  for (const key of ["status", "statusCode"] as const) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^\d{3}$/.test(value)) return Number(value);
    if (typeof value === "string") {
      const mapped = normalizeSymbolicStatus(value);
      if (mapped !== undefined) return mapped;
    }
  }
  return undefined;
}

const RATE_LIMIT_CODES = new Set([
  "rate_limit", "rate_limit_error", "rate_limit_exceeded", "too_many_requests",
]);
const OVERLOAD_CODES = new Set([
  "overloaded", "overloaded_error", "model_overloaded", "server_overloaded", "capacity_exceeded",
]);
const OUTAGE_CODES = new Set([
  "service_unavailable", "internal_server_error", "bad_gateway", "gateway_timeout",
  "upstream_error", "unavailable", "server_error",
]);
const PERMANENT_CODES = new Set([
  "authentication_error", "invalid_api_key", "unauthorized", "permission_denied",
  "forbidden", "invalid_request_error", "validation_error", "bad_request",
]);

export function normalizeProviderErrorCode(code: string): string {
  const normalized = code.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (RATE_LIMIT_CODES.has(normalized)) return "rate_limit";
  if (OVERLOAD_CODES.has(normalized)) return "overloaded";
  if (OUTAGE_CODES.has(normalized)) return "outage";
  return normalized;
}

function normalizeNumericCode(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined;
  const code = Math.trunc(value);
  switch (code) {
    case 400: return "bad_request";
    case 401: return "unauthorized";
    case 403: return "forbidden";
    case 404: return "not_found";
    case 408: return "timeout";
    case 409: return "conflict";
    case 422: return "validation_error";
    case 429: return "rate_limit";
    case 529: return "overloaded";
    default: return code >= 500 && code < 600 ? "outage" : undefined;
  }
}

function normalizeUpstreamCode(value: unknown): string | undefined {
  if (typeof value === "string") return normalizeProviderErrorCode(value);
  if (typeof value === "number") return normalizeNumericCode(value);
  return undefined;
}

function numericCodeToStatus(value: number): number | undefined {
  return Number.isFinite(value) && value >= 400 && value < 600 ? Math.trunc(value) : undefined;
}

/** A definitive `x-should-retry: false` veto, distinct from an unrecognized error. */
export function hasRetryVeto(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const hint = "headers" in error ? readHeader((error as { headers?: unknown }).headers, "x-should-retry") : undefined;
  return hint?.toLowerCase() === "false";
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
 * Classify only the fields an SDK or adapter reported explicitly. Message
 * heuristics run afterwards so a numeric word in an unrelated detail cannot
 * turn a validation failure into a provider switch.
 */
export function classifyStructuredFailoverError(error: unknown): FailoverReason | null {
  if (!error || typeof error !== "object" || hasRetryVeto(error)) return null;
  const source = error as Record<string, unknown>;
  const hint = "headers" in source ? readHeader(source.headers, "x-should-retry") : undefined;

  const status = errorStatus(source);
  if (status !== undefined) {
    if (status === 429) return "rate_limit";
    if (status === 529) return "overloaded";
    if (status === 408) return "network";
    if (status >= 500 && status < 600) return "outage";
    return null;
  }

  const codes = (["code", "type"] as const)
    .map(key => normalizeUpstreamCode(source[key]))
    .filter((code): code is string => code !== undefined);
  if (codes.some(code => PERMANENT_CODES.has(code))) return null;
  for (const code of codes) {
    if (code === "rate_limit" || RATE_LIMIT_CODES.has(code)) return "rate_limit";
    if (code === "overloaded" || OVERLOAD_CODES.has(code)) return "overloaded";
    if (code === "outage" || OUTAGE_CODES.has(code)) return "outage";
    if (code === "timeout" || code === "etimedout") return "network";
  }

  if (hint === "true") return "outage";
  return classifyNetworkCause(error, 0);
}

/**
 * Classify a provider error as failover-worthy. Rate limits (429), overload
 * (529), server outages (5xx), request timeouts (408), and network failures
 * qualify; authentication, validation, and "do not retry" responses do not.
 */
export function classifyFailoverError(error: unknown): FailoverReason | null {
  if (hasRetryVeto(error)) return null;
  const structured = classifyStructuredFailoverError(error);
  if (structured) return structured;
  if (!error || typeof error !== "object") return null;
  const codes = (["code", "type"] as const)
    .map(key => normalizeUpstreamCode((error as Record<string, unknown>)[key]))
    .filter((code): code is string => code !== undefined);
  if (errorStatus(error) !== undefined || codes.some(code => PERMANENT_CODES.has(code))) return null;

  if (error instanceof Error) {
    const message = error.message;
    if (/\b(?:invalid (?:input|request|api key)|authentication (?:error|failed)|unauthori[sz]ed|permission denied|validation (?:error|failed)|cannot be accessed|access denied)\b/i.test(message)) return null;
    if (/\b(?:http|status|api error)\s*[:=]?\s*429\b/i.test(message)
      || /\b429\s+(?:too many requests|rate limit)/i.test(message)
      || /\b(?:rate.?limit|too many requests)\b/i.test(message)) return "rate_limit";
    if (/\b(?:http|status|api error)\s*[:=]?\s*529\b/i.test(message)
      || /\boverloaded\b/i.test(message)) return "overloaded";
    if (/\b(?:http|status|api error)\s*[:=]?\s*408\b/i.test(message)
      || /\b408\s+(?:request timeout|timeout)\b/i.test(message)) return "network";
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

/** Carry an adapter's structured error fields through the stream boundary. */
export function providerStreamError(prefix: string, detail: string, upstream?: unknown): Error {
  const error = new Error(prefix ? `${prefix}: ${detail}` : detail);
  if (!upstream || typeof upstream !== "object") return error;
  const source = upstream as Record<string, unknown>;
  const status = errorStatus(source)
    ?? (typeof source.code === "number" ? numericCodeToStatus(source.code) : undefined);
  const code = normalizeUpstreamCode(source.code)
    ?? (typeof source.status === "string" ? normalizeProviderErrorCode(source.status) : undefined);
  const type = typeof source.type === "string" ? normalizeProviderErrorCode(source.type) : undefined;
  const headers = source.headers;
  const fields: Record<string, unknown> = {
    ...(code ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(type ? { type } : {}),
    ...(headers && typeof headers === "object" ? { headers } : {}),
  };
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(error, key, { value, enumerable: false, configurable: true, writable: true });
  }
  return error;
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

function isThinkingBlock(block: ContentBlock): boolean {
  return block.type === "thinking" || block.type === "redacted_thinking";
}

function thinkingRoute(block: ContentBlock): string | undefined {
  const value = block.providerMetadata?.failoverThinkingRoute;
  return typeof value === "string" ? value : undefined;
}

function markThinkingRoute(block: ContentBlock, route: string): ContentBlock {
  return { ...block, providerMetadata: { ...block.providerMetadata, failoverThinkingRoute: route } };
}

function activeToolRoundStart(messages: Message[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "assistant" && message.content.some(block => block.type === "tool_use")) return i;
  }
  return undefined;
}

/**
 * Project request messages for a different signed-thinking prefix without
 * mutating the shared conversation. Only the active tool round is rewritten as
 * historical text; completed rounds stay in the transcript as recorded. Authoritative
 * state changes belong to `ConversationState.prepareThinkingPrefix()`.
 */
export function reconcileMessagesForPrefix(messages: Message[], prefix: string, route: string): Message[] {
  const isStale = (message: Message, block: ContentBlock): boolean => isThinkingBlock(block)
    && (thinkingRoute(block) !== route
      || (message.thinkingPrefix !== undefined && message.thinkingPrefix !== prefix));
  const stale = messages.some(message => message.content.some(block => isStale(message, block)));
  const projected = messages.map(message => {
    const content = message.content.filter(block => !isStale(message, block));
    return { ...message, content, ...(content.some(isThinkingBlock) ? { thinkingPrefix: prefix } : {}) };
  });
  if (!stale) return projected;

  const roundStart = activeToolRoundStart(messages);
  if (roundStart === undefined) return projected;
  const rewritten = projected.map((message, index) => {
    if (index < roundStart) return message;
    return { ...message, content: message.content.flatMap((block): ContentBlock[] => {
      if (block.type === "tool_use") {
        return [{ type: "text", text:
          `[Previous tool call ${block.toolCallId}: ${block.toolName}] ${JSON.stringify(block.toolInput ?? {})}` }];
      }
      if (block.type === "tool_result") {
        return [{ type: "text", text:
          `[Previous tool result ${block.toolCallId}${block.isError ? " (error)" : ""}] ${block.toolResult ?? ""}` },
        ...(block.toolResultContent ?? [])];
      }
      return [block];
    }) };
  });
  rewritten.push({ role: "user", internal: true, content: [{ type: "text", text:
    "[Request prefix changed. The previous tool round is now historical context, not pending tool calls. Continue using the recorded results; do not repeat completed actions.]" }] });
  return rewritten;
}

/** Prepare the request the target adapter will actually receive. */
export function prepareFailoverRequest(
  provider: LLMProvider,
  params: StreamParams,
  model: string,
): { params: StreamParams; prefix: string } {
  const projected: StreamParams = { ...params, model };
  const prefix = provider.getThinkingPrefix?.(projected) ?? createHash("sha256")
    .update(JSON.stringify([provider.name, model, projected.systemPrompt ?? "", projected.tools, projected.effort]))
    .digest("hex");
  return { params: { ...projected, messages: reconcileMessagesForPrefix(params.messages, prefix, `${provider.name}/${model}`) }, prefix };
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

  private async *dispatch(provider: LLMProvider, params: StreamParams, model: string): AsyncIterable<StreamEvent> {
    const prepared = prepareFailoverRequest(provider, params, model);
    const route = `${provider.name}/${model}`;
    for await (const event of provider.stream(prepared.params)) {
      yield event.type === "thinking_block"
        ? { ...event, block: markThinkingRoute(event.block, route) }
        : event;
    }
  }

  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    const current = this.routeFor(params.model);
    if (current.fallback) {
      yield* this.dispatch(current.provider, params, current.model);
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
    yield* this.dispatch(this.fallback, params, this.fallbackModel);
  }
}
