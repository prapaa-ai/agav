import { describe, expect, it, vi } from "vitest";
import {
  AttemptLedger,
  normalizeAttemptUsage,
  priceAttempt,
  type ModelPricing,
  type PriceLookup,
} from "../agent/attempt-ledger.js";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import { resolveOptimizationPolicy } from "../agent/optimization.js";
import { ConversationState } from "../agent/conversation.js";
import { RetryProvider } from "../providers/retry.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";

async function collectEvents(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

const TEST_PRICING: Record<string, ModelPricing> = {
  "anthropic:claude-sonnet": {
    priceVersion: "test-2026-01",
    tiers: [
      {
        maxInputTokens: 200_000,
        inputPerMillionUsd: 3,
        outputPerMillionUsd: 15,
        cacheReadPerMillionUsd: 0.3,
        cacheWritePerMillionUsd: 3.75,
      },
      {
        inputPerMillionUsd: 6,
        outputPerMillionUsd: 22.5,
        cacheReadPerMillionUsd: 0.6,
        cacheWritePerMillionUsd: 7.5,
      },
    ],
  },
  "openai:gpt-5": {
    priceVersion: "test-2026-01",
    tiers: [
      {
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 10,
        cacheReadPerMillionUsd: 0.5,
      },
    ],
  },
  "ollama:local-zero": {
    priceVersion: "local-0",
    tiers: [
      {
        inputPerMillionUsd: 0,
        outputPerMillionUsd: 0,
      },
    ],
  },
};

const testPriceLookup: PriceLookup = (provider, model) => TEST_PRICING[`${provider}:${model}`];

describe("AttemptLedger unit behavior", () => {
  it("reconciles split usage deltas once with provider-specific cache semantics", () => {
    let clock = 1_000;
    const ledger = new AttemptLedger({
      priceLookup: testPriceLookup,
      now: () => (clock += 25),
    });

    // Anthropic-style: cached input reported separately from inputTokens.
    const anthropicAttempt = ledger.startAttempt({
      phase: "execution",
      provider: "anthropic",
      model: "claude-sonnet",
      effort: "medium",
      cachedInputReportedSeparately: true,
    });
    anthropicAttempt.recordUsage({ inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 4_000, cacheWriteTokens: 500 });
    anthropicAttempt.recordUsage({ inputTokens: 200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const rec1 = anthropicAttempt.finish("ok");
    // Repeated finish or post-finish usage is ignored (reconciled once).
    anthropicAttempt.recordUsage({ inputTokens: 9_999, outputTokens: 9_999 });
    expect(anthropicAttempt.finish("error")).toBe(rec1);

    expect(rec1).toMatchObject({
      phase: "execution",
      provider: "anthropic",
      model: "claude-sonnet",
      effort: "medium",
      outcome: "ok",
      elapsedMs: 25,
      usageSource: "provider",
      usageEventCount: 2,
      usage: {
        freshInputTokens: 1_200,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 500,
        totalInputTokens: 5_700,
        outputTokens: 300,
      },
      costStatus: "priced",
      priceVersion: "test-2026-01",
    });
    // (1200*3 + 300*15 + 4000*0.3 + 500*3.75) / 1e6 = (3600 + 4500 + 1200 + 1875) / 1e6 = 0.011175
    expect(rec1?.costUsd).toBeCloseTo(0.011175, 9);

    // OpenAI/Gemini-style: cacheReadTokens arrives in a later delta and is part of inputTokens.
    const openaiAttempt = ledger.startAttempt({
      phase: "planning",
      provider: "openai",
      model: "gpt-5",
      cachedInputReportedSeparately: false,
    });
    openaiAttempt.recordUsage({ inputTokens: 1_000, outputTokens: 0 });
    openaiAttempt.recordUsage({ inputTokens: 0, outputTokens: 250, cacheReadTokens: 800 });
    const rec2 = openaiAttempt.finish("ok");

    expect(rec2?.usage).toEqual({
      freshInputTokens: 200,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      totalInputTokens: 1_000,
      outputTokens: 250,
    });
    // (200*2 + 250*10 + 800*0.5) / 1e6 = (400 + 2500 + 400) / 1e6 = 0.0033
    expect(rec2?.costUsd).toBeCloseTo(0.0033, 9);

    const summary = ledger.getSummary();
    expect(summary.totalAttempts).toBe(2);
    expect(summary.costComplete).toBe(true);
    expect(summary.costStatus).toBe("complete");
    expect(summary.totalCostUsd).toBeCloseTo(0.011175 + 0.0033, 9);
    expect(summary.knownCostUsd).toBeCloseTo(0.011175 + 0.0033, 9);
  });

  it("applies request-level context tiers and never turns missing prices or usage into zero", () => {
    const ledger = new AttemptLedger({ priceLookup: testPriceLookup });

    // >200k input hits the second Anthropic tier.
    const highTier = ledger.startAttempt({
      phase: "execution",
      provider: "anthropic",
      model: "claude-sonnet",
      cachedInputReportedSeparately: true,
    });
    highTier.recordUsage({ inputTokens: 50_000, outputTokens: 1_000, cacheReadTokens: 200_000 });
    const highRec = highTier.finish("ok");
    // (50000*6 + 1000*22.5 + 200000*0.6) / 1e6 = (300000 + 22500 + 120000) / 1e6 = 0.4425
    expect(highRec?.costUsd).toBeCloseTo(0.4425, 9);

    // Unknown model: missing_price -> costUsd is strictly undefined (not 0).
    const unknownModel = ledger.startAttempt({
      phase: "execution",
      provider: "custom",
      model: "unpriced-model",
    });
    unknownModel.recordUsage({ inputTokens: 500, outputTokens: 100 });
    const unknownRec = unknownModel.finish("ok");
    expect(unknownRec?.costStatus).toBe("missing_price");
    expect(unknownRec?.costUsd).toBeUndefined();

    // Known model with cache write tokens but no cacheWritePerMillionUsd in price sheet -> missing_price.
    const missingCacheRate = ledger.startAttempt({
      phase: "execution",
      provider: "openai",
      model: "gpt-5",
    });
    missingCacheRate.recordUsage({ inputTokens: 500, outputTokens: 50, cacheWriteTokens: 100 });
    const missingCacheRec = missingCacheRate.finish("ok");
    expect(missingCacheRec?.costStatus).toBe("missing_price");
    expect(missingCacheRec?.costUsd).toBeUndefined();

    // Attempt with no provider usage events -> missing_usage, costUsd undefined.
    const noUsage = ledger.startAttempt({
      phase: "summary",
      provider: "anthropic",
      model: "claude-sonnet",
    });
    const noUsageRec = noUsage.finish("error");
    expect(noUsageRec?.usageSource).toBe("none");
    expect(noUsageRec?.costStatus).toBe("missing_usage");
    expect(noUsageRec?.costUsd).toBeUndefined();

    const summary = ledger.getSummary();
    expect(summary.totalAttempts).toBe(4);
    expect(summary.pricedAttempts).toBe(1);
    expect(summary.unpricedAttempts).toBe(3);
    expect(summary.missingPriceAttempts).toBe(2);
    expect(summary.missingUsageAttempts).toBe(1);
    expect(summary.costCoverage).toBe(0.25);
    expect(summary.costStatus).toBe("partial");
    expect(summary.costComplete).toBe(false);
    expect(summary.knownCostUsd).toBeCloseTo(0.4425, 9);
    expect(summary.totalCostUsd).toBeUndefined();

    // A ledger with ONLY unpriced attempts has both knownCostUsd and totalCostUsd undefined (never 0).
    const unpricedOnly = new AttemptLedger();
    const u = unpricedOnly.startAttempt({ phase: "execution", provider: "mock", model: "m" });
    u.recordUsage({ inputTokens: 10, outputTokens: 5 });
    u.finish("ok");
    const unpricedSummary = unpricedOnly.getSummary();
    expect(unpricedSummary.costStatus).toBe("unknown");
    expect(unpricedSummary.costComplete).toBe(false);
    expect(unpricedSummary.knownCostUsd).toBeUndefined();
    expect(unpricedSummary.totalCostUsd).toBeUndefined();

    // Explicitly priced $0 model (e.g. local Ollama) with provider usage IS priced at 0.
    const localLedger = new AttemptLedger({ priceLookup: testPriceLookup });
    const l = localLedger.startAttempt({ phase: "execution", provider: "ollama", model: "local-zero" });
    l.recordUsage({ inputTokens: 100, outputTokens: 40 });
    const lRec = l.finish("ok");
    expect(lRec?.costStatus).toBe("priced");
    expect(lRec?.costUsd).toBe(0);
    expect(localLedger.getSummary().costComplete).toBe(true);
    expect(localLedger.getSummary().totalCostUsd).toBe(0);
  });

  it("enforces bounded entry retention while keeping cumulative totals exact", () => {
    const ledger = new AttemptLedger({ maxEntries: 3, priceLookup: testPriceLookup });
    for (let i = 0; i < 5; i++) {
      const h = ledger.startAttempt({
        phase: "execution",
        provider: "openai",
        model: "gpt-5",
        agentId: i < 2 ? "old-agent" : "new-agent",
      });
      h.recordUsage({ inputTokens: 100, outputTokens: 10 });
      h.finish("ok");
    }

    expect(ledger.getEntries()).toHaveLength(3);
    const summary = ledger.getSummary();
    expect(summary.totalAttempts).toBe(5);
    expect(summary.retainedEntries).toBe(3);
    expect(summary.evictedEntries).toBe(2);
    expect(summary.usage.totalInputTokens).toBe(500);
    expect(summary.usage.outputTokens).toBe(50);
    expect(summary.truncated).toBe(false);

    const filtered = ledger.getSummary({ agentId: "new-agent" });
    expect(filtered.totalAttempts).toBe(3);
    expect(filtered.truncated).toBe(true);
  });

  it("deduplicates duplicate attemptIds so an attempt is never counted twice", () => {
    const ledger = new AttemptLedger();
    const first = ledger.startAttempt({ attemptId: "req-1", phase: "execution", provider: "mock", model: "m" });
    first.recordUsage({ inputTokens: 100, outputTokens: 20 });
    expect(first.finish("ok")).toBeDefined();

    const dup = ledger.startAttempt({ attemptId: "req-1", phase: "execution", provider: "mock", model: "m" });
    dup.recordUsage({ inputTokens: 100, outputTokens: 20 });
    expect(dup.finish("ok")).toBeUndefined();

    expect(ledger.getSummary().totalAttempts).toBe(1);
    expect(ledger.getSummary().usage.totalInputTokens).toBe(100);
  });

  it("exports pure normalization and pricing helpers safely on invalid inputs", () => {
    expect(normalizeAttemptUsage(
      { inputTokens: Number.NaN, outputTokens: -5, cacheReadTokens: Infinity, cacheWriteTokens: 10 },
      false,
    )).toEqual({
      freshInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 10,
      totalInputTokens: 10,
      outputTokens: 0,
    });

    expect(priceAttempt(
      { freshInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputTokens: 10, outputTokens: 5 },
      "provider",
      { priceVersion: "bad", tiers: [{ inputPerMillionUsd: -1, outputPerMillionUsd: 1 }] },
    )).toEqual({ costStatus: "missing_price", priceVersion: "bad" });
  });
});

describe("runAgentLoop attempt ledger integration", () => {
  it("records main-loop attempts, preserves existing usage events, and stores no raw content", async () => {
    const secretPrompt = "TOP_SECRET_USER_PROMPT_DO_NOT_LOG";
    const secretReply = "PRIVATE_MODEL_REPLY_TEXT";
    const ledger = new AttemptLedger({ priceLookup: testPriceLookup });
    const conversation = new ConversationState();
    conversation.addUserMessage(secretPrompt);

    const provider: LLMProvider = {
      name: "anthropic",
      reportsCachedInputSeparately: () => true,
      stream: () => (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "message_start" };
        yield { type: "usage", inputTokens: 400, outputTokens: 0, cacheReadTokens: 1_000, cacheWriteTokens: 100 };
        yield { type: "text_delta", text: secretReply };
        yield { type: "usage", inputTokens: 0, outputTokens: 50 };
        yield { type: "message_end", stopReason: "end_turn" };
      })(),
    };

    const events = await collectEvents(runAgentLoop({
      provider,
      conversation,
      toolRegistry: new ToolRegistry(),
      model: "claude-sonnet",
      systemPrompt: "SECRET_SYSTEM_INSTRUCTIONS",
      effort: "high",
      iterationsBudget: { remaining: 2, total: 2 },
      attemptLedger: ledger,
      optimizationPolicy: resolveOptimizationPolicy({ optimizationMode: "lean" }),
    }));

    // Existing usage events are preserved verbatim.
    expect(events.filter((e) => e.type === "usage")).toEqual([
      { type: "usage", inputTokens: 400, outputTokens: 0, cacheReadTokens: 1_000, cacheWriteTokens: 100 },
      { type: "usage", inputTokens: 0, outputTokens: 50, cacheReadTokens: undefined, cacheWriteTokens: undefined },
    ]);

    const entries = ledger.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      phase: "execution",
      provider: "anthropic",
      model: "claude-sonnet",
      effort: "high",
      optimizationMode: "lean",
      policyVersion: 1,
      outcome: "ok",
      usageSource: "provider",
      usageEventCount: 2,
      usage: {
        freshInputTokens: 400,
        cacheReadTokens: 1_000,
        cacheWriteTokens: 100,
        totalInputTokens: 1_500,
        outputTokens: 50,
      },
      costStatus: "priced",
    });

    const serialized = JSON.stringify({ entries, summary: ledger.getSummary() });
    expect(serialized).not.toContain(secretPrompt);
    expect(serialized).not.toContain(secretReply);
    expect(serialized).not.toContain("SECRET_SYSTEM_INSTRUCTIONS");
  });

  it("records retries, stream errors, aborts, timeouts, and early iterator breaks without leaking in-progress attempts", async () => {
    const transient = () => Object.assign(new Error("SENSITIVE_ERROR_PATH=/home/secret"), {
      status: 429,
      headers: { "retry-after": "0" },
    });

    // 1. Retry recovering on 2nd call
    const retryLedger = new AttemptLedger();
    let calls = 0;
    const retryInner: LLMProvider = {
      name: "openai",
      stream: async function* (): AsyncGenerator<StreamEvent> {
        calls++;
        yield { type: "usage", inputTokens: 200, outputTokens: 0 };
        if (calls === 1) throw transient();
        yield { type: "text_delta", text: "ok" };
        yield { type: "usage", inputTokens: 0, outputTokens: 15 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };
    const conv1 = new ConversationState();
    conv1.addUserMessage("hi");
    const retryEvents = await collectEvents(runAgentLoop({
      provider: new RetryProvider(retryInner, 2),
      conversation: conv1,
      toolRegistry: new ToolRegistry(),
      model: "gpt-5",
      iterationsBudget: { remaining: 2, total: 2 },
      attemptLedger: retryLedger,
    }));
    expect(retryEvents.at(-1)).toEqual({ type: "turn_complete" });
    expect(retryLedger.getEntries()).toHaveLength(2);
    expect(retryLedger.getEntries()[0]).toMatchObject({
      phase: "execution",
      outcome: "retry",
      usage: { totalInputTokens: 200, outputTokens: 0 },
    });
    expect(retryLedger.getEntries()[1]).toMatchObject({
      phase: "retry",
      originPhase: "execution",
      retryNumber: 1,
      outcome: "ok",
      usage: { totalInputTokens: 200, outputTokens: 15 },
    });
    expect(JSON.stringify(retryLedger.getEntries())).not.toContain("SENSITIVE_ERROR_PATH");

    // 2. Stream error event
    const errLedger = new AttemptLedger();
    const errConv = new ConversationState();
    errConv.addUserMessage("hi");
    await collectEvents(runAgentLoop({
      provider: {
        name: "openai",
        stream: async function* () {
          yield { type: "usage", inputTokens: 50, outputTokens: 0 };
          yield { type: "error", error: new Error("SECRET_ERR_DETAIL") };
        },
      },
      conversation: errConv,
      toolRegistry: new ToolRegistry(),
      model: "gpt-5",
      iterationsBudget: { remaining: 2, total: 2 },
      attemptLedger: errLedger,
    }));
    expect(errLedger.getEntries()).toHaveLength(1);
    expect(errLedger.getEntries()[0]).toMatchObject({
      phase: "execution",
      outcome: "error",
      usage: { totalInputTokens: 50, outputTokens: 0 },
    });
    expect(JSON.stringify(errLedger.getEntries())).not.toContain("SECRET_ERR_DETAIL");

    // 3. Abort mid-stream
    const abortLedger = new AttemptLedger();
    const abortController = new AbortController();
    const abortConv = new ConversationState();
    abortConv.addUserMessage("hi");
    await collectEvents(runAgentLoop({
      provider: {
        name: "openai",
        stream: async function* () {
          yield { type: "usage", inputTokens: 80, outputTokens: 5 };
          abortController.abort(new Error("user cancelled"));
          yield { type: "text_delta", text: "partial" };
        },
      },
      conversation: abortConv,
      toolRegistry: new ToolRegistry(),
      model: "gpt-5",
      iterationsBudget: { remaining: 2, total: 2 },
      signal: abortController.signal,
      attemptLedger: abortLedger,
    }));
    expect(abortLedger.getEntries()).toHaveLength(1);
    expect(abortLedger.getEntries()[0]).toMatchObject({
      phase: "execution",
      outcome: "abort",
      usage: { totalInputTokens: 80, outputTokens: 5 },
    });

    // 4. Early consumer break (generator.return) closes in-progress attempt cleanly
    const breakLedger = new AttemptLedger();
    const breakConv = new ConversationState();
    breakConv.addUserMessage("hi");
    for await (const event of runAgentLoop({
      provider: {
        name: "openai",
        stream: async function* () {
          yield { type: "usage", inputTokens: 30, outputTokens: 2 };
          yield { type: "text_delta", text: "hello" };
          yield { type: "message_end", stopReason: "end_turn" };
        },
      },
      conversation: breakConv,
      toolRegistry: new ToolRegistry(),
      model: "gpt-5",
      iterationsBudget: { remaining: 2, total: 2 },
      attemptLedger: breakLedger,
    })) {
      if (event.type === "streaming_text") break;
    }
    expect(breakLedger.getSummary().inProgressAttempts).toBe(0);
    expect(breakLedger.getEntries()).toHaveLength(1);
    expect(breakLedger.getEntries()[0]).toMatchObject({
      outcome: "abort",
      usage: { totalInputTokens: 30, outputTokens: 2 },
    });
  });

  it("records summary attempts (including failed and retried summaries) while preserving usage events", async () => {
    const ledger = new AttemptLedger({ priceLookup: testPriceLookup });
    const conversation = new ConversationState();
    conversation.setModel("claude-sonnet");
    conversation.setContextWindow(1_000);
    for (let i = 0; i < 10; i++) {
      if (i % 2 === 0) conversation.addUserMessage("context ".repeat(100));
      else conversation.addAssistantMessage([{ type: "text", text: "response ".repeat(100) }]);
    }

    let summaryCalls = 0;
    const provider: LLMProvider = {
      name: "anthropic",
      reportsCachedInputSeparately: () => true,
      stream: vi.fn((params: StreamParams) => (async function* (): AsyncGenerator<StreamEvent> {
        if (params.systemPrompt?.startsWith("Summarize this conversation")) {
          summaryCalls++;
          yield { type: "usage", inputTokens: 100, outputTokens: 0, cacheReadTokens: 7 };
          yield { type: "retry", message: "Retrying in 0s", delayMs: 0 };
          yield { type: "usage", inputTokens: 100, outputTokens: 9, cacheWriteTokens: 3 };
          throw new Error("summarizer disconnected");
        }
        yield { type: "text_delta", text: "done" };
        yield { type: "usage", inputTokens: 11, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 };
        yield { type: "message_end", stopReason: "end_turn" };
      })()),
    };

    const events = await collectEvents(runAgentLoop({
      provider,
      conversation,
      toolRegistry: new ToolRegistry(),
      model: "claude-sonnet",
      iterationsBudget: { remaining: 3, total: 3 },
      attemptLedger: ledger,
    }));

    expect(summaryCalls).toBe(1);
    expect(events.at(-1)).toEqual({ type: "turn_complete" });
    // Existing usage events still emitted identically.
    expect(events.filter((e) => e.type === "usage")).toEqual([
      { type: "usage", inputTokens: 200, outputTokens: 9, cacheReadTokens: 7, cacheWriteTokens: 3 },
      { type: "usage", inputTokens: 11, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 },
    ]);

    const entries = ledger.getEntries();
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      phase: "summary",
      outcome: "retry",
      usage: { freshInputTokens: 100, cacheReadTokens: 7, totalInputTokens: 107, outputTokens: 0 },
    });
    expect(entries[1]).toMatchObject({
      phase: "retry",
      originPhase: "summary",
      retryNumber: 1,
      outcome: "error",
      usage: { freshInputTokens: 100, cacheWriteTokens: 3, totalInputTokens: 103, outputTokens: 9 },
    });
    expect(entries[2]).toMatchObject({
      phase: "execution",
      outcome: "ok",
      usage: { freshInputTokens: 11, cacheReadTokens: 2, cacheWriteTokens: 1, totalInputTokens: 14, outputTokens: 4 },
    });

    const summary = ledger.getSummary();
    expect(summary.totalAttempts).toBe(3);
    expect(summary.byPhase.summary.attempts).toBe(1);
    expect(summary.byPhase.retry.attempts).toBe(1);
    expect(summary.byPhase.execution.attempts).toBe(1);
    expect(summary.costComplete).toBe(true);
  });

  it("shares one ledger across parent and child scopes without double-counting child aggregate usage", async () => {
    const rootLedger = new AttemptLedger({
      priceLookup: testPriceLookup,
      scope: { agentId: "main", defaultPhase: "execution" },
    });

    const childProvider: LLMProvider = {
      name: "openai",
      stream: async function* () {
        yield { type: "usage", inputTokens: 300, outputTokens: 40, cacheReadTokens: 100 };
        yield { type: "text_delta", text: "child result" };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const parentRegistry = new ToolRegistry();
    parentRegistry.register({
      schema: {
        name: "delegate_child",
        description: "Run a delegated child loop",
        inputSchema: { type: "object" },
        destructive: false,
      },
      execute: async () => {
        const childConv = new ConversationState();
        childConv.addUserMessage("child task");
        const childLedger = rootLedger.createScope({
          agentId: "child-1",
          parentId: "main",
          defaultPhase: "delegation",
        });
        await collectEvents(runAgentLoop({
          provider: childProvider,
          conversation: childConv,
          toolRegistry: new ToolRegistry(),
          model: "gpt-5",
          iterationsBudget: { remaining: 2, total: 2 },
          attemptLedger: childLedger,
        }));
        return { output: "child finished", isError: false };
      },
    });

    let parentCall = 0;
    const parentProvider: LLMProvider = {
      name: "openai",
      stream: async function* () {
        parentCall++;
        if (parentCall === 1) {
          yield { type: "tool_call_start", toolCallId: "tc-1", toolName: "delegate_child" };
          yield { type: "tool_call_delta", toolCallId: "tc-1", argsJson: "{}" };
          yield { type: "tool_call_end", toolCallId: "tc-1" };
          yield { type: "usage", inputTokens: 500, outputTokens: 20 };
          yield { type: "message_end", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "parent done" };
        yield { type: "usage", inputTokens: 600, outputTokens: 30 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const parentConv = new ConversationState();
    parentConv.addUserMessage("do delegated work");
    const events = await collectEvents(runAgentLoop({
      provider: parentProvider,
      conversation: parentConv,
      toolRegistry: parentRegistry,
      model: "gpt-5",
      permissionMode: "auto-accept",
      iterationsBudget: { remaining: 4, total: 4 },
      attemptLedger: rootLedger,
    }));

    expect(events.at(-1)).toEqual({ type: "turn_complete" });
    expect(rootLedger.getEntries()).toHaveLength(3);

    const parentSummary = rootLedger.getSummary({ agentId: "main" });
    const childSummary = rootLedger.getSummary({ agentId: "child-1" });
    const totalSummary = rootLedger.getSummary();

    expect(parentSummary.totalAttempts).toBe(2);
    expect(parentSummary.usage.totalInputTokens).toBe(1_100);
    expect(parentSummary.usage.outputTokens).toBe(50);

    expect(childSummary.totalAttempts).toBe(1);
    expect(childSummary.byPhase.delegation.attempts).toBe(1);
    expect(childSummary.usage).toEqual({
      freshInputTokens: 200,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      totalInputTokens: 300,
      outputTokens: 40,
    });

    // Total equals parent + child exactly once (no double-count of child aggregate).
    expect(totalSummary.totalAttempts).toBe(3);
    expect(totalSummary.usage.totalInputTokens).toBe(1_400);
    expect(totalSummary.usage.outputTokens).toBe(90);
    expect(totalSummary.totalCostUsd).toBeCloseTo(
      (parentSummary.totalCostUsd ?? 0) + (childSummary.totalCostUsd ?? 0),
      9,
    );
  });

  it("records verification reprompts as verification phase and skips synthetic initialToolCall", async () => {
    const ledger = new AttemptLedger();
    const registry = new ToolRegistry();
    registry.register({
      schema: { name: "edit_file", description: "edit", inputSchema: { type: "object" } },
      execute: async () => ({ output: "edited", isError: false }),
    });
    registry.register({
      schema: { name: "run_command", description: "cmd", inputSchema: { type: "object" } },
      execute: async () => ({ output: "ok", isError: false }),
    });

    let call = 0;
    const provider: LLMProvider = {
      name: "openai",
      stream: async function* () {
        call++;
        if (call === 1) {
          yield { type: "tool_call_start", toolCallId: "e1", toolName: "edit_file" };
          yield { type: "tool_call_delta", toolCallId: "e1", argsJson: "{}" };
          yield { type: "tool_call_end", toolCallId: "e1" };
          yield { type: "usage", inputTokens: 100, outputTokens: 10 };
          yield { type: "message_end", stopReason: "tool_use" };
          return;
        }
        if (call === 2) {
          // Attempts to finish without running verification -> triggers NEEDS_VERIFY_PROMPT.
          yield { type: "text_delta", text: "all done" };
          yield { type: "usage", inputTokens: 120, outputTokens: 10 };
          yield { type: "message_end", stopReason: "end_turn" };
          return;
        }
        if (call === 3) {
          // Verification reprompt turn runs command.
          yield { type: "tool_call_start", toolCallId: "c1", toolName: "run_command" };
          yield { type: "tool_call_delta", toolCallId: "c1", argsJson: "{}" };
          yield { type: "tool_call_end", toolCallId: "c1" };
          yield { type: "usage", inputTokens: 140, outputTokens: 10 };
          yield { type: "message_end", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "verified" };
        yield { type: "usage", inputTokens: 160, outputTokens: 10 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const conv = new ConversationState();
    conv.addUserMessage("edit and verify");
    await collectEvents(runAgentLoop({
      provider,
      conversation: conv,
      toolRegistry: registry,
      model: "gpt-5",
      permissionMode: "auto-accept",
      iterationsBudget: { remaining: 6, total: 6 },
      attemptLedger: ledger,
    }));

    expect(ledger.getEntries().map((e) => e.phase)).toEqual([
      "execution",
      "execution",
      "verification",
      "execution",
    ]);

    // Seeded initialToolCall produces no synthetic attempt before the real provider.stream call.
    const seededLedger = new AttemptLedger();
    const skillRegistry = new ToolRegistry();
    skillRegistry.register({
      schema: { name: "activate_skill", description: "skill", inputSchema: { type: "object" } },
      execute: async () => ({ output: "skill done", isError: false }),
    });
    const seededConv = new ConversationState();
    seededConv.addUserMessage("run skill");
    await collectEvents(runAgentLoop({
      provider: {
        name: "openai",
        stream: async function* () {
          yield { type: "text_delta", text: "after skill" };
          yield { type: "usage", inputTokens: 50, outputTokens: 5 };
          yield { type: "message_end", stopReason: "end_turn" };
        },
      },
      conversation: seededConv,
      toolRegistry: skillRegistry,
      model: "gpt-5",
      initialToolCall: { name: "activate_skill", input: { name: "demo" } },
      iterationsBudget: { remaining: 2, total: 2 },
      attemptLedger: seededLedger,
    }));
    expect(seededLedger.getEntries()).toHaveLength(1);
    expect(seededLedger.getEntries()[0]?.usage.totalInputTokens).toBe(50);
  });

  it.each([undefined, "all"])("records attempts and emits usage with AGAV_LEAN_DISABLE=%s", async disable => {
    vi.stubEnv("AGAV_LEAN_DISABLE", disable);
    const startAttempt = vi.spyOn(AttemptLedger.prototype, "startAttempt");
    try {
      const conv = new ConversationState();
      conv.addUserMessage("lean test");
      const events = await collectEvents(runAgentLoop({
        provider: {
          name: "openai",
          stream: async function* () {
            yield { type: "usage", inputTokens: 42, outputTokens: 8 };
            yield { type: "text_delta", text: "lean ok" };
            yield { type: "message_end", stopReason: "end_turn" };
          },
        },
        conversation: conv,
        toolRegistry: new ToolRegistry(),
        model: "gpt-5",
        iterationsBudget: { remaining: 2, total: 2 },
        optimizationPolicy: resolveOptimizationPolicy({ optimizationMode: "lean" }),
      }));

      expect(events.filter((e) => e.type === "usage")).toEqual([
        { type: "usage", inputTokens: 42, outputTokens: 8, cacheReadTokens: undefined, cacheWriteTokens: undefined },
      ]);
      expect(events.at(-1)).toEqual({ type: "turn_complete" });
      expect(startAttempt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ optimizationMode: "lean" }));
    } finally {
      startAttempt.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
