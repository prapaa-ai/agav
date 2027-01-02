import { describe, it, expect, beforeEach, vi } from "vitest";

import { compactCommand } from "../commands/compact.js";
import { ConversationState } from "../agent/conversation.js";
import { estimateConversationTokens, estimateTokens } from "../utils/tokens.js";
import { FailoverProvider } from "../providers/failover.js";
import type { CommandContext } from "../commands/types.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";

type CompactResult = { compacted: boolean; droppedCount: number };

/**
 * A conversation stub whose token count drops to `after` once compaction runs,
 * the way a real compaction shrinks the history.
 */
const createConversation = (before: number, after: number, result: CompactResult) => {
  let tokenCount = before;
  return {
    get tokenCount() {
      return tokenCount;
    },
    compactIfNeeded: vi.fn(async () => {
      if (result.compacted) tokenCount = after;
      return result;
    }),
  };
};

// No provider: /compact passes no summarizer, so nothing reaches the network.
const createContext = (conversation: ReturnType<typeof createConversation>): CommandContext => ({
  conversation: conversation as any,
  config: {} as any,
  setModel: vi.fn(),
  setProvider: vi.fn(),
  setEffort: vi.fn(),
  clearMessages: vi.fn(),
  refreshPlan: vi.fn(),
  showStatus: vi.fn(),
  saveSession: vi.fn(),
  refreshDisplay: vi.fn(),
  loadSession: vi.fn(),
  activateSession: vi.fn(),
  renameSession: vi.fn(),
  exit: vi.fn(),
  getDebugState: vi.fn(),
  submit: vi.fn(),
  handleSubmit: vi.fn(),
  toolRegistry: {} as any,
  addTokenUsage: vi.fn(),
  setRunningSkill: vi.fn(),
  setPickerActive: vi.fn(),
  suspendTerminal: vi.fn(() => vi.fn()),
  showAgentsTUI: vi.fn(),
  showSkillsTUI: vi.fn(),
});

