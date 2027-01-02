import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { runPipeMode } from "../main.js";
import { resolveFallbackRoute, fallbackConfigurationError } from "../config/fallback.js";
import { createProvider } from "../providers/registry.js";
import { RetryProvider } from "../providers/retry.js";
import {
  classifyFailoverError,
  classifyStructuredFailoverError,
  FailoverProvider,
  failoverNotice,
  hasRetryVeto,
  prepareFailoverRequest,
  providerStreamError,
} from "../providers/failover.js";
import { OpenAIProvider } from "../providers/openai.js";
import { parseInteractionStream } from "../providers/gemini-interactions.js";
import { VertexAIProvider } from "../providers/vertex-ai.js";
import type { ContentBlock, LLMProvider, Message, StreamEvent, StreamParams, ToolSchema } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";
import type { AgavConfig } from "../config/config.js";

afterEach(() => vi.restoreAllMocks());

type StreamImpl = (params: StreamParams) => AsyncIterable<StreamEvent>;

function mockProvider(name: string, impl: StreamImpl, capabilities: Partial<LLMProvider> = {}) {
  const fn = vi.fn(impl);
  const provider: LLMProvider = { name, stream: fn, ...capabilities };
  return { provider, fn };
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const httpError = (status: number, message = `HTTP ${status}`, headers?: Record<string, string>) =>
  Object.assign(new Error(message), { status, ...(headers ? { headers } : {}) });

const baseConfig: AgavConfig = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  effort: "high",
  maxTokens: 1024,
  maxIterations: 10,
  errorRetries: 1,
  permissionMode: "ask",
};

describe("classifyFailoverError", () => {
  it.each([
    [429, "rate_limit"],
    [529, "overloaded"],
    [408, "network"],
    [500, "outage"],
    [502, "outage"],
    [503, "outage"],
    [504, "outage"],
  ] as const)("classifies HTTP %i as %s", (status, reason) => {
    expect(classifyFailoverError(httpError(status))).toBe(reason);
  });

  it.each([400, 401, 403, 404, 422])("leaves HTTP %i for the caller to report", (status) => {
    expect(classifyFailoverError(httpError(status))).toBeNull();
  });

  it("honors x-should-retry: false even for outage statuses", () => {
    expect(classifyFailoverError(httpError(503, "Unavailable", { "x-should-retry": "false" }))).toBeNull();
    expect(classifyFailoverError(Object.assign(new Error("Unavailable"), {
      status: 503,
      headers: new Headers({ "x-should-retry": "false" }),
    }))).toBeNull();
  });

  it.each(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"])(
    "classifies network code %s", (code) => {
      expect(classifyFailoverError(Object.assign(new Error("socket failed"), { code }))).toBe("network");
    });

  it("classifies wrapped network causes and message-only provider failures", () => {
    expect(classifyFailoverError(Object.assign(new Error("request failed"), { cause: { code: "ECONNRESET" } }))).toBe("network");
    expect(classifyFailoverError(new Error("OpenAI API error 503: Service Unavailable"))).toBe("outage");
    expect(classifyFailoverError(new Error("429 Too Many Requests"))).toBe("rate_limit");
    expect(classifyFailoverError(new Error("Provider overloaded, try later"))).toBe("overloaded");
    expect(classifyFailoverError(new Error("socket hang up"))).toBe("network");
  });

  it("ignores non-error values and ordinary errors", () => {
    expect(classifyFailoverError(null)).toBeNull();
    expect(classifyFailoverError("boom")).toBeNull();
    expect(classifyFailoverError(new Error("invalid tool schema"))).toBeNull();
  });

  it("prefers structured status over misleading message text", () => {
    expect(classifyFailoverError(httpError(401, "HTTP 401: rate limit policy cannot be accessed"))).toBeNull();
    expect(classifyFailoverError(httpError(408, "Request Timeout"))).toBe("network");
    expect(classifyFailoverError(httpError(400, "HTTP 400: service unavailable"))).toBeNull();
    expect(classifyFailoverError(Object.assign(new Error("capacity"), { status: "429" }))).toBe("rate_limit");
    expect(classifyFailoverError(new Error("HTTP 401: rate limit policy cannot be accessed"))).toBeNull();
  });

  it("restricts numeric message heuristics to status contexts", () => {
    expect(classifyFailoverError(new Error("Invalid input: expected 429 tokens"))).toBeNull();
    expect(classifyFailoverError(new Error("Invalid input: expected 529 tokens"))).toBeNull();
    expect(classifyFailoverError(new Error("429 Too Many Requests"))).toBe("rate_limit");
    expect(classifyFailoverError(new Error("HTTP 529: overloaded"))).toBe("overloaded");
    expect(classifyFailoverError(new Error("Provider overloaded, try later"))).toBe("overloaded");
    expect(classifyFailoverError(new Error("429 token budget"))).toBeNull();
  });

  it("honors a statusless x-should-retry: false veto before failover and retry heuristics", () => {
    const veto = Object.assign(new Error("service unavailable"), { headers: { "x-should-retry": "false" } });
    expect(hasRetryVeto(veto)).toBe(true);
    expect(classifyStructuredFailoverError(veto)).toBeNull();
    expect(classifyFailoverError(veto)).toBeNull();
    expect(classifyFailoverError(Object.assign(new Error("overloaded"), {
      headers: new Headers({ "x-should-retry": "false" }),
    }))).toBeNull();
    expect(hasRetryVeto(new Error("service unavailable"))).toBe(false);
  });

  it("classifies explicit HTTP 408 message text without a numeric status", () => {
    expect(classifyFailoverError(new Error("HTTP 408: Request Timeout"))).toBe("network");
    expect(classifyFailoverError(new Error("408 Request Timeout"))).toBe("network");
    expect(classifyFailoverError(new Error("Invalid input: expected 408 tokens"))).toBeNull();
    expect(classifyFailoverError(new Error("408 token budget"))).toBeNull();
  });

  it("uses structured provider codes before message heuristics", () => {
    expect(classifyFailoverError(Object.assign(new Error("capacity"), { code: "rate_limit_exceeded" }))).toBe("rate_limit");
    expect(classifyFailoverError(Object.assign(new Error("capacity"), { code: "overloaded_error" }))).toBe("overloaded");
    expect(classifyFailoverError(Object.assign(new Error("capacity"), { code: "service_unavailable" }))).toBe("outage");
    expect(classifyFailoverError(Object.assign(new Error("capacity"), { code: "invalid_api_key" }))).toBeNull();
    expect(classifyFailoverError(Object.assign(new Error("rate limit"), { code: "validation_error" }))).toBeNull();
    expect(classifyFailoverError(Object.assign(new Error("capacity"), { status: 503, headers: { "x-should-retry": "true" } }))).toBe("outage");
  });

  it("normalizes structured fields when carrying adapter errors across the stream boundary", () => {
    const error = providerStreamError("OpenAI Responses", "upstream capacity", {
      message: "upstream capacity",
      code: " Rate-Limit-Exceeded ",
      status: "429",
      type: "error",
    });
    expect(error.message).toBe("OpenAI Responses: upstream capacity");
    expect(error).toMatchObject({ code: "rate_limit", status: 429, type: "error" });
    expect(classifyFailoverError(error)).toBe("rate_limit");
    expect(providerStreamError("Vertex AI", "failed", { code: "authentication_error" })).toMatchObject({ code: "authentication_error" });
  });
});

