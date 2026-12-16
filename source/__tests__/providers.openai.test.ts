import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../providers/types.js";

const createChatCompletion = vi.fn();
const createResponse = vi.fn();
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
        create: createResponse,
      };
    },
  };
});

const { OpenAIProvider } = await import("../providers/openai.js");

function mockChatStream(chunks: any[]) {
  createChatCompletion.mockImplementation(async () => (async function* () {
    for (const chunk of chunks) yield chunk;
  })());
}

function mockResponsesStream(events: any[]) {
  createResponse.mockImplementation(async () => (async function* () {
    for (const event of events) yield event;
  })());
}

async function collectEvents(provider: InstanceType<typeof OpenAIProvider>, params: any = {}): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.stream({
    model: "gpt-4o",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    systemPrompt: "sys",
    ...params,
  })) {
    events.push(event);
  }
  return events;
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedClientOptions = null;
});

describe("OpenAIProvider configuration options", () => {
  it("defaults to openai name and standard options", () => {
    const provider = new OpenAIProvider("test-key");
    expect(provider.name).toBe("openai");
    expect(capturedClientOptions).toEqual({
      apiKey: "test-key",
      maxRetries: 0,
      baseURL: undefined,
      defaultHeaders: undefined,
    });
  });

  it("supports custom name, baseURL, and defaultHeaders", () => {
    const provider = new OpenAIProvider("test-key", "chat", {
      name: "custom-openai",
      baseURL: "https://custom.openai.endpoint/v1",
      defaultHeaders: { "X-Custom-Header": "custom-value" },
    });
    expect(provider.name).toBe("custom-openai");
    expect(capturedClientOptions).toEqual({
      apiKey: "test-key",
      maxRetries: 0,
      baseURL: "https://custom.openai.endpoint/v1",
      defaultHeaders: { "X-Custom-Header": "custom-value" },
    });
  });
});

