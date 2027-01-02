import { describe, expect, it, vi } from "vitest";
import { RetryProvider } from "../providers/retry.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";

function createMockProvider(overrides: Partial<LLMProvider> = {}): LLMProvider {
  return {
    name: "mock-provider",
    stream: vi.fn(async function* () {
      yield { type: "text_delta" as const, text: "hello" };
    }),
    ...overrides,
  };
}

describe("RetryProvider capability forwarding", () => {
  it("forwards signed prefix identity with the inner adapter receiver", () => {
    const inner = createMockProvider({ getThinkingPrefix(params) { return `${this.name}:${params.model}`; } });
    expect(new RetryProvider(inner).getThinkingPrefix?.({ model: "claude", messages: [] })).toBe("mock-provider:claude");
    expect(new RetryProvider(createMockProvider()).getThinkingPrefix).toBeUndefined();
  });
  it("forwards getContextWindow when implemented by inner provider", async () => {
    const inner = createMockProvider({
      name: "openrouter",
      getContextWindow: vi.fn().mockResolvedValue(128000),
    });

    const retry = new RetryProvider(inner);

    expect(retry.getContextWindow).toBeTypeOf("function");
    const result = await retry.getContextWindow!("anthropic/claude-sonnet-4.5");
    expect(result).toBe(128000);
    expect(inner.getContextWindow).toHaveBeenCalledWith("anthropic/claude-sonnet-4.5");
  });

  it("leaves getContextWindow undefined when inner provider does not implement it", () => {
    const inner = createMockProvider({ name: "anthropic" });
    delete inner.getContextWindow;

    const retry = new RetryProvider(inner);

    expect(retry.getContextWindow).toBeUndefined();
  });

  it("forwards the provider name", () => {
    const inner = createMockProvider({ name: "openrouter" });
    const retry = new RetryProvider(inner);
    expect(retry.name).toBe("openrouter");
  });
});

describe("RetryProvider stream and error retries", () => {
  const dummyParams: StreamParams = {
    model: "test-model",
    messages: [{ role: "user", content: [{ type: "text", text: "test" }] }],
  };

  it("streams normally when no errors occur", async () => {
    const inner = createMockProvider({
      stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "message_start" };
        yield { type: "text_delta", text: "result" };
        yield { type: "message_end", stopReason: "stop" };
      }),
    });

    const retry = new RetryProvider(inner);
    const events: StreamEvent[] = [];
    for await (const ev of retry.stream(dummyParams)) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "message_start" },
      { type: "text_delta", text: "result" },
      { type: "message_end", stopReason: "stop" },
    ]);
  });

  it("retries on retryable errors and succeeds when next attempt passes", async () => {
    let attempts = 0;
    const inner = createMockProvider({
      stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        attempts++;
        if (attempts === 1) {
          const err: any = new Error("Rate limited");
          err.status = 429;
          throw err;
        }
        yield { type: "text_delta", text: "recovered" };
      }),
    });

    const retry = new RetryProvider(inner, 2);
    const events: StreamEvent[] = [];
    for await (const ev of retry.stream(dummyParams)) {
      events.push(ev);
    }

    expect(attempts).toBe(2);
    expect(events.filter((e) => e.type === "retry")).toEqual([{
      type: "retry",
      message: "Request failed (Rate limited). Retrying in 1s... (attempt 1/2)",
      delayMs: 1000,
      reason: "Rate limited",
      attempt: 1,
      maxRetries: 2,
    }]);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "text_delta" && e.text === "recovered")).toBe(true);
  });

  it.each([
    [{ "retry-after": "Thu, 01 Jan 2026 00:00:07 GMT" }, 7000],
    [{ "retry-after": "120" }, 120_000],
    [{ "retry-after-ms": "250", "retry-after": "5" }, 250],
    [{ "retry-after-ms": "-1", "retry-after": "2.5" }, 2500],
    [{ "retry-after": "3 seconds" }, 1000],
    [{ "retry-after": "-1" }, 1000],
  ] as const)("chooses the retry delay from %j", async (headers, delayMs) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
    try {
      const inner = createMockProvider({
        async *stream() {
          throw Object.assign(new Error("Rate limited"), { status: 429, headers });
        },
      });
      const stream = new RetryProvider(inner).stream(dummyParams)[Symbol.asyncIterator]();
      expect((await stream.next()).value).toMatchObject({ type: "retry", delayMs });
      await stream.return?.();
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    { "retry-after": "9999999999" },
    { "retry-after-ms": "120001" },
    { "retry-after": "Thu, 01 Jan 2026 00:02:01 GMT" },
  ])("propagates the original error without a countdown for %j", async (headers) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
    try {
      const error = Object.assign(new Error("Rate limited"), { status: 429, headers });
      const inner = createMockProvider({ stream: vi.fn(async function* () { throw error; }) });
      const stream = new RetryProvider(inner).stream(dummyParams)[Symbol.asyncIterator]();
      await expect(stream.next()).rejects.toBe(error);
      expect(inner.stream).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it("cancels retry backoff without starting another request", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const inner = createMockProvider({
      stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        throw Object.assign(new Error("Rate limited"), { status: 429 });
      }),
    });
    const stream = new RetryProvider(inner).stream({ ...dummyParams, signal: controller.signal })[Symbol.asyncIterator]();
    try {
      expect((await stream.next()).value?.type).toBe("retry");
      const pending = stream.next();
      controller.abort();
      await expect(pending).rejects.toThrow();
      expect(inner.stream).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws non-retryable error immediately", async () => {
    let attempts = 0;
    const inner = createMockProvider({
      stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        attempts++;
        const err: any = new Error("Invalid request");
        err.status = 400;
        throw err;
      }),
    });

    const retry = new RetryProvider(inner, 3);
    await expect(async () => {
      for await (const _ of retry.stream(dummyParams)) {
        // drain
      }
    }).rejects.toThrow("Invalid request");

    expect(attempts).toBe(1);
  });

  it("treats a statusless x-should-retry: false error as a definitive veto", async () => {
    let attempts = 0;
    const inner = createMockProvider({
      stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        attempts++;
        throw Object.assign(new Error("service unavailable"), { headers: { "x-should-retry": "false" } });
      }),
    });
    const retry = new RetryProvider(inner, 2);
    await expect(async () => {
      for await (const _ of retry.stream(dummyParams)) {
        // drain
      }
    }).rejects.toThrow("service unavailable");
    expect(attempts).toBe(1);
  });

  it("retries a statusless overload reported through provider error type", async () => {
    let attempts = 0;
    const inner = createMockProvider({
      stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
        attempts++;
        if (attempts < 3) {
          throw Object.assign(new Error("Overloaded"), {
            type: "overloaded_error", headers: { "retry-after-ms": "1" },
          });
        }
        yield { type: "text_delta", text: "recovered" };
      }),
    });
    const events: StreamEvent[] = [];
    for await (const event of new RetryProvider(inner, 2).stream(dummyParams)) events.push(event);
    expect(attempts).toBe(3);
    expect(events.filter(event => event.type === "retry")).toHaveLength(2);
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "recovered" });
  });
});