describe("resolveFallbackRoute", () => {
  it("resolves a bare model on the active provider", () => {
    expect(resolveFallbackRoute(baseConfig, "claude-haiku-5-5")).toEqual({
      provider: "anthropic",
      model: "claude-haiku-5-5",
    });
  });

  it("resolves provider-qualified models with colon or slash syntax", () => {
    expect(resolveFallbackRoute(baseConfig, "openai:gpt-5.4-mini")).toEqual({ provider: "openai", model: "gpt-5.4-mini" });
    expect(resolveFallbackRoute(baseConfig, "openai/gpt-5.4-mini")).toEqual({ provider: "openai", model: "gpt-5.4-mini" });
    expect(resolveFallbackRoute(baseConfig, " vertex:vertex/gemini-3.5-flash ")).toEqual({
      provider: "vertex-ai",
      model: "vertex/gemini-3.5-flash",
    });
  });

  it("keeps OpenRouter vendor/model IDs on OpenRouter unless a colon names another provider", () => {
    const openrouter = { ...baseConfig, provider: "openrouter" as const };
    expect(resolveFallbackRoute(openrouter, "anthropic/claude-fable-5.1")).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-fable-5.1",
    });
    expect(resolveFallbackRoute(openrouter, "openai:gpt-5.4-mini")).toEqual({ provider: "openai", model: "gpt-5.4-mini" });
  });

  it("does not mistake an Ollama tag for a provider prefix", () => {
    const ollama = { ...baseConfig, provider: "ollama" as const };
    expect(resolveFallbackRoute(ollama, "qwen3.8:27b")).toEqual({ provider: "ollama", model: "qwen3.8:27b" });
  });

  it("resolves built-in and configured fast/deep aliases for the target provider", () => {
    expect(resolveFallbackRoute(baseConfig, "fast")).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(resolveFallbackRoute(baseConfig, "deep")).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(resolveFallbackRoute({ ...baseConfig, fastModel: { openai: "corp-fast" } }, "openai:fast")).toEqual({
      provider: "openai",
      model: "corp-fast",
    });
    expect(resolveFallbackRoute({ ...baseConfig, deepModel: "corp-deep" }, "openai:deep")).toEqual({
      provider: "openai",
      model: "corp-deep",
    });
  });

  it("rejects an empty or prefix-only spec", () => {
    expect(() => resolveFallbackRoute(baseConfig, "   ")).toThrow(/non-empty/);
    expect(() => resolveFallbackRoute(baseConfig, "openai:")).toThrow(/missing a model|non-empty/);
  });
});