describe("OpenAIProvider chat streaming", () => {
  it("uses max_completion_tokens for standard OpenAI provider", async () => {
    mockChatStream([
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
    ]);

    const provider = new OpenAIProvider("test-key", "chat");
    await collectEvents(provider, { model: "gpt-4o", maxTokens: 4096 });

    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    const callArgs = createChatCompletion.mock.calls[0]?.[0];
    expect(callArgs.max_completion_tokens).toBe(4096);
    expect(callArgs.max_tokens).toBeUndefined();
  });

  it("uses max_tokens by default for a custom OpenAI Chat Completions endpoint", async () => {
    mockChatStream([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    const provider = new OpenAIProvider("test-key", "chat", { baseURL: "https://gateway.example.invalid/v1" });

    await collectEvents(provider, { maxTokens: 1024 });

    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    expect(createChatCompletion.mock.calls[0]?.[0]).toMatchObject({ max_tokens: 1024 });
    expect(createChatCompletion.mock.calls[0]?.[0]).not.toHaveProperty("max_completion_tokens");
  });

  it.each([
    ["https://example.openai.azure.com/openai/v1/", "max_completion_tokens"],
    ["https://example.services.ai.azure.com/api/projects/test/openai/v1/", "max_completion_tokens"],
    ["https://example.cognitiveservices.azure.com/openai/deployments/test/", "max_completion_tokens"],
    ["https://example.cognitiveservices.azure.com/other/v1/", "max_tokens"],
    ["https://example.openai.azure.com.gateway.invalid/openai/v1/", "max_tokens"],
    ["https://example.services.ai.azure.com/anthropic/v1/", "max_tokens"],
  ])("uses the documented output limit default at %s", async (baseURL, field) => {
    mockChatStream([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    const provider = new OpenAIProvider("test-key", "chat", { baseURL });

    await collectEvents(provider, { maxTokens: 1024 });

    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    expect(createChatCompletion.mock.calls[0]?.[0]).toMatchObject({ [field]: 1024 });
    expect(createChatCompletion.mock.calls[0]?.[0]).not.toHaveProperty(
      field === "max_tokens" ? "max_completion_tokens" : "max_tokens",
    );
  });

  it("keeps field overrides and fallback for Azure OpenAI base URLs", async () => {
    const baseURL = "https://example.openai.azure.com/openai/v1/";
    mockChatStream([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    createChatCompletion.mockRejectedValueOnce(Object.assign(new Error("Unsupported parameter: 'max_completion_tokens'."), {
      status: 400, param: "max_completion_tokens", code: "unsupported_parameter",
    }));

    await collectEvents(new OpenAIProvider("test-key", "chat", { baseURL }), { maxTokens: 1024 });
    await collectEvents(new OpenAIProvider("test-key", "chat", {
      baseURL, chatOutputLimitField: "max_tokens",
    }), { maxTokens: 512 });

    expect(createChatCompletion.mock.calls.map(([request]) => [request.max_tokens, request.max_completion_tokens]))
      .toEqual([[undefined, 1024], [1024, undefined], [512, undefined]]);
  });

  it("uses the alternate field only for that gateway model after a field rejection", async () => {
    mockChatStream([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    createChatCompletion.mockRejectedValueOnce(Object.assign(new Error("Unsupported parameter: 'max_tokens'."), {
      status: 400, param: "max_tokens", code: "unsupported_parameter",
    }));
    const provider = new OpenAIProvider("test-key", "chat", { baseURL: "https://gateway.example.invalid/v1" });

    await collectEvents(provider, { model: "server/new", maxTokens: 2048 });
    await collectEvents(provider, { model: "server/new", maxTokens: 4096 });
    await collectEvents(provider, { model: "server/old", maxTokens: 512 });

    expect(createChatCompletion.mock.calls.map(([request]) => [request.max_tokens, request.max_completion_tokens]))
      .toEqual([[2048, undefined], [undefined, 2048], [undefined, 4096], [512, undefined]]);
  });

  it("honors OPENAI_BASE_URL and retries a named unsupported field even without a structured param", async () => {
    mockChatStream([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    createChatCompletion.mockRejectedValueOnce(Object.assign(new Error("Unknown argument: max_tokens"), { status: 400 }));
    vi.stubEnv("OPENAI_BASE_URL", "https://gateway.example.invalid/v1");
    try {
      await collectEvents(new OpenAIProvider("test-key", "chat"), { maxTokens: 80 });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(createChatCompletion.mock.calls.map(([request]) => [request.max_tokens, request.max_completion_tokens]))
      .toEqual([[80, undefined], [undefined, 80]]);
  });

  it("uses an explicit custom gateway field without probing the alternative", async () => {
    const unsupported = Object.assign(new Error("Unsupported parameter: 'max_completion_tokens'."), {
      status: 400, param: "max_completion_tokens", code: "unsupported_parameter",
    });
    createChatCompletion.mockRejectedValueOnce(unsupported);
    const provider = new OpenAIProvider("test-key", "chat", {
      baseURL: "https://gateway.example.invalid/v1",
      chatOutputLimitField: "max_completion_tokens",
    });

    await expect(collectEvents(provider, { maxTokens: 900 })).rejects.toBe(unsupported);
    expect(createChatCompletion).toHaveBeenCalledOnce();
    expect(createChatCompletion.mock.calls[0]?.[0]).toMatchObject({ max_completion_tokens: 900 });
    expect(createChatCompletion.mock.calls[0]?.[0]).not.toHaveProperty("max_tokens");
  });

  it.each([
    ["max_tokens must be positive", "max_tokens"],
    ["internal_max_tokens is not supported", undefined],
  ])("does not retry unrelated gateway failure %s", async (message, param) => {
    const failure = Object.assign(new Error(message), { status: 400, param });
    createChatCompletion.mockRejectedValueOnce(failure);
    const provider = new OpenAIProvider("test-key", "chat", { baseURL: "https://gateway.example.invalid/v1" });

    await expect(collectEvents(provider)).rejects.toBe(failure);
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
  });

  it("emits thinking_delta when reasoning is in delta", async () => {
    mockChatStream([
      { choices: [{ delta: { reasoning: "Thinking deeply..." } }] },
      { choices: [{ delta: { content: "Final answer" }, finish_reason: "stop" }] },
    ]);

    const provider = new OpenAIProvider("test-key", "chat");
    const events = await collectEvents(provider);

    expect(events).toContainEqual({ type: "thinking_delta", text: "Thinking deeply..." });
    expect(events).toContainEqual({ type: "text_delta", text: "Final answer" });
  });

  it("leaves non-deepseek providers unchanged when reasoning_content is present", async () => {
    mockChatStream([
      { choices: [{ delta: { reasoning_content: "Ignored for openai" } }] },
      { choices: [{ delta: { content: "Final answer" }, finish_reason: "stop" }] },
    ]);

    const provider = new OpenAIProvider("test-key", "chat");
    const events = await collectEvents(provider);

    expect(events.filter((e) => e.type === "thinking_delta")).toEqual([]);
    expect(events).toContainEqual({ type: "text_delta", text: "Final answer" });
  });

  it("does not emit thinking_delta when reasoning is empty or not a string", async () => {
    mockChatStream([
      { choices: [{ delta: { reasoning: "" } }] },
      { choices: [{ delta: { content: "Answer" }, finish_reason: "stop" }] },
    ]);

    const provider = new OpenAIProvider("test-key", "chat");
    const events = await collectEvents(provider);

    expect(events.filter((e) => e.type === "thinking_delta")).toHaveLength(0);
  });
});

describe("OpenAIProvider responses streaming", () => {
  it("emits thinking_delta on reasoning summary delta", async () => {
    mockResponsesStream([
      { type: "response.reasoning_summary_text.delta", delta: "Step 1 thinking" },
      { type: "response.output_text.delta", delta: "Result" },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);

    const provider = new OpenAIProvider("test-key", "responses");
    const events = await collectEvents(provider);

    expect(events).toContainEqual({ type: "thinking_delta", text: "Step 1 thinking" });
    expect(events).toContainEqual({ type: "text_delta", text: "Result" });
    expect(events).toContainEqual({ type: "usage", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 });
    expect(events).toContainEqual({ type: "message_end", stopReason: "completed" });
  });

  it("emits thinking_delta on raw reasoning text delta", async () => {
    mockResponsesStream([
      { type: "response.reasoning_text.delta", delta: "Full raw reasoning trace" },
      { type: "response.output_text.delta", delta: "Result" },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);

    const provider = new OpenAIProvider("test-key", "responses");
    const events = await collectEvents(provider);

    expect(events).toContainEqual({ type: "thinking_delta", text: "Full raw reasoning trace" });
    expect(events).toContainEqual({ type: "text_delta", text: "Result" });
  });
});

describe("OpenAIProvider effort mapping", () => {
  it("maps minimal effort to low for chat completions", async () => {
    mockChatStream([
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
    ]);

    const provider = new OpenAIProvider("test-key", "chat");
    await collectEvents(provider, { model: "o3-mini", effort: "minimal" });

    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    const callArgs = createChatCompletion.mock.calls[0]?.[0];
    expect(callArgs.reasoning_effort).toBe("low");
  });

  it("maps minimal effort to low for responses api", async () => {
    mockResponsesStream([
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);

    const provider = new OpenAIProvider("test-key", "responses");
    await collectEvents(provider, { model: "o3-mini", effort: "minimal" });

    expect(createResponse).toHaveBeenCalledTimes(1);
    const callArgs = createResponse.mock.calls[0]?.[0];
    expect(callArgs.reasoning).toEqual({ effort: "low", summary: "concise" });
  });

  it("requests native effort with reasoning summaries for GPT-6 models", async () => {
    mockResponsesStream([
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);

    await collectEvents(new OpenAIProvider("test-key", "responses"), { model: "gpt-6.2-astra", effort: "high", systemPrompt: "Original prompt" });

    const callArgs = createResponse.mock.calls[0]?.[0];
    expect(callArgs.reasoning).toEqual({ effort: "high", summary: "concise" });
    expect(callArgs.instructions).toBe("Original prompt");
  });

  it("steers with concise prompt when model lacks native effort", async () => {
    mockChatStream([
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
    ]);

    const provider = new OpenAIProvider("test-key", "chat");
    await collectEvents(provider, { model: "gpt-4o", effort: "minimal", systemPrompt: "Original prompt" });

    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    const callArgs = createChatCompletion.mock.calls[0]?.[0];
    expect(callArgs.reasoning_effort).toBeUndefined();
    expect(callArgs.messages[0].content).toContain("Be concise. Answer directly. Skip analysis unless asked.");
    expect(callArgs.messages[0].content).toContain("Original prompt");
  });
});


describe("Luna chat tools", () => {
  it.each([
    [undefined, "sys"],
    ["high", "Think carefully. Consider edge cases. Verify your reasoning.\n\nsys"],
    ["minimal", "Be concise. Answer directly. Skip analysis unless asked.\n\nsys"],
  ])("requires none and falls back to prompt guidance for effort %s", async (effort, prompt) => {
    mockChatStream([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    await collectEvents(new OpenAIProvider("key", "chat"), {
      model: "gpt-6-luna", effort,
      tools: [{ name: "lookup", description: "lookup", inputSchema: { type: "object" } }],
    });
    const request = createChatCompletion.mock.calls[0]?.[0];
    expect(request.reasoning_effort).toBe("none");
    expect(request.messages[0].content).toBe(prompt);
  });
  it("does not force none without tools", async () => {
    mockChatStream([]);
    await collectEvents(new OpenAIProvider("key", "chat"), { model: "gpt-6-luna" });
    expect(createChatCompletion.mock.calls[0]?.[0].reasoning_effort).toBeUndefined();
  });
});

it("never retries Luna tools without the required none setting", async () => {
  createChatCompletion.mockRejectedValueOnce(new Error("function tools with reasoning_effort are not supported"));
  await expect(collectEvents(new OpenAIProvider("key", "chat"), {
    model: "gpt-6-luna-2026-11-01",
    tools: [{ name: "lookup", description: "lookup", inputSchema: { type: "object" } }],
  })).rejects.toThrow("function tools");
  expect(createChatCompletion).toHaveBeenCalledTimes(1);
  expect(createChatCompletion.mock.calls[0]?.[0].reasoning_effort).toBe("none");
});
