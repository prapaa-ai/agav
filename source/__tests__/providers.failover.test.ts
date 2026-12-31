import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { runPipeMode } from "../main.js";
import { resolveFallbackRoute, fallbackConfigurationError } from "../config/fallback.js";
import { createProvider } from "../providers/registry.js";
import { RetryProvider } from "../providers/retry.js";
import {
  classifyFailoverError,
  FailoverProvider,
  failoverNotice,
} from "../providers/failover.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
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

  it.each([false, true])("reports failover to stderr in text mode and as an event in stream-json mode (stream-json=%s)", async (streamJson) => {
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
      ...(streamJson ? { outputFormat: "stream-json" as const } : {}),
    });
    expect(exitCode).toBe(0);
    const stdout = vi.mocked(process.stdout.write).mock.calls.map(([chunk]) => String(chunk)).join("");
    const stderr = vi.mocked(process.stderr.write).mock.calls.map(([chunk]) => String(chunk)).join("");
    if (streamJson) {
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
