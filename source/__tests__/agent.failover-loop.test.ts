import { describe, expect, it, vi } from "vitest";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { FailoverProvider } from "../providers/failover.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ContentBlock, LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import { estimateConversationTokens } from "../utils/tokens.js";

interface RecordedCall {
  name: string;
  params: StreamParams;
}

function makeProvider(
  name: string,
  handler: (params: StreamParams) => AsyncGenerator<StreamEvent>,
  contextWindow?: number,
): LLMProvider & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const provider: LLMProvider & { calls: RecordedCall[] } = {
    name,
    calls,
    getThinkingPrefix: () => `${name}-prefix`,
    stream: (params: StreamParams) => {
      calls.push({ name, params });
      return handler(params);
    },
  };
  if (contextWindow !== undefined) {
    provider.getContextWindow = vi.fn(async () => contextWindow);
  }
  return provider;
}

const rateLimited = (): StreamEvent => ({
  type: "error",
  error: Object.assign(new Error("Rate limited"), { status: 429 }),
});

function fillConversation(conversation: ConversationState, messages = 25): void {
  for (let i = 0; i < messages; i++) {
    if (i % 2 === 0) conversation.addUserMessage(`context block ${i} `.repeat(8));
    else conversation.addAssistantMessage([{ type: "text", text: `reply block ${i} `.repeat(8) }]);
  }
}

async function collect(loop: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of loop) events.push(event);
  return events;
}

function failoverPair(options: {
  primaryWindow?: number;
  fallbackWindow?: number;
  primary: (params: StreamParams) => AsyncGenerator<StreamEvent>;
  fallback: (params: StreamParams) => AsyncGenerator<StreamEvent>;
}): {
  provider: FailoverProvider;
  primary: ReturnType<typeof makeProvider>;
  fallback: ReturnType<typeof makeProvider>;
} {
  const primary = makeProvider("primary", options.primary, options.primaryWindow);
  const fallback = makeProvider("backup", options.fallback, options.fallbackWindow);
  return {
    primary,
    fallback,
    provider: new FailoverProvider({ primary, fallback, fallbackModel: "backup-small" }),
  };
}

function normalAnswer(): AsyncGenerator<StreamEvent> {
  return (async function* () {
    yield { type: "text_delta", text: "answer" };
    yield { type: "usage", inputTokens: 20, outputTokens: 5 };
    yield { type: "message_end", stopReason: "end_turn" };
  })();
}