describe("fallbackConfigurationError", () => {
  it("requires credentials for a different fallback provider", () => {
    const config = { ...baseConfig, anthropicApiKey: "sk-ant-test", fallbackModel: "openai:gpt-5.4-mini" };
    expect(fallbackConfigurationError(config)).toMatch(/OpenAI API key not found/);
    expect(fallbackConfigurationError({ ...config, openaiApiKey: "sk-test" })).toBeNull();
  });

  it("enforces organization provider and model allowlists on the fallback route", () => {
    const config = {
      ...baseConfig,
      anthropicApiKey: "sk-ant-test",
      fallbackModel: "openai:gpt-5.4-mini",
      openaiApiKey: "sk-test",
      orgAllowedProviders: ["anthropic" as const],
    };
    expect(fallbackConfigurationError(config)).toMatch(/not permitted by your organization's policy/);
    expect(fallbackConfigurationError({
      ...baseConfig,
      anthropicApiKey: "sk-ant-test",
      fallbackModel: "claude-haiku-5-5",
      orgAllowedModels: ["claude-sonnet-5-5"],
    })).toMatch(/Model .* is not permitted/);
  });

  it("returns null when no fallback is configured", () => {
    expect(fallbackConfigurationError(baseConfig)).toBeNull();
    expect(fallbackConfigurationError({ ...baseConfig, fallbackModel: "  " })).toBeNull();
  });
});

describe("createProvider with fallbackModel", () => {
  it("wraps the primary provider when a same-provider fallback is configured", () => {
    const provider = createProvider({ ...baseConfig, anthropicApiKey: "sk-ant-test", fallbackModel: "claude-haiku-5-5" });
    expect(provider).toBeInstanceOf(FailoverProvider);
    expect(provider.name).toBe("anthropic");
    expect(provider.projectRoute?.("claude-sonnet-5-5")).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5" });
  });

  it("builds a different fallback provider and validates its credentials", () => {
    const provider = createProvider({
      ...baseConfig,
      anthropicApiKey: "sk-ant-test",
      openaiApiKey: "sk-test",
      fallbackModel: "openai:gpt-5.4-mini",
    });
    expect(provider).toBeInstanceOf(FailoverProvider);
    expect(() => createProvider({ ...baseConfig, anthropicApiKey: "sk-ant-test", fallbackModel: "openai:gpt-5.4-mini" }))
      .toThrow(/OpenAI API key not found/);
  });

  it("leaves providers without a fallback as plain RetryProvider", () => {
    expect(createProvider({ ...baseConfig, anthropicApiKey: "sk-ant-test" })).toBeInstanceOf(RetryProvider);
  });
});

describe("FailoverProvider stream", () => {
  const params: StreamParams = {
    model: "claude-sonnet-5-5",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };

  it("passes a healthy primary stream through without touching the fallback", async () => {
    const { provider: primary } = mockProvider("anthropic", async function* () {
      yield { type: "text_delta", text: "primary" };
      yield { type: "message_end", stopReason: "end_turn" };
    });
    const { provider: fallback, fn: fallbackFn } = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "fallback" };
    });
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });

    expect(await collect(provider.stream(params))).toEqual([
      { type: "text_delta", text: "primary" },
      { type: "message_end", stopReason: "end_turn" },
    ]);
    expect(fallbackFn).not.toHaveBeenCalled();
    expect(provider.projectRoute(params.model)).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5" });
  });

  it("projects the request onto a different fallback provider after a rate limit", async () => {
    const primaryError = httpError(429, "Rate limited");
    const { provider: primary, fn: primaryFn } = mockProvider("anthropic", async function* () {
      throw primaryError;
    });
    const { provider: fallback, fn: fallbackFn } = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "recovered" };
      yield { type: "message_end", stopReason: "end_turn" };
    });
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });

    const events = await collect(provider.stream(params));
    expect(fallbackFn).toHaveBeenCalledTimes(1);
    expect(fallbackFn.mock.calls[0]![0]).toMatchObject({ model: "gpt-5.4-mini" });
    expect(events[0]).toEqual({
      type: "failover",
      message: failoverNotice("rate_limit", { provider: "anthropic", model: "claude-sonnet-5-5" }, { provider: "openai", model: "gpt-5.4-mini" }),
      reason: "rate_limit",
      from: { provider: "anthropic", model: "claude-sonnet-5-5" },
      to: { provider: "openai", model: "gpt-5.4-mini" },
    });
    expect(events.slice(1)).toEqual([
      { type: "text_delta", text: "recovered" },
      { type: "message_end", stopReason: "end_turn" },
    ]);

    // Sticky for the same requested model: the next iteration goes straight to the fallback.
    expect(provider.projectRoute(params.model)).toEqual({ provider: "openai", model: "gpt-5.4-mini" });
    const next = await collect(provider.stream({ ...params, model: "gpt-5.4-mini" }));
    expect(next.some(event => event.type === "failover")).toBe(false);
    expect(primaryFn).toHaveBeenCalledTimes(1);
    expect(fallbackFn).toHaveBeenCalledTimes(2);

    // Requesting a new primary model clears the sticky route and tries the primary again.
    expect(provider.projectRoute("claude-opus-5-5")).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
  });

  it("supports a same-provider fallback model through a single provider", async () => {
    let calls = 0;
    const { provider, fn } = mockProvider("anthropic", async function* (request) {
      calls++;
      if (calls === 1) throw httpError(529, "Overloaded");
      expect(request.model).toBe("claude-haiku-5-5");
      yield { type: "text_delta", text: "cheaper" };
      yield { type: "message_end", stopReason: "end_turn" };
    });
    const failover = new FailoverProvider({ primary: provider, fallback: provider, fallbackModel: "claude-haiku-5-5" });
    const events = await collect(failover.stream(params));
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[1]![0]).toMatchObject({ model: "claude-haiku-5-5" });
    expect(events[0]).toMatchObject({ type: "failover", reason: "overloaded", to: { provider: "anthropic", model: "claude-haiku-5-5" } });
    expect(events.at(-2)).toEqual({ type: "text_delta", text: "cheaper" });
  });

  it("does not fail over after a non-failover error, partial output, or cancellation", async () => {
    const badRequest = httpError(400, "Invalid request");
    const primary = mockProvider("anthropic", async function* () { throw badRequest; }).provider;
    const { provider: fallback, fn: fallbackFn } = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "should not run" };
    });
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    await expect(collect(provider.stream(params))).rejects.toBe(badRequest);
    expect(fallbackFn).not.toHaveBeenCalled();

    const partialError = httpError(503, "Service unavailable");
    const partial = mockProvider("anthropic", async function* () {
      yield { type: "text_delta", text: "partial" };
      throw partialError;
    }).provider;
    const partialFailover = new FailoverProvider({ primary: partial, fallback, fallbackModel: "gpt-5.4-mini" });
    await expect(collect(partialFailover.stream(params))).rejects.toBe(partialError);
    expect(fallbackFn).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    const abortedError = httpError(429, "Rate limited");
    const abortedPrimary = mockProvider("anthropic", async function* () { throw abortedError; }).provider;
    const aborted = new FailoverProvider({ primary: abortedPrimary, fallback, fallbackModel: "gpt-5.4-mini" });
    await expect(collect(aborted.stream({ ...params, signal: controller.signal }))).rejects.toBe(abortedError);
    expect(fallbackFn).not.toHaveBeenCalled();
  });

  it("treats a classified error event as a failover trigger instead of a terminal error", async () => {
    const outage = httpError(503, "Service unavailable");
    const { provider: primary, fn: primaryFn } = mockProvider("anthropic", async function* () {
      yield { type: "message_start" };
      yield { type: "error", error: outage };
    });
    const { provider: fallback, fn: fallbackFn } = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "ok" };
      yield { type: "message_end", stopReason: "end_turn" };
    });
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    const events = await collect(provider.stream(params));
    expect(primaryFn).toHaveBeenCalledTimes(1);
    expect(fallbackFn).toHaveBeenCalledTimes(1);
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "failover", reason: "outage" }));
  });

  it("propagates a fallback failure after the failover notification", async () => {
    const fallbackError = httpError(500, "Fallback failed");
    const primary = mockProvider("anthropic", async function* () { throw httpError(429, "Rate limited"); }).provider;
    const fallback = mockProvider("openai", async function* () { throw fallbackError; }).provider;
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    const iterator = provider.stream(params)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "failover" });
    await expect(iterator.next()).rejects.toBe(fallbackError);
  });

  it("forwards capabilities to the active route", async () => {
    const primary = mockProvider("anthropic", async function* () { throw httpError(429, "Rate limited"); }, {
      getContextWindow: vi.fn(async () => 200_000),
      reportsCachedInputSeparately: () => true,
      getThinkingPrefix: (request) => `anthropic:${request.model}`,
    });
    const fallback = mockProvider("openai", async function* () {
      yield { type: "message_end", stopReason: "end_turn" };
    }, {
      getContextWindow: vi.fn(async () => 128_000),
      reportsCachedInputSeparately: () => false,
      getThinkingPrefix: (request) => `openai:${request.model}`,
    });
    const provider = new FailoverProvider({ primary: primary.provider, fallback: fallback.provider, fallbackModel: "gpt-5.4-mini" });

    expect(await provider.getContextWindow!(params.model)).toBe(200_000);
    expect(provider.reportsCachedInputSeparately!(params.model)).toBe(true);
    expect(provider.getThinkingPrefix?.({ model: params.model, messages: [] })).toBe("anthropic:claude-sonnet-5-5");

    await collect(provider.stream(params));
    expect(provider.projectRoute(params.model)).toEqual({ provider: "openai", model: "gpt-5.4-mini" });
    expect(await provider.getContextWindow!("gpt-5.4-mini")).toBe(128_000);
    expect(fallback.provider.getContextWindow).toHaveBeenCalledWith("gpt-5.4-mini", undefined);
    expect(provider.reportsCachedInputSeparately!("gpt-5.4-mini")).toBe(false);
    expect(provider.getThinkingPrefix?.({ model: "gpt-5.4-mini", messages: [] })).toBe("openai:gpt-5.4-mini");
  });
});

