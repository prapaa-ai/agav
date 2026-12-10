import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../providers/types.js";
import type { AgavConfig } from "../config/config.js";

const createChatCompletion = vi.fn();
let capturedClientOptions: any = null;

vi.mock("openai", () => {
  return {
    default: class MockOpenAI {
      constructor(options: any) {
        capturedClientOptions = options;
      }
      chat = {
        completions: {
          create: createChatCompletion,
        },
      };
      responses = {
        create: vi.fn(),
      };
    },
  };
});

const { AtlasCloudProvider } = await import("../providers/atlascloud.js");
const { createProvider } = await import("../providers/registry.js");
const { RetryProvider } = await import("../providers/retry.js");
const { defaultModelForProvider, isProviderName } = await import("../config/provider-defaults.js");
const { rejectedKeyHint } = await import("../config/startup.js");

const originalFetch = globalThis.fetch;

const baseConfig: AgavConfig = {
  provider: "atlascloud",
  model: "deepseek-ai/deepseek-v4-flash",
  effort: "high",
  maxTokens: 1024,
  maxIterations: 10,
  errorRetries: 3,
  permissionMode: "ask",
};

function modelEntry(id: string, contextLength?: number) {
  return {
    id,
    input_modalities: [{
      type: "text",
      ...(contextLength ? { supported_inputs: { max_context_length: { value: contextLength, unit: "token" } } } : {}),
    }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedClientOptions = null;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("AtlasCloudProvider client configuration", () => {
  it("configures OpenAI client with Atlas Cloud baseURL and name", () => {
    const provider = new AtlasCloudProvider("test-atlascloud-key");
    expect(provider.name).toBe("atlascloud");
    expect(capturedClientOptions).toEqual({
      apiKey: "test-atlascloud-key",
      baseURL: "https://api.atlascloud.ai/v1",
      defaultHeaders: undefined,
    });
  });
});

describe("AtlasCloudProvider getContextWindow", () => {
  it("reads the nested max_context_length and caches results", async () => {
    const fetchMock = vi.fn(async (input: any, init: any) => {
      expect(String(input)).toBe("https://api.atlascloud.ai/v1/models");
      expect(init?.headers).toEqual({ Authorization: "Bearer test-key" });
      return {
        ok: true,
        json: async () => ({
          data: [
            modelEntry("deepseek-ai/deepseek-v4-flash", 1048576),
            modelEntry("qwen/qwen3.5-397b-a17b", 262144),
          ],
        }),
      } as any;
    });
    globalThis.fetch = fetchMock as any;

    const provider = new AtlasCloudProvider("test-key");
    expect(await provider.getContextWindow("deepseek-ai/deepseek-v4-flash")).toBe(1048576);
    expect(await provider.getContextWindow("qwen/qwen3.5-397b-a17b")).toBe(262144);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns undefined for unknown models or models without a context limit and caches the miss", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [modelEntry("no-context/model")] }),
    })) as any;
    globalThis.fetch = fetchMock;

    const provider = new AtlasCloudProvider("test-key");
    expect(await provider.getContextWindow("no-context/model")).toBeUndefined();
    expect(await provider.getContextWindow("unknown/model")).toBeUndefined();
    expect(await provider.getContextWindow("unknown/model")).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns undefined when fetch fails or throws", async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401 })) as any;
    expect(await new AtlasCloudProvider("test-key").getContextWindow("deepseek-ai/deepseek-v4-flash")).toBeUndefined();

    globalThis.fetch = vi.fn(async () => {
      throw new Error("Network error");
    }) as any;
    expect(await new AtlasCloudProvider("test-key").getContextWindow("deepseek-ai/deepseek-v4-flash")).toBeUndefined();
  });
});

describe("AtlasCloudProvider streaming chat completions", () => {
  it("sends max_tokens, no reasoning_effort, and emits text and usage", async () => {
    createChatCompletion.mockImplementation(async () => (async function* () {
      yield { choices: [{ delta: { content: "hi" } }] };
      yield { usage: { prompt_tokens: 12, completion_tokens: 3 }, choices: [{ delta: {}, finish_reason: "stop" }] };
    })());

    const provider = new AtlasCloudProvider("test-key");
    const events: StreamEvent[] = [];
    for await (const event of provider.stream({
      model: "deepseek-ai/deepseek-v4-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      systemPrompt: "sys",
      maxTokens: 8192,
      effort: "high",
    })) {
      events.push(event);
    }

    const callArgs = createChatCompletion.mock.calls[0]?.[0];
    expect(callArgs.model).toBe("deepseek-ai/deepseek-v4-flash");
    expect(callArgs.max_tokens).toBe(8192);
    expect(callArgs.max_completion_tokens).toBeUndefined();
    expect(callArgs.reasoning_effort).toBeUndefined();
    expect(events).toContainEqual({ type: "text_delta", text: "hi" });
    expect(events).toContainEqual(expect.objectContaining({ type: "usage", inputTokens: 12, outputTokens: 3 }));
  });
});

describe("Atlas Cloud provider wiring", () => {
  it("creates AtlasCloudProvider wrapped in RetryProvider for atlascloud", () => {
    const provider = createProvider({ ...baseConfig, atlascloudApiKey: "test-key" });
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("atlascloud");
    expect(provider.getContextWindow).toBeTypeOf("function");
  });

  it("throws when Atlas Cloud credentials are missing", () => {
    expect(() => createProvider({ ...baseConfig, atlascloudApiKey: undefined }))
      .toThrow(/Atlas Cloud API key not found.*ATLASCLOUD_API_KEY/);
  });

  it("is a known provider with a default model and key hint", () => {
    expect(isProviderName("atlascloud")).toBe(true);
    expect(defaultModelForProvider("atlascloud")).toBe("deepseek-ai/deepseek-v4-pro");
    expect(rejectedKeyHint({ provider: "atlascloud" })).toContain("ATLASCLOUD_API_KEY");
  });
});
