import { describe, expect, it, vi } from "vitest";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";

/** A scripted stream step: a provider event, or a jump of the fake clock. */
type Step = StreamEvent | { advance: number };

function setup(streams: (Step[] | ((params: StreamParams) => Step[]))[]) {
  let t = 0;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const provider: LLMProvider = {
    name: "mock",
    stream: vi.fn((params: StreamParams) => {
      const next = streams.shift() ?? [];
      const steps = typeof next === "function" ? next(params) : next;
      return (async function* (): AsyncGenerator<StreamEvent> {
        for (const step of steps) {
          if ("advance" in step) clock.advance(step.advance);
          else yield step;
        }
      })();
    }),
  };
  return { provider, clock };
}

async function run(
  provider: LLMProvider,
  clock: { now: () => number },
  extra: Partial<Parameters<typeof runAgentLoop>[0]> = {},
): Promise<AgentEvent[]> {
  const conversation = extra.conversation ?? new ConversationState();
  if (!extra.conversation) conversation.addUserMessage("go");
  const events: AgentEvent[] = [];
  for await (const event of runAgentLoop({
    provider, conversation, toolRegistry: new ToolRegistry(), model: "mock",
    iterationsBudget: { remaining: 5, total: 5 }, now: clock.now, ...extra,
  })) events.push(event);
  return events;
}

const speedEvents = (events: AgentEvent[]) => events.filter((e) => e.type === "response_speed");