describe("commands/compact", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Accepts instructions, so Tab/Enter on the dropdown must complete to
  // `/compact ` rather than run bare `/compact`.
  it("does not auto-submit, so typed instructions are not skipped", () => {
    expect(compactCommand.autoSubmit).toBeFalsy();
  });

  it("forces compaction without a summarizer and shows progress first", async () => {
    const conversation = createConversation(1200, 1200, { compacted: false, droppedCount: 0 });
    const context = createContext(conversation);

    await compactCommand.execute("", context);

    expect(context.showStatus).toHaveBeenCalledWith("Compacting conversation...");
    expect(conversation.compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(conversation.compactIfNeeded).toHaveBeenCalledWith(true, undefined);
    expect(vi.mocked(context.showStatus).mock.invocationCallOrder[0]).toBeLessThan(
      conversation.compactIfNeeded.mock.invocationCallOrder[0],
    );
    expect(context.addTokenUsage).not.toHaveBeenCalled();
  });

  it("neither saves nor refreshes when the conversation is already compact", async () => {
    const context = createContext(createConversation(1200, 1200, { compacted: false, droppedCount: 0 }));

    const result = await compactCommand.execute("", context);

    expect(result).toEqual({ type: "message", text: "Conversation is already compact (~1200 tokens)." });
    expect(context.saveSession).not.toHaveBeenCalled();
    expect(context.refreshDisplay).not.toHaveBeenCalled();
  });

  it("saves and refreshes once after compacting and reports the dropped messages and token counts", async () => {
    const context = createContext(createConversation(5000, 1800, { compacted: true, droppedCount: 12 }));

    const result = await compactCommand.execute("", context);

    expect(context.saveSession).toHaveBeenCalledTimes(1);
    expect(context.refreshDisplay).toHaveBeenCalledTimes(1);
    expect(result.type).toBe("message");
    expect((result as any).text).toContain("Compacted: 12 messages summarized, ~5000 → ~1800 tokens");
  });

  it("passes the typed instructions to the summary request as extra guidance", async () => {
    const systemPrompts: string[] = [];
    const conversation = {
      tokenCount: 5000,
      compactIfNeeded: vi.fn(async (_force: boolean, summarize?: (msgs: unknown[]) => Promise<string>) => {
        await summarize?.([]);
        return { compacted: true, droppedCount: 3 };
      }),
    };
    const context = createContext(conversation as any);
    const provider = {
      stream: vi.fn(async function* (req: { systemPrompt: string }) {
        systemPrompts.push(req.systemPrompt);
        yield { type: "text_delta", text: "summary" };
      }),
    };
    (context as any).provider = provider;
    (context as any).config = { model: "m", effort: undefined };

    await compactCommand.execute("keep the API design decisions", context);

    expect(systemPrompts).toHaveLength(1);
    expect(systemPrompts[0]).toContain("keep the API design decisions");
  });

  it("reports a summary failover once and adopts the fallback window", async () => {
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    for (let i = 0; i < 8; i++) {
      conversation.addUserMessage(`older context ${i}`.repeat(50));
      conversation.addAssistantMessage([{ type: "text", text: `earlier answer ${i}`.repeat(50) }]);
    }
    const context = createContext(conversation as unknown as Parameters<typeof createContext>[0]);
    const notice = "Failover activated: primary/primary-model failed (rate limit). Switching to backup/backup-small.";
    const provider = {
      name: "primary",
      getContextWindow: vi.fn(async (model: string) => model === "backup-small" ? 2_000 : 200_000),
      stream: vi.fn(async function* () {
        yield { type: "failover", message: notice, reason: "rate_limit",
          from: { provider: "primary", model: "primary-model" },
          to: { provider: "backup", model: "backup-small" } };
        yield { type: "text_delta", text: "summary" };
      }),
    };
    (context as unknown as { provider: unknown }).provider = provider;
    (context as unknown as { config: unknown }).config = { model: "primary-model", effort: undefined };

    const result = await compactCommand.execute("", context);

    expect(result.type).toBe("message");
    if (result.type !== "message") return;
    expect(result.text.match(/Failover activated/g)).toHaveLength(1);
    expect(provider.getContextWindow).toHaveBeenCalledWith("backup-small", undefined);
    expect(conversation.getContextWindow()).toBe(2_000);
  });

  it("skips an oversized summary on a smaller provider and reports the accurate notice", async () => {
    const notice = "Failover activated: primary/primary-model failed (rate limit). Switching to backup/backup-small.";
    const backupCalls: StreamParams[] = [];
    const primaryCalls: StreamParams[] = [];
    const makeAdapter = (name: string, calls: StreamParams[], window: number): LLMProvider => ({
      name,
      getContextWindow: vi.fn(async () => window),
      stream: (params: StreamParams) => {
        calls.push(params);
        return (async function* (): AsyncGenerator<StreamEvent> {
          if (name === "primary") {
            yield { type: "error", error: Object.assign(new Error("Rate limited"), { status: 429 }) };
            return;
          }
          yield { type: "text_delta", text: "should never be sent" };
        })();
      },
    });
    const provider = new FailoverProvider({
      primary: makeAdapter("primary", primaryCalls, 20_000),
      fallback: makeAdapter("backup", backupCalls, 1_000),
      fallbackModel: "backup-small",
    });
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    // Each dropped message is larger than the backup's summary budget.
    for (let i = 0; i < 8; i++) {
      conversation.addUserMessage(`older context ${i} `.repeat(300));
      conversation.addAssistantMessage([{ type: "text", text: `earlier answer ${i} `.repeat(300) }]);
    }
    const context = createContext(conversation as unknown as Parameters<typeof createContext>[0]);
    (context as unknown as { provider: unknown }).provider = provider;
    (context as unknown as { config: unknown }).config = { model: "primary-model", effort: undefined };

    const result = await compactCommand.execute("", context);

    expect(result.type).toBe("message");
    if (result.type !== "message") return;
    expect(result.text.match(/Failover activated/g)).toHaveLength(1);
    expect(result.text).toContain("without a summary (summary skipped:");
    expect(primaryCalls.length).toBeGreaterThan(0);
    expect(backupCalls).toHaveLength(0);
    expect(conversation.getContextWindow()).toBe(1_000);
    expect(result.text).toContain(notice);
  });

  it("bounds the dropped-history summary so every smaller-provider request fits", async () => {
    const backupWindow = 3_000;
    const backupCalls: StreamParams[] = [];
    const primaryCalls: StreamParams[] = [];
    const makeAdapter = (name: string, calls: StreamParams[], window: number): LLMProvider => ({
      name,
      getContextWindow: vi.fn(async () => window),
      stream: (params: StreamParams) => {
        calls.push(params);
        return (async function* (): AsyncGenerator<StreamEvent> {
          if (name === "primary") {
            yield { type: "error", error: Object.assign(new Error("Rate limited"), { status: 429 }) };
            return;
          }
          yield { type: "text_delta", text: "Bounded summary of dropped context." };
        })();
      },
    });
    const provider = new FailoverProvider({
      primary: makeAdapter("primary", primaryCalls, 20_000),
      fallback: makeAdapter("backup", backupCalls, backupWindow),
      fallbackModel: "backup-small",
    });
    const conversation = new ConversationState();
    conversation.setModel("primary-model");
    for (let i = 0; i < 12; i++) {
      conversation.addUserMessage(`older context ${i} `.repeat(50));
      conversation.addAssistantMessage([{ type: "text", text: `earlier answer ${i} `.repeat(50) }]);
    }
    const context = createContext(conversation as unknown as Parameters<typeof createContext>[0]);
    (context as unknown as { provider: unknown }).provider = provider;
    (context as unknown as { config: unknown }).config = { model: "primary-model", effort: undefined };

    const result = await compactCommand.execute("", context);

    expect(result.type).toBe("message");
    if (result.type !== "message") return;
    expect(result.text.match(/Failover activated/g)).toHaveLength(1);
    expect(result.text).toContain("messages summarized");
    expect(backupCalls.length).toBe(1);
    const requestTokens = estimateConversationTokens(backupCalls[0]!.messages)
      + estimateTokens(backupCalls[0]!.systemPrompt ?? "")
      + Math.min(2048, Math.floor(backupWindow * 0.25));
    expect(requestTokens).toBeLessThanOrEqual(backupWindow);
  });
});
