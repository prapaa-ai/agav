import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../providers/types.js";

const chat = vi.fn();
const show = vi.fn();

vi.mock("ollama", () => ({
  Ollama: class {
    chat = chat;
    show = show;
  },
}));

const { OllamaProvider } = await import("../providers/ollama.js");

/** Replay pre-baked chat chunks as the async iterable the SDK returns. */
function replay(chunks: unknown[]): void {
  chat.mockImplementation(async () => (async function* () {
    for (const chunk of chunks) yield chunk;
  })());
}

const done = { done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 5 };

/** Mimic the ollama SDK's ResponseError (name + status_code). */
function responseError(status: number): Error {
  return Object.assign(new Error(`Error ${status}`), {
    name: "ResponseError",
    status_code: status,
  });
}

async function collect(
  model = "llama3.2:1b",
  provider = new OllamaProvider("http://localhost:11434"),
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.stream({
    model,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    systemPrompt: "sys",
  })) {
    events.push(event);
  }
  return events;
}

const startsOf = (events: StreamEvent[]) => events.filter((e) => e.type === "tool_call_start");

beforeEach(() => {
  vi.clearAllMocks();
  show.mockResolvedValue({ model_info: { "llama.context_length": 131_072 } });
});

describe("OllamaProvider stream completion", () => {
  it.each([false, true])("emits completion metadata in order (final chunk has message: %s)", async (hasFinalMessage) => {
    const message = {
      thinking: "Checking",
      content: "Hello",
      tool_calls: [{ id: "call_abc", function: { name: "read_file", arguments: { path: "a.txt" } } }],
    };
    const completion = { ...done, done_reason: "length" };
    replay(hasFinalMessage ? [{ ...completion, message }] : [{ message }, completion]);

    expect(await collect()).toEqual([
      { type: "message_start" },
      { type: "thinking_delta", text: "Checking" },
      { type: "text_delta", text: "Hello" },
      { type: "tool_call_start", toolCallId: "call_abc", toolName: "read_file" },
      { type: "tool_call_delta", toolCallId: "call_abc", argsJson: '{"path":"a.txt"}' },
      { type: "tool_call_end", toolCallId: "call_abc" },
      { type: "usage", inputTokens: 10, outputTokens: 5 },
      { type: "message_end", stopReason: "length" },
    ]);
  });
});

describe("OllamaProvider tool-call identity", () => {
  // Ollama's ToolCall type has no id, so servers that omit it used to fall back
  // to a name+Date.now() id. Two parallel calls to the same tool land in the
  // same millisecond, collide, and every call but the first was dropped.
  it("emits both parallel calls to the same tool when the server sends no id", async () => {
    replay([
      {
        message: {
          tool_calls: [
            { function: { name: "read_file", arguments: { path: "a.txt" } } },
            { function: { name: "read_file", arguments: { path: "b.txt" } } },
          ],
        },
      },
      done,
    ]);

    const starts = startsOf(await collect());
    expect(starts).toHaveLength(2);
    expect(new Set(starts.map((s) => s.toolCallId)).size).toBe(2);
  });

  it("collapses the same call repeated across chunks", async () => {
    const call = { function: { name: "read_file", index: 0, arguments: { path: "a.txt" } } };
    replay([{ message: { tool_calls: [call] } }, { message: { tool_calls: [call] } }, done]);

    expect(startsOf(await collect())).toHaveLength(1);
  });

  it("keeps distinct calls apart by index even with identical arguments", async () => {
    replay([
      {
        message: {
          tool_calls: [
            { function: { name: "run_command", index: 0, arguments: { cmd: "ls" } } },
            { function: { name: "run_command", index: 1, arguments: { cmd: "ls" } } },
          ],
        },
      },
      done,
    ]);

    expect(startsOf(await collect())).toHaveLength(2);
  });

  it("uses the server-provided id when present", async () => {
    replay([
      { message: { tool_calls: [{ id: "call_abc", function: { name: "read_file", arguments: {} } }] } },
      done,
    ]);

    expect(startsOf(await collect())[0]?.toolCallId).toBe("call_abc");
  });
});