describe("agent loop and headless failover", () => {
  it("continues the same loop request on the fallback model and records the projected route", async () => {
    const { provider: primary, fn: primaryFn } = mockProvider("anthropic", async function* () {
      throw httpError(529, "Overloaded");
    });
    const { provider: fallback, fn: fallbackFn } = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "RECOVERED" };
      yield { type: "usage", inputTokens: 3, outputTokens: 1 };
      yield { type: "message_end", stopReason: "end_turn" };
    });
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    const conversation = new ConversationState();
    conversation.addUserMessage("Hello");
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider,
      conversation,
      toolRegistry: new ToolRegistry(),
      model: "claude-sonnet-5-5",
      maxTokens: 100,
      iterationsBudget: { remaining: 1, total: 1 },
    })) events.push(event);

    expect(primaryFn).toHaveBeenCalledTimes(1);
    expect(fallbackFn).toHaveBeenCalledTimes(1);
    expect(fallbackFn.mock.calls[0]![0]).toMatchObject({ model: "gpt-5.4-mini" });
    expect(events).toContainEqual(expect.objectContaining({ type: "failover", reason: "overloaded" }));
    expect(events.filter(event => event.type === "error")).toEqual([]);
    expect(events).toContainEqual({ type: "assistant_message_complete", text: "RECOVERED" });
    expect(events.at(-1)).toEqual({ type: "turn_complete" });
  });

  it("stays on the fallback across later tool iterations of the same loop", async () => {
    let primaryCalls = 0;
    const primary = mockProvider("anthropic", async function* () {
      primaryCalls++;
      throw httpError(503, "Service unavailable");
    }).provider;
    let fallbackCalls = 0;
    const fallback = mockProvider("openai", async function* () {
      fallbackCalls++;
      if (fallbackCalls === 1) {
        yield { type: "tool_call_start", toolCallId: "call_1", toolName: "read_file" };
        yield { type: "tool_call_delta", toolCallId: "call_1", argsJson: '{"path":"a.txt"}' };
        yield { type: "tool_call_end", toolCallId: "call_1" };
        yield { type: "message_end", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "DONE" };
      yield { type: "message_end", stopReason: "end_turn" };
    }).provider;
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    const tools = new ToolRegistry();
    tools.register({
      schema: { name: "read_file", description: "read a file", inputSchema: { type: "object" } },
      async execute() { return { output: "file contents", isError: false }; },
    });
    const conversation = new ConversationState();
    conversation.addUserMessage("Read a.txt");
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider,
      conversation,
      toolRegistry: tools,
      model: "claude-sonnet-5-5",
      maxTokens: 100,
      permissionMode: "auto-accept",
      headless: true,
      iterationsBudget: { remaining: 3, total: 3 },
    })) events.push(event);

    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(2);
    expect(events.filter(event => event.type === "failover")).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ type: "tool_result", toolName: "read_file", isError: false }));
    expect(events).toContainEqual({ type: "assistant_message_complete", text: "DONE" });
  });

  it.each(["text", "stream-json", "json"] as const)("reports failover to stderr in text/json mode and as an event in stream-json mode (%s)", async (format) => {
    vi.spyOn(process.stdout, "write").mockImplementation(((...args: unknown[]) => {
      const callback = args.find((arg): arg is (error?: Error | null) => void => typeof arg === "function");
      callback?.();
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const primary = mockProvider("anthropic", async function* () {
      throw httpError(429, "Rate limited");
    }).provider;
    const fallback = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "RECOVERED" };
      yield { type: "message_end", stopReason: "end_turn" };
    }).provider;
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    const exitCode = await runPipeMode("Hello", {
      ...baseConfig,
      errorRetries: 0,
    }, provider, {
      stdinContent: "",
      ...(format === "text" ? {} : { outputFormat: format }),
    });
    expect(exitCode).toBe(0);
    const stdout = vi.mocked(process.stdout.write).mock.calls.map(([chunk]) => String(chunk)).join("");
    const stderr = vi.mocked(process.stderr.write).mock.calls.map(([chunk]) => String(chunk)).join("");
    if (format === "json") {
      const lines = stdout.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ type: "result", status: "success", text: "RECOVERED" });
      expect(stderr.match(/Failover activated/g)).toHaveLength(1);
      expect(stdout).not.toContain("Failover activated");
    } else if (format === "stream-json") {
      const events = stdout.trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
      expect(events).toContainEqual(expect.objectContaining({
        type: "failover",
        reason: "rate_limit",
        from: { provider: "anthropic", model: "claude-sonnet-5-5" },
        to: { provider: "openai", model: "gpt-5.4-mini" },
      }));
      expect(events.at(-1)).toMatchObject({ type: "result", status: "success", text: "RECOVERED" });
    } else {
      expect(stdout).toBe("RECOVERED\n");
      expect(stderr).toContain("Failover activated");
    }
  });
});

describe("streamed error retries", () => {
  const params: StreamParams = {
    model: "claude-sonnet-5-5",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };
  const outage = () => Object.assign(new Error("upstream capacity"), {
    status: 503,
    headers: { "retry-after-ms": "5" },
  });

  it("gives a pre-content error event the same retry budget, delay and recovery as a thrown error", async () => {
    let streamedCalls = 0;
    const streamed = mockProvider("anthropic", async function* () {
      streamedCalls++;
      if (streamedCalls <= 2) {
        yield { type: "message_start" };
        yield { type: "error", error: outage() };
        return;
      }
      yield { type: "text_delta", text: "recovered" };
    });
    const streamedEvents = await collect(new RetryProvider(streamed.provider, 2).stream(params));

    let thrownCalls = 0;
    const thrown = mockProvider("anthropic", async function* () {
      if (++thrownCalls <= 2) throw outage();
      yield { type: "text_delta", text: "recovered" };
    });
    const thrownEvents = await collect(new RetryProvider(thrown.provider, 2).stream(params));

    expect(streamedCalls).toBe(3);
    expect(thrownCalls).toBe(3);
    expect(streamedEvents.filter(event => event.type === "retry"))
      .toEqual(thrownEvents.filter(event => event.type === "retry"));
    expect(streamedEvents.filter(event => event.type === "retry")).toEqual([
      expect.objectContaining({ attempt: 1, maxRetries: 2, delayMs: 5, reason: "upstream capacity" }),
      expect.objectContaining({ attempt: 2, maxRetries: 2, delayMs: 5, reason: "upstream capacity" }),
    ]);
    expect(streamedEvents.some(event => event.type === "error")).toBe(false);
    expect(streamedEvents).toContainEqual({ type: "text_delta", text: "recovered" });
  });

  it("cancels a streamed-error backoff without starting another request", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let calls = 0;
      const inner = mockProvider("anthropic", async function* () {
        calls++;
        yield { type: "error", error: Object.assign(new Error("Rate limited"), {
          status: 429, headers: { "retry-after": "60" },
        }) };
      });
      const stream = new RetryProvider(inner.provider, 2)
        .stream({ ...params, signal: controller.signal })[Symbol.asyncIterator]();
      expect((await stream.next()).value).toMatchObject({ type: "retry", delayMs: 60_000 });
      const pending = stream.next();
      controller.abort();
      await expect(pending).rejects.toThrow();
      expect(calls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { type: "text_delta", text: "partial" },
    { type: "thinking_delta", text: "partial thought" },
    { type: "thinking_block", block: { type: "thinking", thinking: "", signature: "signed" } },
    { type: "tool_call_start", toolCallId: "call", toolName: "read_file" },
    { type: "tool_call_delta", toolCallId: "call", argsJson: "{" },
    { type: "tool_call_end", toolCallId: "call" },
    { type: "message_end", stopReason: "end_turn" },
  ] as StreamEvent[])("never replays after committed $type output", async (partial) => {
    let calls = 0;
    const inner = mockProvider("anthropic", async function* () {
      calls++;
      yield partial;
      yield { type: "error", error: outage() };
    });
    const events = await collect(new RetryProvider(inner.provider, 2).stream(params));
    expect(calls).toBe(1);
    expect(events.filter(event => event.type === "retry")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "error" });
  });
});