describe("agent loop failover route safety", () => {
  it("compacts to the fallback window before the first fallback request", async () => {
    const { provider, fallback } = failoverPair({
      primaryWindow: 200_000,
      fallbackWindow: 1_000,
      primary: async function* () { yield rateLimited(); },
      fallback: normalAnswer,
    });
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    fillConversation(conversation);
    const before = estimateConversationTokens(conversation.getMessages());
    expect(before).toBeGreaterThan(1_000);

    const events = await collect(runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 3, total: 3 },
    }));

    expect(events.filter(event => event.type === "failover")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "turn_complete" });
    expect(fallback.calls.length).toBeGreaterThan(0);
    const mainCall = fallback.calls.at(-1)!;
    expect(mainCall.params.messages.length).toBeLessThan(25);
    for (const call of fallback.calls) {
      expect(estimateConversationTokens(call.params.messages)).toBeLessThanOrEqual(1_000);
    }
  });

  it("uses a manual window override for the fallback model", async () => {
    const { provider, fallback } = failoverPair({
      primaryWindow: 200_000,
      primary: async function* () { yield rateLimited(); },
      fallback: normalAnswer,
    });
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    conversation.setManualContextWindow("backup-small", 1_000);
    fillConversation(conversation);

    await collect(runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 3, total: 3 },
    }));

    expect(fallback.calls.length).toBeGreaterThan(0);
    expect(conversation.getManualContextWindow("backup-small")).toBe(1_000);
    for (const call of fallback.calls) {
      expect(estimateConversationTokens(call.params.messages)).toBeLessThanOrEqual(1_000);
    }
  });

  it("refuses an oversized fallback request when a signed tool round blocks compaction", async () => {
    const { provider, fallback } = failoverPair({
      primaryWindow: 200_000,
      fallbackWindow: 1_000,
      primary: async function* () { yield rateLimited(); },
      fallback: normalAnswer,
    });
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    fillConversation(conversation, 24);
    const prefix = provider.getThinkingPrefix!({
      model: "primary-model", messages: [], tools: [], systemPrompt: undefined, effort: undefined,
    });
    conversation.prepareThinkingPrefix(prefix);
    conversation.addAssistantMessage([
      { type: "thinking", thinking: "signed", signature: "sig" },
      { type: "tool_use", toolCallId: "call-1", toolName: "read_file", toolInput: {} },
    ], "signed");
    conversation.addToolResults([
      { type: "tool_result", toolCallId: "call-1", toolResult: "done", isError: false },
    ]);
    expect(estimateConversationTokens(conversation.getMessages())).toBeGreaterThan(1_000);

    const events = await collect(runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 3, total: 3 },
    }));

    expect(fallback.calls).toEqual([]);
    const error = events.find(event => event.type === "error");
    expect(error?.type).toBe("error");
    if (error?.type === "error") {
      expect(error.error.message).toMatch(/context window|compact/i);
    }
  });

  it("retains the sticky fallback route and window across loop instances and host rerenders", async () => {
    const fallbackWindow = vi.fn(async () => 4_000);
    const primary = makeProvider("primary", async function* () { yield rateLimited(); }, 200_000);
    const backup: LLMProvider = {
      name: "backup",
      getContextWindow: fallbackWindow,
      stream: () => normalAnswer(),
    };
    const provider = new FailoverProvider({ primary, fallback: backup, fallbackModel: "backup-small" });
    await collect(runAgentLoop({
      provider, conversation: new ConversationState(), toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 2, total: 2 },
    }));
    expect(provider.projectRoute("primary-model")).toEqual({ provider: "backup", model: "backup-small" });

    const conversation = new ConversationState();
    conversation.addUserMessage("hello");
    const first = await collect(runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 2, total: 2 },
    }));
    expect(first.at(-1)).toEqual({ type: "turn_complete" });
    expect(conversation.getContextWindow()).toBe(4_000);
    expect(fallbackWindow).toHaveBeenCalledWith("backup-small", undefined);

    // The host reapplies the configured primary on every render; the next loop
    // must restore the actual route before sending anything.
    conversation.setModel("primary-model");
    expect(conversation.getContextWindow()).toBeUndefined();
    const second = await collect(runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 2, total: 2 },
    }));
    expect(second.at(-1)).toEqual({ type: "turn_complete" });
    expect(conversation.getContextWindow()).toBe(4_000);
    expect(conversation.getReportedInputTokens()).toBeGreaterThan(0);
  });

  it("keeps a manual window for a fallback provider without context discovery", async () => {
    const primary = makeProvider("primary", async function* () { yield rateLimited(); }, 200_000);
    const backup = makeProvider("backup", normalAnswer);
    const provider = new FailoverProvider({ primary, fallback: backup, fallbackModel: "backup-small" });
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    conversation.setManualContextWindow("backup-small", 3_000);
    addSmallHistory(conversation);
    await collect(runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 2, total: 2 },
    }));
    expect(backup.getContextWindow).toBeUndefined();
    expect(conversation.getContextWindow()).toBe(3_000);
    expect(backup.calls).toHaveLength(1);
  });

  it("reports a failover during automatic summarization exactly once and keeps the backup route", async () => {
    const windowCalls: string[] = [];
    const primary = makeProvider("primary", async function* (params: StreamParams) {
      if (params.systemPrompt?.startsWith("Summarize this conversation")) {
        yield { type: "text_delta", text: "partial summary" };
        yield rateLimited();
        return;
      }
      yield rateLimited();
    }, 200_000);
    const backup: LLMProvider = {
      name: "backup",
      getContextWindow: vi.fn(async (model: string) => {
        windowCalls.push(model);
        return 2_000;
      }),
      stream: () => normalAnswer(),
    };
    const provider = new FailoverProvider({ primary, fallback: backup, fallbackModel: "backup-small" });
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    conversation.setContextWindow(1_000);
    conversation.addUserMessage("Keep this summary. ".repeat(400));
    for (let i = 0; i < 6; i++) {
      conversation.addAssistantMessage([{ type: "text", text: `Reply ${i} `.repeat(100) }]);
      conversation.addUserMessage(`Question ${i} `.repeat(100));
    }

    const events = await collect(runAgentLoop({
      provider, conversation, toolRegistry: new ToolRegistry(), model: "primary-model",
      iterationsBudget: { remaining: 3, total: 3 },
    }));

    const failovers = events.filter(event => event.type === "failover");
    expect(failovers).toHaveLength(1);
    expect(events.findIndex(event => event.type === "failover"))
      .toBeLessThan(events.findIndex(event => event.type === "assistant_message_complete"));
    expect(windowCalls).toContain("backup-small");
    expect(conversation.getContextWindow()).toBe(2_000);
    expect(provider.projectRoute("primary-model")).toEqual({ provider: "backup", model: "backup-small" });
    expect(events.at(-1)).toEqual({ type: "turn_complete" });
  });
});

function addSmallHistory(conversation: ConversationState): void {
  conversation.addUserMessage("hello");
  conversation.addAssistantMessage([{ type: "text", text: "previous answer" }]);
}