describe("OllamaProvider context window", () => {
  it("clamps the trained length to the cap", async () => {
    const provider = new OllamaProvider("http://localhost:11434");
    expect(await provider.getContextWindow("llama3.2:1b")).toBe(32_768);
  });

  it("uses the trained length when it is below the cap", async () => {
    show.mockResolvedValue({ model_info: { "llama.context_length": 8_192 } });
    const provider = new OllamaProvider("http://localhost:11434");
    expect(await provider.getContextWindow("llama2")).toBe(8_192);
  });

  it("reads any arch-prefixed context_length key", async () => {
    show.mockResolvedValue({ model_info: { "gemma4.context_length": 4_096 } });
    const provider = new OllamaProvider("http://localhost:11434");
    expect(await provider.getContextWindow("gemma4:e2b")).toBe(4_096);
  });

  it("falls back to the cap when /api/show fails", async () => {
    show.mockRejectedValue(new Error("404"));
    const provider = new OllamaProvider("http://localhost:11434");
    expect(await provider.getContextWindow("mystery")).toBe(32_768);
  });

  it("probes /api/show once per model", async () => {
    const provider = new OllamaProvider("http://localhost:11434");
    await provider.getContextWindow("llama3.2:1b");
    await provider.getContextWindow("llama3.2:1b");
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("passes the resolved window to the chat request as num_ctx", async () => {
    replay([done]);
    await collect();
    expect(chat.mock.calls[0]?.[0].options.num_ctx).toBe(32_768);
  });

  describe("AGAV_OLLAMA_NUM_CTX", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("uses a positive integer override as the cap for reporting and requests", async () => {
      vi.stubEnv("AGAV_OLLAMA_NUM_CTX", "65536");
      const provider = new OllamaProvider("http://localhost:11434");
      expect(await provider.getContextWindow("llama3.2:1b")).toBe(65_536);
      replay([done]);
      await collect();
      expect(chat.mock.calls[0]?.[0].options.num_ctx).toBe(65_536);
    });

    it("keeps a smaller trained length under a larger override", async () => {
      vi.stubEnv("AGAV_OLLAMA_NUM_CTX", "65536");
      show.mockResolvedValue({ model_info: { "llama.context_length": 8_192 } });
      const provider = new OllamaProvider("http://localhost:11434");
      expect(await provider.getContextWindow("llama2")).toBe(8_192);
    });

    it.each(["", "0", "-1", "1.5", "Infinity", "NaN", "abc", "9007199254740993"])(
      "ignores %j and falls back to the default cap",
      async (value) => {
        vi.stubEnv("AGAV_OLLAMA_NUM_CTX", value);
        const provider = new OllamaProvider("http://localhost:11434");
        expect(await provider.getContextWindow("llama3.2:1b")).toBe(32_768);
        replay([done]);
        await collect();
        expect(chat.mock.calls[0]?.[0].options.num_ctx).toBe(32_768);
      },
    );
  });
});

describe("OllamaProvider thinking capability", () => {
  it("omits think for non-thinking models and streams successfully", async () => {
    show.mockResolvedValue({
      model_info: { "llama.context_length": 131_072 },
      capabilities: ["completion"],
    });
    replay([{ message: { content: "Hello" } }, done]);

    const events = await collect("qwen2.5-coder:7b");

    expect(chat.mock.calls[0]?.[0]).not.toHaveProperty("think");
    expect(events).toContainEqual({ type: "text_delta", text: "Hello" });
    expect(events.at(-1)).toEqual({ type: "message_end", stopReason: "stop" });
  });

  it("passes think: true for thinking models", async () => {
    show.mockResolvedValue({
      model_info: { "qwen3.context_length": 131_072 },
      capabilities: ["completion", "thinking"],
    });
    replay([{ message: { thinking: "Checking" } }, done]);

    const events = await collect("qwen3:8b");

    expect(chat.mock.calls[0]?.[0].think).toBe(true);
    expect(events).toContainEqual({ type: "thinking_delta", text: "Checking" });
  });

  it("omits think when /api/show fails and still streams", async () => {
    show.mockRejectedValue(responseError(500));
    replay([{ message: { content: "Hello" } }, done]);

    const events = await collect();

    expect(chat.mock.calls[0]?.[0]).not.toHaveProperty("think");
    expect(events).toContainEqual({ type: "text_delta", text: "Hello" });
  });

  it.each([401, 403, 404, 405])(
    "caches the fallback after a permanent %i /api/show response",
    async (status) => {
      show.mockRejectedValue(responseError(status));
      replay([done]);
      const provider = new OllamaProvider("http://localhost:11434");

      expect(await provider.getContextWindow("llama3.2:1b")).toBe(32_768);
      await collect("llama3.2:1b", provider);
      expect(show).toHaveBeenCalledTimes(1);
      expect(chat.mock.calls[0]?.[0]).not.toHaveProperty("think");
    },
  );

  it.each([408, 429])("retries /api/show after a temporary %i response", async (status) => {
    show
      .mockRejectedValueOnce(responseError(status))
      .mockResolvedValueOnce({
        model_info: { "qwen3.context_length": 131_072 },
        capabilities: ["completion", "thinking"],
      });
    replay([{ message: { content: "Hello" } }, done]);
    const provider = new OllamaProvider("http://localhost:11434");

    await collect("qwen3:8b", provider);
    expect(chat.mock.calls[0]?.[0]).not.toHaveProperty("think");

    replay([{ message: { thinking: "Checking" } }, done]);
    await collect("qwen3:8b", provider);
    expect(show).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[1]?.[0].think).toBe(true);
  });

  it("retries /api/show after a 5xx failure and caches the successful result", async () => {
    show
      .mockRejectedValueOnce(responseError(503))
      .mockResolvedValueOnce({
        model_info: { "qwen3.context_length": 131_072 },
        capabilities: ["completion", "thinking"],
      });
    replay([{ message: { content: "Hello" } }, done]);
    const provider = new OllamaProvider("http://localhost:11434");

    await collect("qwen3:8b", provider);
    expect(show).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0]?.[0]).not.toHaveProperty("think");

    replay([{ message: { thinking: "Checking" } }, done]);
    await collect("qwen3:8b", provider);
    expect(show).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[1]?.[0].think).toBe(true);

    await collect("qwen3:8b", provider);
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("retries /api/show after a network failure without a status code", async () => {
    show
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce({ capabilities: ["completion"] });
    const provider = new OllamaProvider("http://localhost:11434");

    expect(await provider.getContextWindow("llama3.2:1b")).toBe(32_768);
    expect(show).toHaveBeenCalledTimes(1);
    expect(await provider.getContextWindow("llama3.2:1b")).toBe(32_768);
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("does not cache a 5xx /api/show probe from getContextWindow", async () => {
    show
      .mockRejectedValueOnce(responseError(503))
      .mockResolvedValueOnce({
        model_info: { "qwen3.context_length": 8_192 },
        capabilities: ["completion", "thinking"],
      });
    const provider = new OllamaProvider("http://localhost:11434");

    expect(await provider.getContextWindow("qwen3:8b")).toBe(32_768);
    expect(show).toHaveBeenCalledTimes(1);
    expect(await provider.getContextWindow("qwen3:8b")).toBe(8_192);
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("omits think when the show response has no capabilities", async () => {
    replay([done]);

    await collect();

    expect(chat.mock.calls[0]?.[0]).not.toHaveProperty("think");
  });

  it.each([null, "thinking", { thinking: true }, ["completion", 1]])(
    "omits think for non-array or malformed capabilities %j",
    async (capabilities) => {
      show.mockResolvedValue({
        model_info: { "llama.context_length": 131_072 },
        capabilities,
      });
      replay([done]);

      await collect();

      expect(chat.mock.calls[0]?.[0]).not.toHaveProperty("think");
    },
  );

  it("probes /api/show once per model across getContextWindow and stream", async () => {
    const provider = new OllamaProvider("http://localhost:11434");
    replay([done]);
    const events: StreamEvent[] = [];
    for await (const event of provider.stream({
      model: "llama3.2:1b",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })) {
      events.push(event);
    }
    await provider.getContextWindow("llama3.2:1b");

    expect(show).toHaveBeenCalledTimes(1);
  });
});

describe("OllamaProvider request establishment cancellation", () => {
  it("aborts when request establishment is stalled before headers arrive", async () => {
    let responseAborted = false;
    const delayedResponse = {
      abort: () => { responseAborted = true; },
      [Symbol.asyncIterator]: async function* () {
        yield done;
      },
    };

    let resolveChat!: (value: unknown) => void;
    chat.mockImplementation(() => new Promise((resolve) => {
      resolveChat = resolve;
    }));

    const controller = new AbortController();
    const provider = new OllamaProvider("http://localhost:11434");
    const stream = provider.stream({
      model: "llama3.2:1b",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      signal: controller.signal,
    });

    const iterator = stream[Symbol.asyncIterator]();
    const nextPromise = iterator.next();
    // Allow microtask ticks so resolveContextSize completes and client.chat is invoked
    await Promise.resolve();
    await Promise.resolve();
    expect(chat).toHaveBeenCalled();

    // Abort while waiting for headers
    controller.abort(new Error("Request establishment timeout"));

    await expect(nextPromise).rejects.toThrow("Request establishment timeout");

    // Later when chat promise resolves, response abort should be called to clean up
    resolveChat(delayedResponse);
    await new Promise((r) => setTimeout(r, 0));
    expect(responseAborted).toBe(true);
  });
});