describe("failover request preparation", () => {
  const signedBlock: ContentBlock = { type: "thinking", thinking: "signed", signature: "sig" };
  const primary = mockProvider("anthropic", async function* () {}, {
    getThinkingPrefix: (request) => `anthropic:${request.model}`,
  }).provider;
  const fallback = mockProvider("openai", async function* () {}, {
    getThinkingPrefix: (request) => `openai:${request.model}`,
  }).provider;

  it("rebuilds a cross-adapter fallback request without replaying the signed round", () => {
    const execute = vi.fn();
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
      {
        role: "assistant",
        thinkingPrefix: "anthropic:claude-sonnet-5-5",
        content: [structuredClone(signedBlock), {
          type: "tool_use", toolCallId: "call_1", toolName: "read_file", toolInput: { path: "a.txt" },
        }],
      },
      { role: "user", content: [{ type: "tool_result", toolCallId: "call_1", toolResult: "file contents" }] },
    ];
    const prepared = prepareFailoverRequest(fallback, {
      model: "claude-sonnet-5-5", messages, systemPrompt: "instructions",
    }, "gpt-5.4-mini");

    expect(prepared.prefix).toBe("openai:gpt-5.4-mini");
    expect(prepared.params.model).toBe("gpt-5.4-mini");
    expect(prepared.params.messages.flatMap(message => message.content).some(block => block.type === "thinking")).toBe(false);
    expect(prepared.params.messages.flatMap(message => message.content).some(block => block.type === "tool_use")).toBe(false);
    expect(prepared.params.messages.flatMap(message => message.content).some(block => block.text?.includes("file contents"))).toBe(true);
    expect(prepared.params.messages.some(message => message.content.some(block => block.text?.includes("do not repeat completed actions")))).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps thinking emitted by the fallback under its own route and drops it when switching back", () => {
    const marked: ContentBlock = {
      ...structuredClone(signedBlock),
      providerMetadata: { failoverThinkingRoute: "openai/gpt-5.4-mini" },
    };
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "continue" }] },
      { role: "assistant", thinkingPrefix: "openai:gpt-5.4-mini", content: [
        marked, { type: "tool_use", toolCallId: "call_2", toolName: "read_file", toolInput: {} },
      ] },
    ];
    const onFallback = prepareFailoverRequest(fallback, {
      model: "gpt-5.4-mini", messages,
    }, "gpt-5.4-mini");
    expect(onFallback.prefix).toBe("openai:gpt-5.4-mini");
    expect(onFallback.params.messages[1]!.content.some(block => block.type === "thinking")).toBe(true);
    expect(onFallback.params.messages[1]!.thinkingPrefix).toBe("openai:gpt-5.4-mini");
    expect(onFallback.params.messages.some(message => message.content.some(block => block.text?.includes("Request prefix changed")))).toBe(false);

    const backToPrimary = prepareFailoverRequest(primary, {
      model: "claude-sonnet-5-5", messages: structuredClone(onFallback.params.messages),
    }, "claude-sonnet-5-5");
    expect(backToPrimary.params.messages.flatMap(message => message.content).some(block => block.type === "thinking")).toBe(false);
  });

  it("keeps fallback thinking through the real loop instead of rewriting its own tool round", async () => {
    let fallbackCalls = 0;
    const requests: StreamParams[] = [];
    const primaryProvider = mockProvider("anthropic", async function* () {
      throw httpError(429, "Rate limited");
    }).provider;
    const fallbackProvider = mockProvider("openai", async function* () {
      fallbackCalls++;
      if (fallbackCalls === 1) {
        yield { type: "thinking_block", block: structuredClone(signedBlock) };
        yield { type: "tool_call_start", toolCallId: "call_3", toolName: "read_file" };
        yield { type: "tool_call_delta", toolCallId: "call_3", argsJson: "{}" };
        yield { type: "tool_call_end", toolCallId: "call_3" };
        yield { type: "message_end", stopReason: "tool_use" };
        return;
      }
      yield { type: "text_delta", text: "DONE" };
      yield { type: "message_end", stopReason: "end_turn" };
    }, { getThinkingPrefix: (request) => `openai:${request.model}` }).provider;
    const tools = new ToolRegistry();
    const execute = vi.fn(async () => ({ output: "contents", isError: false }));
    tools.register({ schema: { name: "read_file", description: "read a file", inputSchema: { type: "object" } }, execute });
    const provider = new FailoverProvider({ primary: primaryProvider, fallback: fallbackProvider, fallbackModel: "gpt-5.4-mini" });
    const original = provider.getThinkingPrefix!;
    (provider as { getThinkingPrefix?: LLMProvider["getThinkingPrefix"] }).getThinkingPrefix = (request) => {
      requests.push(structuredClone({ ...request, signal: undefined }));
      return original(request);
    };
    const conversation = new ConversationState();
    conversation.addUserMessage("Read a.txt");
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider, conversation, toolRegistry: tools,
      model: "claude-sonnet-5-5", iterationsBudget: { remaining: 2, total: 2 },
    })) events.push(event);

    expect(fallbackCalls).toBe(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(3);
    expect(requests[2]!.messages.flatMap(message => message.content).some(block => block.type === "thinking")).toBe(true);
    expect(requests[2]!.messages.some(message => message.content.some(block => block.text?.includes("Request prefix changed")))).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete" });
  });

  it("strips stale primary thinking before the real loop dispatches to the fallback", async () => {
    const fallbackRequests: StreamParams[] = [];
    const primary = mockProvider("anthropic", async function* () {
      throw httpError(429, "Rate limited");
    }).provider;
    const fallback = mockProvider("openai", async function* (request) {
      fallbackRequests.push(structuredClone({ ...request, signal: undefined }));
      yield { type: "text_delta", text: "RECOVERED" };
      yield { type: "message_end", stopReason: "end_turn" };
    }).provider;
    const conversation = new ConversationState();
    conversation.addUserMessage("Read a.txt");
    conversation.prepareThinkingPrefix("anthropic:claude-sonnet-5-5");
    conversation.addAssistantMessage([structuredClone(signedBlock), {
      type: "tool_use", toolCallId: "call_4", toolName: "read_file", toolInput: { path: "a.txt" },
    }]);
    conversation.addToolResults([{ type: "tool_result", toolCallId: "call_4", toolResult: "file contents" }]);
    conversation.addUserMessage("continue");
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(),
      model: "claude-sonnet-5-5", iterationsBudget: { remaining: 1, total: 1 },
    })) events.push(event);

    expect(fallbackRequests).toHaveLength(1);
    const blocks = fallbackRequests[0]!.messages.flatMap(message => message.content);
    expect(blocks.some(block => block.type === "thinking")).toBe(false);
    expect(blocks.some(block => block.type === "tool_use")).toBe(false);
    expect(blocks.some(block => block.text?.includes("file contents"))).toBe(true);
    expect(events).toContainEqual({ type: "assistant_message_complete", text: "RECOVERED" });
  });
});

