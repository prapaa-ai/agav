import { describe, expect, it } from "vitest";
import { runAgentLoop } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { RetryProvider } from "../providers/retry.js";
import { AnthropicProvider } from "../providers/anthropic.js";
import { VertexAIProvider } from "../providers/vertex-ai.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";

type Response = StreamEvent[];

/** Replays one scripted response per request and records what the conversation held as each one ended. */
function scripted(responses: Response[], conversation: ConversationState, extra: Partial<LLMProvider> = {}) {
  const seenAfterRequest: (number | undefined)[] = [];
  const provider: LLMProvider = {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      for (const event of responses.shift() ?? []) yield event;
      seenAfterRequest.push(conversation.getReportedInputTokens());
    })(),
    ...extra,
  };
  return { provider, seenAfterRequest };
}

async function run(provider: LLMProvider, conversation: ConversationState) {
  conversation.addUserMessage("hello");
  for await (const _event of runAgentLoop({
    provider, conversation, toolRegistry: new ToolRegistry(), model: "mock",
    iterationsBudget: { remaining: 4, total: 4 },
  })) { /* drain */ }
}

const toolCall: StreamEvent[] = [
  { type: "tool_call_start", toolCallId: "c1", toolName: "no_such_tool" },
  { type: "tool_call_delta", toolCallId: "c1", argsJson: "{}" },
  { type: "tool_call_end", toolCallId: "c1" },
];
const end: StreamEvent = { type: "message_end", stopReason: "end_turn" };

describe("provider-reported input tokens of the latest request", () => {
  it("starts unknown and follows each request, not the session total", async () => {
    const conversation = new ConversationState();
    expect(conversation.getReportedInputTokens()).toBeUndefined();
    const { provider, seenAfterRequest } = scripted([
      [...toolCall, { type: "usage", inputTokens: 1_000, outputTokens: 20, cacheReadTokens: 900 }, { type: "message_end", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "done" }, { type: "usage", inputTokens: 1_500, outputTokens: 5, cacheReadTokens: 1_000 }, end],
    ], conversation);
    await run(provider, conversation);
    // OpenAI-style usage: cached tokens are already part of inputTokens.
    expect(seenAfterRequest).toEqual([1_000, 1_500]);
    expect(conversation.getReportedInputTokens()).toBe(1_500);
  });

  it("adds cached input for providers that report it apart from inputTokens", async () => {
    const conversation = new ConversationState();
    const { provider } = scripted([[
      { type: "usage", inputTokens: 12, outputTokens: 0, cacheReadTokens: 90_000, cacheWriteTokens: 3_000 },
      { type: "text_delta", text: "done" },
      // Later usage events of one request are deltas.
      { type: "usage", inputTokens: 2, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 },
      end,
    ]], conversation, { reportsCachedInputSeparately: () => true });
    await run(new RetryProvider(provider), conversation);
    expect(conversation.getReportedInputTokens()).toBe(93_014);
  });

  it("knows which providers report cached input separately", () => {
    expect(new AnthropicProvider("key").reportsCachedInputSeparately()).toBe(true);
    const vertex = new VertexAIProvider("/nonexistent/credentials.json");
    expect(vertex.reportsCachedInputSeparately("vertex/claude-sonnet-4-5@20250929")).toBe(true);
    expect(vertex.reportsCachedInputSeparately("gemini-3-pro")).toBe(false);
  });

  it("counts only the final attempt after a provider retry", async () => {
    const conversation = new ConversationState();
    const { provider } = scripted([[
      { type: "usage", inputTokens: 800, outputTokens: 0 },
      { type: "retry", message: "Retrying", delayMs: 0 },
      { type: "usage", inputTokens: 800, outputTokens: 4 },
      { type: "text_delta", text: "done" },
      end,
    ]], conversation);
    await run(provider, conversation);
    expect(conversation.getReportedInputTokens()).toBe(800);
  });

  it("keeps the previous count when a request reports no input, and stays unknown without usage", async () => {
    const conversation = new ConversationState();
    const { provider, seenAfterRequest } = scripted([
      [...toolCall, { type: "usage", inputTokens: 700, outputTokens: 3 }, { type: "message_end", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "done" }, { type: "usage", inputTokens: 0, outputTokens: 9 }, end],
    ], conversation);
    await run(provider, conversation);
    expect(seenAfterRequest).toEqual([700, 700]);

    const silent = new ConversationState();
    await run(scripted([[{ type: "text_delta", text: "done" }, end]], silent).provider, silent);
    expect(silent.getReportedInputTokens()).toBeUndefined();
  });

  it("is dropped when the messages it described are compacted, replaced or cleared", async () => {
    const conversation = new ConversationState();
    conversation.setModel("mock");
    for (let i = 0; i < 10; i++) {
      if (i % 2 === 0) conversation.addUserMessage("context ".repeat(100));
      else conversation.addAssistantMessage([{ type: "text", text: "response ".repeat(100) }]);
    }
    conversation.setReportedInputTokens(5_000);
    conversation.addUserMessage("one more");
    expect(conversation.getReportedInputTokens()).toBe(5_000);
    expect((await conversation.compactIfNeeded(true)).compacted).toBe(true);
    expect(conversation.getReportedInputTokens()).toBeUndefined();

    conversation.setReportedInputTokens(5_000);
    conversation.setMessages(conversation.getMessages());
    expect(conversation.getReportedInputTokens()).toBeUndefined();

    conversation.setReportedInputTokens(5_000);
    conversation.clear();
    expect(conversation.getReportedInputTokens()).toBeUndefined();
  });

  it("includes messages added after the latest report and resets when the model changes", () => {
    const conversation = new ConversationState();
    conversation.setModel("model-a");
    conversation.addUserMessage("question");
    conversation.setReportedInputTokens(5_000);
    expect(conversation.getReportedContextTokens()).toBe(5_000);

    conversation.addAssistantMessage([{ type: "text", text: "answer ".repeat(400) }]);
    conversation.addUserMessage("follow up ".repeat(100));
    expect(conversation.getReportedContextTokens()).toBeGreaterThan(5_000);
    expect(conversation.getReportedInputTokens()).toBe(5_000);

    conversation.setModel("model-b");
    expect(conversation.getReportedInputTokens()).toBeUndefined();
    expect(conversation.getReportedContextTokens()).toBeUndefined();
  });
});