describe("response_speed event", () => {
  it("times from the first streamed token to message_end, excluding time before the first token", async () => {
    const { provider, clock } = setup([[
      { type: "message_start" },
      { type: "usage", inputTokens: 500, outputTokens: 0 },
      { advance: 3000 }, // time-to-first-token: must not count
      { type: "text_delta", text: "Hel" },
      { advance: 1000 },
      { type: "text_delta", text: "lo" },
      { type: "usage", inputTokens: 0, outputTokens: 80 },
      { advance: 1000 },
      { type: "message_end", stopReason: "end_turn" },
    ]]);
    const events = await run(provider, clock);
    expect(speedEvents(events)).toEqual([{ type: "response_speed", outputTokens: 80, durationMs: 2000 }]);
  });

  it("sums split usage frames for the same response, including ones after message_end, without extending the window", async () => {
    const { provider, clock } = setup([[
      { type: "usage", inputTokens: 100, outputTokens: 5 },
      { type: "text_delta", text: "a" },
      { advance: 2000 },
      { type: "message_end", stopReason: "end_turn" },
      { advance: 5000 }, // slow stream teardown after the response ended
      { type: "usage", inputTokens: 0, outputTokens: 55 },
    ]]);
    const events = await run(provider, clock);
    expect(speedEvents(events)).toEqual([{ type: "response_speed", outputTokens: 60, durationMs: 2000 }]);
  });

  it("falls back to the end of the stream when the provider sends no message_end", async () => {
    const { provider, clock } = setup([[
      { type: "text_delta", text: "a" },
      { advance: 1500 },
      { type: "usage", inputTokens: 1, outputTokens: 30 },
    ]]);
    const events = await run(provider, clock);
    expect(speedEvents(events)).toEqual([{ type: "response_speed", outputTokens: 30, durationMs: 1500 }]);
  });

  it("starts the window at a thinking delta or a tool call, not only at text", async () => {
    const { provider, clock } = setup([
      [
        { advance: 700 },
        { type: "thinking_delta", text: "hmm" },
        { advance: 1000 },
        { type: "text_delta", text: "ok" },
        { type: "usage", inputTokens: 1, outputTokens: 40 },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);
    expect(speedEvents(await run(provider, clock))).toEqual([
      { type: "response_speed", outputTokens: 40, durationMs: 1000 },
    ]);

    const tool = setup([[
      { advance: 900 },
      { type: "tool_call_start", toolCallId: "c1", toolName: "noop" },
      { advance: 600 },
      { type: "tool_call_delta", toolCallId: "c1", argsJson: "{}" },
      { type: "usage", inputTokens: 1, outputTokens: 24 },
      { type: "message_end", stopReason: "tool_use" },
    ], [{ type: "message_end", stopReason: "end_turn" }]]);
    const registry = new ToolRegistry();
    registry.register({
      schema: { name: "noop", description: "noop", destructive: false, inputSchema: { type: "object", properties: {} } },
      execute: async () => ({ output: "ok", isError: false }),
    });
    const events = await run(tool.provider, tool.clock, { toolRegistry: registry });
    expect(speedEvents(events)).toEqual([{ type: "response_speed", outputTokens: 24, durationMs: 600 }]);
  });

  it("measures each response separately: tool execution time and earlier tokens are excluded", async () => {
    const { provider, clock } = setup([
      [
        { advance: 400 },
        { type: "tool_call_start", toolCallId: "c1", toolName: "slow" },
        { type: "tool_call_delta", toolCallId: "c1", argsJson: "{}" },
        { advance: 1000 },
        { type: "usage", inputTokens: 10, outputTokens: 100 },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { advance: 2500 }, // time-to-first-token of the second response
        { type: "text_delta", text: "done" },
        { advance: 4000 },
        { type: "usage", inputTokens: 20, outputTokens: 200 },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);
    const registry = new ToolRegistry();
    registry.register({
      schema: { name: "slow", description: "slow", destructive: false, inputSchema: { type: "object", properties: {} } },
      execute: async () => { clock.advance(60_000); return { output: "ok", isError: false }; },
    });
    const events = await run(provider, clock, { toolRegistry: registry });
    expect(speedEvents(events)).toEqual([
      { type: "response_speed", outputTokens: 100, durationMs: 1000 },
      { type: "response_speed", outputTokens: 200, durationMs: 4000 },
    ]);
    // Existing usage accounting is untouched.
    expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
  });

  it("still emits, with 0 output tokens, when a streamed response has no usage or zero output tokens", async () => {
    // The footer needs this to replace the previous response's speed with "unknown".
    const none = setup([[
      { type: "text_delta", text: "hi" },
      { advance: 3000 },
      { type: "message_end", stopReason: "end_turn" },
    ]]);
    expect(speedEvents(await run(none.provider, none.clock))).toEqual([
      { type: "response_speed", outputTokens: 0, durationMs: 3000 },
    ]);

    const zero = setup([[
      { type: "usage", inputTokens: 50, outputTokens: 0 },
      { type: "text_delta", text: "hi" },
      { advance: 3000 },
      { type: "message_end", stopReason: "end_turn" },
    ]]);
    expect(speedEvents(await run(zero.provider, zero.clock))).toEqual([
      { type: "response_speed", outputTokens: 0, durationMs: 3000 },
    ]);
  });

  it("does not emit when nothing was streamed", async () => {
    const { provider, clock } = setup([[
      { type: "usage", inputTokens: 5, outputTokens: 5 },
      { advance: 2000 },
      { type: "message_end", stopReason: "end_turn" },
    ]]);
    expect(speedEvents(await run(provider, clock))).toEqual([]);
  });

  it("emits nothing when the stream fails before the first token", async () => {
    const { provider, clock } = setup([]);
    (provider.stream as ReturnType<typeof vi.fn>).mockImplementation(() =>
      (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "usage", inputTokens: 5, outputTokens: 0 };
        clock.advance(2000);
        yield { type: "error", error: new Error("boom") };
      })());
    const events = await run(provider, clock);
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(speedEvents(events)).toEqual([]);
  });

  it("times only the successful attempt after a provider retry", async () => {
    const { provider, clock } = setup([[
      { type: "text_delta", text: "partial" },
      { advance: 8000 },
      { type: "usage", inputTokens: 1, outputTokens: 90 },
      { type: "retry", message: "Retrying in 1s", delayMs: 1000 },
      { advance: 1000 },
      { type: "text_delta", text: "again" },
      { advance: 2000 },
      { type: "usage", inputTokens: 1, outputTokens: 50 },
      { type: "message_end", stopReason: "end_turn" },
    ]]);
    expect(speedEvents(await run(provider, clock))).toEqual([
      { type: "response_speed", outputTokens: 50, durationMs: 2000 },
    ]);
  });

  describe("compaction", () => {
    function longConversation() {
      const conversation = new ConversationState();
      conversation.setModel("mock");
      conversation.setContextWindow(1000);
      for (let i = 0; i < 10; i++) {
        if (i % 2 === 0) conversation.addUserMessage("context ".repeat(100));
        else conversation.addAssistantMessage([{ type: "text", text: "response ".repeat(100) }]);
      }
      return conversation;
    }
    const isSummary = (params: StreamParams) => !!params.systemPrompt?.startsWith("Summarize this conversation");

    it("does not count summary tokens or time toward the main response's speed", async () => {
      let summaries = 0;
      const { provider, clock } = setup([]);
      // Summaries are slow and token-heavy; a leak would show in the numbers below.
      (provider.stream as ReturnType<typeof vi.fn>).mockImplementation((params: StreamParams) =>
        (async function* (): AsyncGenerator<StreamEvent> {
          if (isSummary(params)) {
            summaries++;
            yield { type: "text_delta", text: "summary" };
            clock.advance(20_000);
            yield { type: "usage", inputTokens: 100, outputTokens: 5000 };
            yield { type: "message_end", stopReason: "end_turn" };
            return;
          }
          yield { type: "text_delta", text: "done" };
          clock.advance(2000);
          yield { type: "usage", inputTokens: 11, outputTokens: 60 };
          yield { type: "message_end", stopReason: "end_turn" };
        })());
      const events = await run(provider, clock, { conversation: longConversation() });
      expect(summaries).toBe(1);
      expect(events.some((e) => e.type === "compacted")).toBe(true);
      expect(speedEvents(events)).toEqual([{ type: "response_speed", outputTokens: 60, durationMs: 2000 }]);
    });

    it("reports 0 tokens, not the summary's, when only the summary reported usage", async () => {
      const { provider, clock } = setup([]);
      (provider.stream as ReturnType<typeof vi.fn>).mockImplementation((params: StreamParams) =>
        (async function* (): AsyncGenerator<StreamEvent> {
          if (isSummary(params)) {
            yield { type: "text_delta", text: "summary" };
            clock.advance(20_000);
            yield { type: "usage", inputTokens: 100, outputTokens: 5000 };
          } else {
            yield { type: "text_delta", text: "done" };
            clock.advance(2000);
          }
          yield { type: "message_end", stopReason: "end_turn" };
        })());
      const events = await run(provider, clock, { conversation: longConversation() });
      expect(events.some((e) => e.type === "compacted")).toBe(true);
      expect(speedEvents(events)).toEqual([{ type: "response_speed", outputTokens: 0, durationMs: 2000 }]);
    });
  });
});