describe("adapter error boundaries through retry and failover", () => {
  const params: StreamParams = {
    model: "gpt-5.4-mini",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };

  function sse(chunks: unknown[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`));
        }
        controller.close();
      },
    });
  }

  async function runThroughWrappers(inner: LLMProvider, model = "gpt-5.4-mini") {
    const fallback = mockProvider("anthropic", async function* () {
      yield { type: "text_delta", text: "RECOVERED" };
      yield { type: "message_end", stopReason: "end_turn" };
    });
    const provider = new FailoverProvider({
      primary: new RetryProvider(inner, 2), fallback: fallback.provider, fallbackModel: "claude-haiku-5-5",
    });
    const events = await collect(provider.stream({ ...params, model }));
    return { events, fallbackCalls: fallback.fn.mock.calls.length };
  }

  it("OpenAI Responses keeps structured codes when the message has no status text", async () => {
    let calls = 0;
    const provider = new OpenAIProvider("sk-test");
    Object.assign(provider, { client: { responses: { create: async () => {
      calls++;
      const failure = {
        type: "response.failed",
        response: { error: { message: "upstream capacity", code: "rate_limit_exceeded", status: 429 } },
      };
      const success = [
        { type: "response.output_text.delta", delta: "RECOVERED" },
        { type: "response.completed", response: { status: "completed" } },
      ];
      return (async function* () {
        for (const event of (calls < 3 ? [failure] : success)) yield event;
      })();
    } } } });

    const { events, fallbackCalls } = await runThroughWrappers(provider);
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
    expect(fallbackCalls).toBe(0);
  });

  it("Gemini Interactions keeps structured codes when the message has no status text", async () => {
    let calls = 0;
    const gemini: LLMProvider = { name: "gemini", async *stream() {
      calls++;
      yield* parseInteractionStream(sse(calls < 3
        ? [{ event_type: "error", error: { message: "capacity", code: "overloaded_error", status: 529 } }]
        : [{ event_type: "step.start", index: 0, step: { type: "model_output", content: [{ type: "text", text: "RECOVERED" }] } },
          { event_type: "interaction.completed", interaction: { status: "completed" } }]), {
        mintCallId: () => "call_gemini", errorPrefix: "Gemini API error",
      });
    } };

    const { events, fallbackCalls } = await runThroughWrappers(gemini);
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
    expect(fallbackCalls).toBe(0);
  });

  it("Vertex SSE keeps structured codes when the message has no status text", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(sse(++calls < 3
      ? [{ error: { message: "capacity", code: "service_unavailable", status: 503 } }]
      : [{ choices: [{ index: 0, delta: { content: "RECOVERED" } }] }, "[DONE]"]), {
      status: 200, headers: { "content-type": "text/event-stream" },
    }));
    const provider = new VertexAIProvider("/tmp/agav-missing-vertex-credentials.json", "us-central1");
    Object.assign(provider, { auth: { getProjectId: async () => "project", getAccessToken: async () => "token" } });

    const { events, fallbackCalls } = await runThroughWrappers(provider, "gemini-2.5-flash");
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
    expect(fallbackCalls).toBe(0);
  });

  it("never retries or fails over a permanent structured code from an adapter", async () => {
    let calls = 0;
    const gemini: LLMProvider = { name: "gemini", async *stream() {
      calls++;
      yield* parseInteractionStream(sse([{
        event_type: "error",
        error: { message: "upstream declined", code: "invalid_api_key", status: 401 },
      }]), { mintCallId: () => "call", errorPrefix: "Gemini API error" });
    } };
    const fallback = mockProvider("anthropic", async function* () {
      yield { type: "text_delta", text: "must not run" };
    });
    const provider = new FailoverProvider({
      primary: new RetryProvider(gemini, 2), fallback: fallback.provider, fallbackModel: "claude-haiku-5-5",
    });
    const events = await collect(provider.stream(params));
    expect(events).toEqual([expect.objectContaining({
      type: "error", error: expect.objectContaining({ code: "invalid_api_key", status: 401 }),
    })]);
    expect(events.some(event => event.type === "retry")).toBe(false);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(calls).toBe(1);
    expect(fallback.fn).not.toHaveBeenCalled();
  });

  it("OpenAI Responses server_error recovers after two primary retries without a synthetic status", async () => {
    let calls = 0;
    const provider = new OpenAIProvider("sk-test");
    Object.assign(provider, { client: { responses: { create: async () => {
      calls++;
      const failure = {
        type: "response.failed",
        response: { status: "failed", error: { code: "server_error", message: "capacity" } },
      };
      const success = [
        { type: "response.output_text.delta", delta: "RECOVERED" },
        { type: "response.completed", response: { status: "completed" } },
      ];
      return (async function* () {
        for (const event of (calls < 3 ? [failure] : success)) yield event;
      })();
    } } } });

    const { events, fallbackCalls } = await runThroughWrappers(provider);
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
    expect(fallbackCalls).toBe(0);
  });

  it("OpenAI Responses server_error fails over after retry exhaustion", async () => {
    let calls = 0;
    const provider = new OpenAIProvider("sk-test");
    Object.assign(provider, { client: { responses: { create: async () => {
      calls++;
      return (async function* () {
        yield {
          type: "response.failed",
          response: { status: "failed", error: { code: "server_error", message: "capacity" } },
        };
      })();
    } } } });

    const { events, fallbackCalls } = await runThroughWrappers(provider);
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.filter(event => event.type === "failover")).toHaveLength(1);
    expect(fallbackCalls).toBe(1);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
  });

  it("OpenAI Responses permanent error in response.failed does not retry or fail over", async () => {
    let calls = 0;
    const provider = new OpenAIProvider("sk-test");
    Object.assign(provider, { client: { responses: { create: async () => {
      calls++;
      return (async function* () {
        yield {
          type: "response.failed",
          response: { status: "failed", error: { code: "invalid_api_key", message: "bad key" } },
        };
      })();
    } } } });

    const { events, fallbackCalls } = await runThroughWrappers(provider);
    expect(calls).toBe(1);
    expect(events.filter(event => event.type === "error")).toEqual([expect.objectContaining({
      type: "error", error: expect.objectContaining({ code: "invalid_api_key" }),
    })]);
    expect(events.some(event => event.type === "retry")).toBe(false);
    expect(fallbackCalls).toBe(0);
  });

  it.each(["thrown", "streamed"] as const)("gives a statusless %s overload three primary calls before failover", async (mode) => {
    let calls = 0;
    const inner = mockProvider("anthropic", async function* () {
      calls++;
      const error = Object.assign(new Error("Overloaded"), { type: "overloaded_error" });
      if (mode === "thrown") throw error;
      yield { type: "error", error };
    });

    const { events, fallbackCalls } = await runThroughWrappers(inner.provider, "claude-sonnet-5-5");
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.filter(event => event.type === "failover")).toHaveLength(1);
    expect(fallbackCalls).toBe(1);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
  });

  it("never replays a statusless overload after content", async () => {
    let calls = 0;
    const inner = mockProvider("anthropic", async function* () {
      calls++;
      yield { type: "text_delta", text: "partial" };
      throw Object.assign(new Error("Overloaded"), { type: "overloaded_error" });
    });
    const fallback = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "must not run" };
    });
    const provider = new FailoverProvider({
      primary: new RetryProvider(inner.provider, 2), fallback: fallback.provider, fallbackModel: "gpt-5.4-mini",
    });
    await expect(collect(provider.stream({ ...params, model: "claude-sonnet-5-5" }))).rejects.toThrow("Overloaded");
    expect(calls).toBe(1);
    expect(fallback.fn).not.toHaveBeenCalled();
  });

  it.each([
    { code: 503, status: "UNAVAILABLE", message: "capacity" },
    { code: 429, status: "RESOURCE_EXHAUSTED", message: "capacity" },
  ])("Vertex SSE normalizes numeric code and symbolic status %j", async (error) => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(sse(++calls < 3
      ? [{ error }]
      : [{ choices: [{ index: 0, delta: { content: "RECOVERED" } }] }, "[DONE]"]), {
      status: 200, headers: { "content-type": "text/event-stream" },
    }));
    const provider = new VertexAIProvider("/tmp/agav-missing-vertex-credentials.json", "us-central1");
    Object.assign(provider, { auth: { getProjectId: async () => "project", getAccessToken: async () => "token" } });

    const { events, fallbackCalls } = await runThroughWrappers(provider, "gemini-2.5-flash");
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
    expect(fallbackCalls).toBe(0);
  });

  it("Vertex SSE actual payloads fail over after retry exhaustion", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      return new Response(sse([{
        error: { code: 503, status: "UNAVAILABLE", message: "capacity" },
      }]), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const provider = new VertexAIProvider("/tmp/agav-missing-vertex-credentials.json", "us-central1");
    Object.assign(provider, { auth: { getProjectId: async () => "project", getAccessToken: async () => "token" } });

    const { events, fallbackCalls } = await runThroughWrappers(provider, "gemini-2.5-flash");
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.filter(event => event.type === "failover")).toHaveLength(1);
    expect(fallbackCalls).toBe(1);
  });

  it("Interaction SSE normalizes numeric code and symbolic status", async () => {
    let calls = 0;
    const gemini: LLMProvider = { name: "gemini", async *stream() {
      calls++;
      yield* parseInteractionStream(sse(calls < 3
        ? [{ event_type: "error", error: { code: 503, status: "UNAVAILABLE", message: "capacity" } }]
        : [{ event_type: "step.start", index: 0, step: { type: "model_output", content: [{ type: "text", text: "RECOVERED" }] } },
          { event_type: "interaction.completed", interaction: { status: "completed" } }]), {
        mintCallId: () => "call_gemini", errorPrefix: "Gemini API error",
      });
    } };

    const { events, fallbackCalls } = await runThroughWrappers(gemini);
    expect(calls).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "RECOVERED" });
    expect(fallbackCalls).toBe(0);
  });

  it.each([
    { code: 401, status: "UNAUTHENTICATED", message: "invalid credentials" },
    { code: 400, status: "INVALID_ARGUMENT", message: "invalid request" },
  ])("never retries or fails over a Vertex 4xx control %j", async (error) => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      return new Response(sse([{ error }]), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const provider = new VertexAIProvider("/tmp/agav-missing-vertex-credentials.json", "us-central1");
    Object.assign(provider, { auth: { getProjectId: async () => "project", getAccessToken: async () => "token" } });

    const { events, fallbackCalls } = await runThroughWrappers(provider, "gemini-2.5-flash");
    expect(calls).toBe(1);
    expect(events.filter(event => event.type === "retry")).toEqual([]);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(fallbackCalls).toBe(0);
  });
});

describe("two-turn failover prefix reconciliation", () => {
  const signedBlock: ContentBlock = { type: "thinking", thinking: "signed", signature: "sig" };
  const toolA: ToolSchema = { name: "tool_a", description: "first tool", inputSchema: { type: "object" } };
  const toolB: ToolSchema = { name: "tool_b", description: "second tool", inputSchema: { type: "object" } };

  function prefixByPromptAndTools(request: StreamParams): string {
    return `openai:${request.model}:${request.systemPrompt ?? ""}:${(request.tools ?? []).map(t => t.name).join(",")}`;
  }

  function failoverFixture() {
    const requests: StreamParams[] = [];
    const primary = mockProvider("anthropic", async function* () {
      throw httpError(429, "Rate limited");
    }).provider;
    const fallback = mockProvider("openai", async function* (request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      yield { type: "thinking_block", block: structuredClone(signedBlock) };
      yield { type: "text_delta", text: "RECOVERED" };
      yield { type: "message_end", stopReason: "end_turn" };
    }, { getThinkingPrefix: prefixByPromptAndTools }).provider;
    return {
      provider: new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" }),
      requests,
    };
  }

  async function runTurn(options: {
    provider: FailoverProvider;
    conversation: ConversationState;
    systemPrompt?: string;
    tools?: ToolSchema[];
  }) {
    const registry = new ToolRegistry();
    for (const schema of options.tools ?? []) {
      registry.register({ schema, execute: async () => ({ output: "ok", isError: false }) });
    }
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider: options.provider,
      conversation: options.conversation,
      toolRegistry: registry,
      model: "claude-sonnet-5-5",
      systemPrompt: options.systemPrompt,
      maxTokens: 100,
      iterationsBudget: { remaining: 1, total: 1 },
    })) events.push(event);
    return events;
  }

  it("drops incompatible thinking when the system prompt changes on the next fallback turn", async () => {
    const { provider, requests } = failoverFixture();
    const conversation = new ConversationState(true);
    conversation.addUserMessage("turn one");
    await runTurn({ provider, conversation, systemPrompt: "original", tools: [toolA] });
    expect(requests[0]!.systemPrompt).toBe("original");

    conversation.addUserMessage("turn two");
    await runTurn({ provider, conversation, systemPrompt: "revised", tools: [toolA] });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.systemPrompt).toBe("revised");
    expect(requests[1]!.messages.flatMap(message => message.content).some(block => block.type === "thinking")).toBe(false);
    expect(requests[1]!.messages.flatMap(message => message.content).some(block => block.text === "RECOVERED")).toBe(true);
  });

  it("drops incompatible thinking when the tools change on the next fallback turn", async () => {
    const { provider, requests } = failoverFixture();
    const conversation = new ConversationState(true);
    conversation.addUserMessage("turn one");
    await runTurn({ provider, conversation, systemPrompt: "original", tools: [toolA] });

    conversation.addUserMessage("turn two");
    await runTurn({ provider, conversation, systemPrompt: "original", tools: [toolB] });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.flatMap(message => message.content).some(block => block.type === "thinking")).toBe(false);
  });

  it("keeps signed thinking when the prefix inputs are unchanged", async () => {
    const { provider, requests } = failoverFixture();
    const conversation = new ConversationState(true);
    conversation.addUserMessage("turn one");
    await runTurn({ provider, conversation, systemPrompt: "original", tools: [toolA] });

    conversation.addUserMessage("turn two");
    await runTurn({ provider, conversation, systemPrompt: "original", tools: [toolA] });

    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.flatMap(message => message.content).some(block => block.type === "thinking")).toBe(true);
  });
});

describe("failover projection immutability", () => {
  const signedBlock: ContentBlock = { type: "thinking", thinking: "signed", signature: "sig" };
  const fallback = mockProvider("openai", async function* () {}, {
    getThinkingPrefix: () => "openai:gpt-5.4-mini",
  }).provider;

  it("keeps completed tool rounds and conversation accounting intact while projecting only the active round", async () => {
    const execute = vi.fn(async () => ({ output: "b contents", isError: false }));
    const primary = mockProvider("anthropic", async function* () {
      throw httpError(429, "Rate limited");
    }).provider;
    const backup = mockProvider("openai", async function* () {
      yield { type: "text_delta", text: "DONE" };
      yield { type: "message_end", stopReason: "end_turn" };
    }).provider;
    const tools = new ToolRegistry();
    tools.register({
      schema: { name: "read_file", description: "read a file", inputSchema: { type: "object" } },
      execute,
    });
    const conversation = new ConversationState(true);
    conversation.addUserMessage("Read a.txt");
    conversation.prepareThinkingPrefix("anthropic:claude-sonnet-5-5");
    conversation.addAssistantMessage([structuredClone(signedBlock), {
      type: "tool_use", toolCallId: "call_1", toolName: "read_file", toolInput: { path: "a.txt" },
    }]);
    conversation.addToolResults([{ type: "tool_result", toolCallId: "call_1", toolResult: "file contents" }]);
    conversation.addAssistantMessage([{ type: "text", text: "completed first round" }]);
    conversation.addUserMessage("Read b.txt");
    conversation.addAssistantMessage([structuredClone(signedBlock), {
      type: "tool_use", toolCallId: "call_2", toolName: "read_file", toolInput: { path: "b.txt" },
    }]);
    conversation.addToolResults([{ type: "tool_result", toolCallId: "call_2", toolResult: "b contents" }]);
    conversation.addUserMessage("continue");

    const beforeMessages = structuredClone(conversation.getMessages());
    const beforeTranscript = structuredClone(conversation.getTranscript());
    const beforeTokens = conversation.tokenCount;

    const prepared = prepareFailoverRequest(fallback, {
      model: "claude-sonnet-5-5", messages: conversation.getMessages(), systemPrompt: "original",
    }, "gpt-5.4-mini");

    expect(conversation.getMessages()).toEqual(beforeMessages);
    expect(conversation.getTranscript()).toEqual(beforeTranscript);
    expect(conversation.tokenCount).toBe(beforeTokens);
    expect(prepared.params.messages.flatMap(message => message.content).some(block => block.type === "thinking")).toBe(false);
    expect(prepared.params.messages.some(message => message.content.some(block => block.type === "tool_use" && block.toolCallId === "call_1"))).toBe(true);
    expect(prepared.params.messages.some(message => message.content.some(block => block.type === "tool_result" && block.toolCallId === "call_1"))).toBe(true);
    expect(prepared.params.messages.some(message => message.content.some(block => block.type === "tool_use" && block.toolCallId === "call_2"))).toBe(false);
    expect(prepared.params.messages.some(message => message.content.some(block => block.type === "tool_result" && block.toolCallId === "call_2"))).toBe(false);
    expect(prepared.params.messages.some(message => message.content.some(block => block.text?.includes("b contents")))).toBe(true);

    const provider = new FailoverProvider({ primary, fallback: backup, fallbackModel: "gpt-5.4-mini" });
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider, conversation, toolRegistry: tools,
      model: "claude-sonnet-5-5", iterationsBudget: { remaining: 1, total: 1 },
    })) events.push(event);

    expect(execute).not.toHaveBeenCalled();
    expect(conversation.getTranscript().slice(0, beforeTranscript.length)).toEqual(beforeTranscript);
    expect(conversation.getMessages().some(message => message.content.some(block => block.type === "tool_use" && block.toolCallId === "call_1"))).toBe(true);
    const fresh = new ConversationState();
    fresh.setMessages(conversation.getMessages());
    expect(conversation.tokenCount).toBe(fresh.tokenCount);
    expect(events).toContainEqual({ type: "assistant_message_complete", text: "DONE" });
  });
});
