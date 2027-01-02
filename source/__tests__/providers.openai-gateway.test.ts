import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationState } from "../agent/conversation.js";
import { DEFAULT_UNKNOWN_CONTEXT_WINDOW, runAgentLoop } from "../agent/loop.js";
import type { AgavConfig } from "../config/config.js";
import { parseContextWindow } from "../providers/openai-catalog.js";
import { createProvider } from "../providers/registry.js";
import { ToolRegistry } from "../tools/registry.js";

vi.mock("../utils/system-prompt.js", () => ({ buildSystemPrompt: async () => "system" }));
vi.mock("../skills/loader.js", () => ({ getCachedSkills: () => [], buildSkillCatalog: () => "" }));

const gateway = "https://gateway.example.invalid/v1";
const ttl = 5 * 60 * 1000 + 1;
const fetchMock = vi.fn();

const catalog = (...data: unknown[]) => ({ ok: true, json: async () => ({ data }) });

function gatewayProvider(config: Partial<AgavConfig> = {}) {
  return createProvider({
    provider: "openai", model: "corp-coder", openaiApiKey: "gateway-key", openaiBaseURL: gateway, ...config,
  } as AgavConfig);
}

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(catalog());
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("OPENAI_BASE_URL", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("parseContextWindow", () => {
  it.each<[string, unknown]>([
    ["context_length", { context_length: 4096 }],
    ["context_window", { context_window: 4096 }],
    ["max_context_length", { max_context_length: 4096 }],
    ["max_model_len", { max_model_len: 4096 }],
    ["top_provider", { top_provider: { context_length: 4096 } }],
    ["a nested value", { input_modalities: [{ supported_inputs: { max_context_length: { value: 4096 } } }] }],
    ["a numeric string", { context_length: "4096" }],
    ["the next field after null", { context_length: null, max_model_len: 4096 }],
    ["the next field after zero", { context_length: 0, top_provider: { context_length: 4096 } }],
    ["the next modality", { input_modalities: ["text", null, {}, { supported_inputs: { max_context_length: { value: 4096 } } }] }],
  ])("reads %s", (_name, entry) => {
    expect(parseContextWindow(entry)).toBe(4096);
  });

  it.each([
    [null], ["model"], [{}], [{ context_length: -1 }], [{ context_length: 0.5 }], [{ context_length: "128k" }],
    [{ context_length: "" }], [{ context_length: true }], [{ context_length: { value: null } }], [{ top_provider: null }],
    [{ input_modalities: "text" }], [{ input_modalities: [{ supported_inputs: null }] }],
  ])("ignores %j", (entry) => {
    expect(parseContextWindow(entry)).toBeUndefined();
  });
});

describe("OpenAI gateway context windows", () => {
  it("reads the catalog once with the inference credentials and refreshes it after the TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockResolvedValue(catalog({ id: "corp-coder", context_length: 1_048_576 }, { id: "small", max_model_len: 8192 }));
    const provider = gatewayProvider({ openaiBaseURL: `${gateway}?tenant=a`, openaiHeaders: { "x-tenant": "a" } });

    expect(await Promise.all([provider.getContextWindow!("corp-coder"), provider.getContextWindow!("small")]))
      .toEqual([1_048_576, 8192]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(`${gateway}/models?tenant=a`);
    expect(fetchMock.mock.calls[0]![1].headers).toEqual({ "x-tenant": "a", Authorization: "Bearer gateway-key" });

    vi.advanceTimersByTime(ttl);
    fetchMock.mockResolvedValue(catalog({ id: "corp-coder", context_length: 65_536 }));
    expect(await provider.getContextWindow!("corp-coder")).toBe(65_536);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses OPENAI_BASE_URL and a configured Authorization header", async () => {
    vi.stubEnv("OPENAI_BASE_URL", gateway);
    const provider = gatewayProvider({ openaiBaseURL: undefined, openaiHeaders: { authorization: "Bearer org" } });
    await provider.getContextWindow!("corp-coder");
    expect(fetchMock.mock.calls[0]![0]).toBe(`${gateway}/models`);
    expect(fetchMock.mock.calls[0]![1].headers).toEqual({ authorization: "Bearer org" });
  });

  it("prefers the configured window over the catalog, without a request", async () => {
    fetchMock.mockResolvedValue(catalog({ id: "corp-coder", context_length: 8192 }, { id: "typo", context_length: 8192 }));
    const provider = gatewayProvider({ openaiContextWindows: { "corp-coder": 64_000, typo: -1 } });
    expect(await provider.getContextWindow!("corp-coder")).toBe(64_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await provider.getContextWindow!("typo")).toBe(8192);
    expect(provider.isContextWindowConfirmedMissing!("corp-coder")).toBe(false);
  });

  it("confirms a miss only for a fetched catalog and a model name Agav does not know", async () => {
    fetchMock.mockResolvedValue(catalog({ id: "corp-coder" }, { id: "gpt-4o" }));
    const provider = gatewayProvider();
    expect(provider.isContextWindowConfirmedMissing!("corp-coder")).toBe(false);
    for (const model of ["corp-coder", "unlisted", "gpt-4o"]) {
      expect(await provider.getContextWindow!(model)).toBeUndefined();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(["corp-coder", "unlisted", "gpt-4o"].map((model) => provider.isContextWindowConfirmedMissing!(model)))
      .toEqual([true, true, false]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a network error", async () => { throw new Error("offline"); }],
    ["a timeout", async () => { throw new DOMException("timed out", "TimeoutError"); }],
    ["an HTTP error", async () => ({ ok: false, status: 404 })],
    ["a body that is not JSON", async () => ({ ok: true, json: async () => { throw new SyntaxError("<"); } })],
    ["a body without a list", async () => ({ ok: true, json: async () => ({ error: "denied" }) })],
  ])("does not confirm a miss after %s, and asks the gateway again", async (_name, answer) => {
    fetchMock.mockImplementationOnce(answer);
    const provider = gatewayProvider();
    expect(await provider.getContextWindow!("corp-coder")).toBeUndefined();
    expect(provider.isContextWindowConfirmedMissing!("corp-coder")).toBe(false);

    fetchMock.mockResolvedValue(catalog({ id: "corp-coder", context_length: 8192 }));
    expect(await provider.getContextWindow!("corp-coder")).toBe(8192);
  });

  it.each([undefined, "https://api.openai.com/v1", "https://api.openai.com/v1/"])("adds no lookup for the public API (%s)", (openaiBaseURL) => {
    const provider = gatewayProvider({ openaiBaseURL, openaiContextWindows: { "corp-coder": 1 } });
    expect(provider.getContextWindow).toBeUndefined();
    expect(provider.isContextWindowConfirmedMissing).toBeUndefined();
  });

  it("makes no request and no prompt for Azure, but honors a configured window", async () => {
    const provider = gatewayProvider({
      openaiBaseURL: "https://example.openai.azure.com/openai/v1/", openaiContextWindows: { deployment: 64_000 },
    });
    expect(await provider.getContextWindow!("deployment")).toBe(64_000);
    expect(await provider.getContextWindow!("other")).toBeUndefined();
    expect(provider.isContextWindowConfirmedMissing!("other")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["deepseek", "nvidia", "openrouter"] as const)("leaves %s on its own catalog", async (name) => {
    vi.stubEnv("OPENAI_BASE_URL", gateway);
    const provider = gatewayProvider({ provider: name, [`${name}ApiKey`]: "own-key", openaiContextWindows: { "corp-coder": 1 } });
    expect(await provider.getContextWindow!("corp-coder")).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).not.toContain("gateway.example.invalid");
  });
});

describe("agent loop on a gateway", () => {
  async function turn(config: Partial<AgavConfig>, answer?: number) {
    const provider = gatewayProvider(config);
    vi.spyOn(provider, "stream").mockImplementation(async function* () {
      yield { type: "message_end", stopReason: "end_turn" };
    });
    const conversation = new ConversationState();
    conversation.setModel("corp-coder");
    conversation.addUserMessage("hello");
    const prompt = vi.fn(async () => answer);
    for await (const _ of runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "corp-coder",
      iterationsBudget: { remaining: 2, total: 2 }, requestManualContextWindow: prompt,
    })) { /* drain */ }
    return { window: conversation.getContextWindow(), prompts: prompt.mock.calls.length };
  }

  it("uses the configured window, then the gateway's, then the user's answer", async () => {
    fetchMock.mockResolvedValue(catalog({ id: "corp-coder", context_length: 8192 }));
    expect(await turn({ openaiContextWindows: { "corp-coder": 64_000 } }, 1)).toEqual({ window: 64_000, prompts: 0 });
    expect(await turn({}, 1)).toEqual({ window: 8192, prompts: 0 });

    fetchMock.mockResolvedValue(catalog({ id: "corp-coder" }));
    expect(await turn({}, 32_768)).toEqual({ window: 32_768, prompts: 1 });
    expect(await turn({})).toEqual({ window: DEFAULT_UNKNOWN_CONTEXT_WINDOW, prompts: 1 });
  });

  it("does not prompt when the catalog request fails", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    expect(await turn({}, 32_768)).toEqual({ window: undefined, prompts: 0 });
  });
});
