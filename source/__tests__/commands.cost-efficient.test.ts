import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttemptLedger, type ModelPricing, type PriceLookup } from "../agent/attempt-ledger.js";
import { resolveOptimizationPolicy, type OptimizationPolicy } from "../agent/optimization.js";
import { costEfficientCommand } from "../commands/cost-efficient.js";
import type { AttemptLedgerReport, CommandContext } from "../commands/types.js";
import type { AgavConfig } from "../config/config.js";
import type { SessionRecord } from "../config/history.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";

let tempRoot: string;
const startInteractiveSessionWorker = vi.hoisted(() => vi.fn());

vi.mock("../config/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/config.js")>(),
  getAgavDir: () => tempRoot,
}));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  refreshStableContext: async () => "",
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: (s: string) => s,
}));
vi.mock("../sessions/interactive.js", () => ({
  startInteractiveSessionWorker,
}));

import { useAgent } from "../hooks/use-agent.js";
import render from "../ink/render.js";

const TEST_PRICING: Record<string, ModelPricing> = {
  "anthropic:claude-sonnet": {
    priceVersion: "test-v1",
    tiers: [
      {
        inputPerMillionUsd: 3,
        outputPerMillionUsd: 15,
        cacheReadPerMillionUsd: 0.3,
        cacheWritePerMillionUsd: 3.75,
      },
    ],
  },
};
const testPriceLookup: PriceLookup = (provider, model) => TEST_PRICING[`${provider}:${model}`];

function makeCommandContext(overrides: Partial<CommandContext> = {}): CommandContext {
  const config: AgavConfig = {
    provider: "anthropic",
    model: "claude-sonnet",
    effort: "medium",
    maxTokens: 1000,
    maxIterations: 4,
    errorRetries: 0,
    permissionMode: "ask",
  };
  return {
    config,
    optimization: { active: resolveOptimizationPolicy({ optimizationMode: "lean" }) },
    getDebugState: () => ({
      tokenUsage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      loadedPlugins: [],
      mcpServers: [],
      mcpResources: 0,
      mcpPrompts: 0,
    }),
    setPickerActive: vi.fn(),
    ...overrides,
  } as unknown as CommandContext;
}

describe("/cost-efficient status formatting", () => {
  it("reports empty local Lean ledger honestly without fabricating $0 cost", async () => {
    const ledger = new AttemptLedger();
    const report: AttemptLedgerReport = {
      status: "available",
      scope: "local_lean_session",
      summary: ledger.getSummary(),
    };
    const result = await costEfficientCommand.execute("", makeCommandContext({
      getDebugState: () => ({
        tokenUsage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
        loadedPlugins: [],
        mcpServers: [],
        mcpResources: 0,
        mcpPrompts: 0,
        attemptLedger: report,
      }),
    }));

    expect(result.type).toBe("message");
    if (result.type !== "message") return;
    expect(result.text).toContain("Observed session usage: 500 input, 100 output tokens");
    expect(result.text).toContain("Local Lean attempts (this session, planner + execution): 0 recorded");
    expect(result.text).toContain("Estimated cost (local Lean attempts): unavailable (no local Lean attempts recorded)");
    expect(result.text).not.toContain("$0");
  });

  it("reports complete, partial, and unpriced ledgers honestly without treating missing prices as zero", async () => {
    // 1. Unknown pricing (all unpriced)
    const unpricedLedger = new AttemptLedger();
    const a1 = unpricedLedger.startAttempt({ phase: "planning", provider: "openai", model: "unpriced-m" });
    a1.recordUsage({ inputTokens: 400, outputTokens: 80, cacheReadTokens: 100 });
    a1.finish("ok");
    const a2 = unpricedLedger.startAttempt({ phase: "execution", provider: "openai", model: "unpriced-m" });
    a2.finish("error");

    const unpricedResult = await costEfficientCommand.execute("", makeCommandContext({
      getDebugState: () => ({
        tokenUsage: { inputTokens: 400, outputTokens: 80, cacheReadTokens: 100, cacheWriteTokens: 0 },
        loadedPlugins: [],
        mcpServers: [],
        mcpResources: 0,
        mcpPrompts: 0,
        attemptLedger: {
          status: "available",
          scope: "local_lean_session",
          summary: unpricedLedger.getSummary(),
        },
      }),
    }));
    expect(unpricedResult.type).toBe("message");
    if (unpricedResult.type === "message") {
      expect(unpricedResult.text).toContain("Local Lean attempts (this session, planner + execution): 2 (planning 1, execution 1)");
      expect(unpricedResult.text).toContain("400 input (300 fresh, 100 cache read, 0 cache write), 80 output tokens");
      expect(unpricedResult.text).toContain("Estimated cost (local Lean attempts): unavailable (0/2 priced; 1 missing price, 1 missing usage — missing prices are not treated as $0)");
    }

    // 2. Partial pricing
    const partialLedger = new AttemptLedger({ priceLookup: testPriceLookup });
    const p1 = partialLedger.startAttempt({
      phase: "execution",
      provider: "anthropic",
      model: "claude-sonnet",
      cachedInputReportedSeparately: true,
    });
    p1.recordUsage({ inputTokens: 1000, outputTokens: 200 });
    p1.finish("ok");
    const p2 = partialLedger.startAttempt({
      phase: "execution",
      provider: "openai",
      model: "unknown-model",
    });
    p2.recordUsage({ inputTokens: 500, outputTokens: 50 });
    p2.finish("ok");

    const partialResult = await costEfficientCommand.execute("", makeCommandContext({
      getDebugState: () => ({
        tokenUsage: { inputTokens: 1500, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 0 },
        loadedPlugins: [],
        mcpServers: [],
        mcpResources: 0,
        mcpPrompts: 0,
        attemptLedger: {
          status: "available",
          scope: "local_lean_session",
          summary: partialLedger.getSummary(),
        },
      }),
    }));
    expect(partialResult.type).toBe("message");
    if (partialResult.type === "message") {
      expect(partialResult.text).toContain("partial $0.0060 known (1/2 priced; 1 missing price — unpriced attempts excluded, not $0)");
    }

    // 3. Complete pricing
    const completeLedger = new AttemptLedger({ priceLookup: testPriceLookup });
    const c1 = completeLedger.startAttempt({
      phase: "execution",
      provider: "anthropic",
      model: "claude-sonnet",
      cachedInputReportedSeparately: true,
    });
    c1.recordUsage({ inputTokens: 1000, outputTokens: 200 });
    c1.finish("ok");

    const completeResult = await costEfficientCommand.execute("", makeCommandContext({
      getDebugState: () => ({
        tokenUsage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        loadedPlugins: [],
        mcpServers: [],
        mcpResources: 0,
        mcpPrompts: 0,
        attemptLedger: {
          status: "available",
          scope: "local_lean_session",
          summary: completeLedger.getSummary(),
        },
      }),
    }));
    expect(completeResult.type).toBe("message");
    if (completeResult.type === "message") {
      expect(completeResult.text).toContain("Estimated cost (local Lean attempts): $0.0060 (1/1 priced)");
    }
  });

  it("keeps worker stats explicitly unavailable on worker handoff or attached worker", async () => {
    const handoffResult = await costEfficientCommand.execute("", makeCommandContext({
      getDebugState: () => ({
        tokenUsage: { inputTokens: 900, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        loadedPlugins: [],
        mcpServers: [],
        mcpResources: 0,
        mcpPrompts: 0,
        attemptLedger: { status: "unavailable", reason: "worker_handoff" },
      }),
    }));
    expect(handoffResult.type).toBe("message");
    if (handoffResult.type === "message") {
      expect(handoffResult.text).toContain("Observed session usage: 900 input, 200 output tokens");
      expect(handoffResult.text).toContain("unavailable (background worker handoff; worker attempts are not tracked locally)");
      expect(handoffResult.text).toContain("Estimated cost (local Lean attempts): unavailable (worker execution not tracked locally)");
    }

    // Even if attemptLedger were available, isWorkerAttached() forces unavailable.
    const ledger = new AttemptLedger();
    const a = ledger.startAttempt({ phase: "planning", provider: "openai", model: "gpt-5" });
    a.recordUsage({ inputTokens: 100, outputTokens: 20 });
    a.finish("ok");
    const attachedResult = await costEfficientCommand.execute("", makeCommandContext({
      isWorkerAttached: () => true,
      getDebugState: () => ({
        tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        loadedPlugins: [],
        mcpServers: [],
        mcpResources: 0,
        mcpPrompts: 0,
        attemptLedger: { status: "available", scope: "local_lean_session", summary: ledger.getSummary() },
      }),
    }));
    expect(attachedResult.type).toBe("message");
    if (attachedResult.type === "message") {
      expect(attachedResult.text).toContain("unavailable (background worker handoff; worker attempts are not tracked locally)");
    }
  });
});

describe("useAgent AttemptLedger integration", () => {
  const mounts: ReturnType<typeof render>[] = [];
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  async function until(predicate: () => boolean | Promise<boolean>, flush: () => Promise<void>) {
    const deadline = Date.now() + 3000;
    do {
      await flush();
      if (await predicate()) return;
      await sleep(10);
    } while (Date.now() < deadline);
    throw new Error("Timed out waiting for useAgent state");
  }

  async function mountAgent(options: {
    provider: LLMProvider;
    config?: Partial<AgavConfig>;
    policy: () => OptimizationPolicy;
    initial?: SessionRecord;
  }) {
    const cfg: AgavConfig = {
      provider: "anthropic",
      model: "claude-sonnet",
      effort: "low",
      maxTokens: 1000,
      maxIterations: 3,
      errorRetries: 0,
      permissionMode: "ask",
      ...options.config,
    };
    const stdout = new EventEmitter() as NodeJS.WriteStream;
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
    let agent!: ReturnType<typeof useAgent>;
    function Harness() {
      agent = useAgent(
        options.provider,
        cfg,
        options.initial?.messages,
        options.initial?.id,
        options.initial?.tokenUsage,
        options.initial?.compacted,
        options.initial?.name,
        options.initial?.runtime,
        options.initial?.permissionMode,
        options.initial?.usageAttribution,
        undefined,
        { getOptimizationPolicy: options.policy },
      );
      return null;
    }
    const instance = render(createElement(Harness), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
    mounts.push(instance);
    const flush = () => instance.waitUntilRenderFlush();
    await flush();
    return {
      agent: () => agent,
      until: (predicate: () => boolean | Promise<boolean>) => until(predicate, flush),
      flush,
    };
  }

  beforeEach(async () => {
    vi.useRealTimers();
    startInteractiveSessionWorker.mockReset();
    tempRoot = await mkdtemp(join(tmpdir(), "agav-optimize-ledger-"));
  });

  afterEach(async () => {
    for (const instance of mounts.splice(0)) instance.unmount();
    vi.restoreAllMocks();
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("records Lean planner (with retry) and local execution attempts without altering baseline token totals", async () => {
    let streamCalls = 0;
    const provider: LLMProvider = {
      name: "anthropic",
      reportsCachedInputSeparately: () => true,
      stream: async function* (params): AsyncGenerator<StreamEvent> {
        streamCalls++;
        if (params.systemPrompt?.startsWith("You are a planning assistant.")) {
          yield { type: "usage", inputTokens: 100, outputTokens: 0, cacheReadTokens: 50 };
          yield { type: "retry", message: "Retrying in 0s", delayMs: 0 };
          yield { type: "text_delta", text: JSON.stringify({ goal: "Refactor module", steps: [{ id: 1, title: "Refactor", description: "Do it" }] }) };
          yield { type: "usage", inputTokens: 110, outputTokens: 40, cacheReadTokens: 50 };
          yield { type: "message_end", stopReason: "end_turn" };
          return;
        }
        yield { type: "text_delta", text: "Done refactoring." };
        yield { type: "usage", inputTokens: 200, outputTokens: 60, cacheReadTokens: 300, cacheWriteTokens: 25 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const { agent, until } = await mountAgent({
      provider,
      policy: () => resolveOptimizationPolicy({ optimizationMode: "lean" }),
    });

    // "refactor this module" triggers auto-planning + local execution.
    await agent().submit("refactor this module");
    await until(() => !agent().isLoading && streamCalls >= 2);

    // Baseline token totals match the exact sum of raw usage events.
    expect(agent().tokenUsage).toEqual({
      inputTokens: 410,
      outputTokens: 100,
      cacheReadTokens: 400,
      cacheWriteTokens: 25,
    });

    const report = agent().getAttemptLedgerReport();
    expect(report.status).toBe("available");
    if (report.status !== "available") return;
    expect(report.summary.totalAttempts).toBe(3);
    expect(report.summary.byPhase.planning.attempts).toBe(1);
    expect(report.summary.byPhase.retry.attempts).toBe(1);
    expect(report.summary.byPhase.execution.attempts).toBe(1);
    expect(report.summary.usage).toEqual({
      freshInputTokens: 410,
      cacheReadTokens: 400,
      cacheWriteTokens: 25,
      totalInputTokens: 835,
      outputTokens: 100,
    });
    expect(report.summary.costStatus).toBe("unknown");
    expect(report.summary.totalCostUsd).toBeUndefined();
    expect(report.summary.knownCostUsd).toBeUndefined();

    // Reset on clearMessages avoids stale session reports.
    agent().clearMessages();
    const afterClear = agent().getAttemptLedgerReport();
    expect(afterClear.status).toBe("available");
    if (afterClear.status === "available") {
      expect(afterClear.summary.totalAttempts).toBe(0);
    }
  });

  it("does not populate the ledger in baseline (unset) mode and preserves token totals", async () => {
    let calls = 0;
    const provider: LLMProvider = {
      name: "openai",
      stream: async function* (): AsyncGenerator<StreamEvent> {
        calls++;
        yield { type: "text_delta", text: "hello" };
        yield { type: "usage", inputTokens: 75, outputTokens: 15 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const { agent, until } = await mountAgent({
      provider,
      policy: () => resolveOptimizationPolicy({}),
    });

    await agent().submit("hello");
    await until(() => !agent().isLoading && calls === 1);

    expect(agent().tokenUsage).toEqual({
      inputTokens: 75,
      outputTokens: 15,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    const report = agent().getAttemptLedgerReport();
    expect(report.status).toBe("available");
    if (report.status === "available") {
      expect(report.summary.totalAttempts).toBe(0);
    }
  });

  it("resets on loadSession and activateSession and avoids stale writes from an aborted turn", async () => {
    let releaseFirst!: () => void;
    const firstTurnStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      unblockStream = resolve;
    });

    const provider: LLMProvider = {
      name: "openai",
      stream: async function* (params): AsyncGenerator<StreamEvent> {
        releaseFirst();
        yield { type: "usage", inputTokens: 50, outputTokens: 5 };
        await streamGate;
        if (params.signal?.aborted) return;
        yield { type: "text_delta", text: "late" };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const { agent } = await mountAgent({
      provider,
      policy: () => resolveOptimizationPolicy({ optimizationMode: "lean" }),
    });

    await agent().submit("hello");
    await firstTurnStarted;

    // Switch session mid-turn via activateSession; stale aborted attempt must not leak into new session.
    agent().activateSession("session-2", "Branch 2");
    unblockStream();
    await sleep(30);

    const afterActivate = agent().getAttemptLedgerReport();
    expect(afterActivate.status).toBe("available");
    if (afterActivate.status === "available") {
      expect(afterActivate.summary.totalAttempts).toBe(0);
      expect(afterActivate.summary.inProgressAttempts).toBe(0);
    }

    // Loading a saved session also starts with a clean local ledger.
    agent().loadSession({
      id: "saved-1",
      name: "Saved",
      title: "Saved",
      model: "claude-sonnet",
      provider: "anthropic",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
      tokenUsage: { inputTokens: 5000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const afterLoad = agent().getAttemptLedgerReport();
    expect(afterLoad.status).toBe("available");
    if (afterLoad.status === "available") {
      expect(afterLoad.summary.totalAttempts).toBe(0);
    }
  });

  it("marks worker stats unavailable on worker handoff and resets on session switch", async () => {
    startInteractiveSessionWorker.mockImplementation(async (_cfg, _conv, opts) => {
      const created = { id: "worker-sess-1", generation: "gen-1" };
      await opts?.onCreated?.(created);
      return created;
    });

    const provider: LLMProvider = {
      name: "openai",
      stream: async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: JSON.stringify({ goal: "Refactor", steps: [{ id: 1, title: "Step", description: "Work" }] }) };
        yield { type: "usage", inputTokens: 80, outputTokens: 20 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const { agent, until } = await mountAgent({
      provider,
      config: { backgroundJobsEnabled: true },
      policy: () => resolveOptimizationPolicy({ optimizationMode: "lean" }),
    });

    // Even though Lean planner runs locally before worker handoff, once handed off to worker
    // the report must explicitly mark worker stats unavailable.
    await agent().submit("refactor this module");
    await until(() => startInteractiveSessionWorker.mock.calls.length === 1 && agent().getAttemptLedgerReport().status === "unavailable");

    expect(agent().getAttemptLedgerReport()).toEqual({
      status: "unavailable",
      reason: "worker_handoff",
    });

    // Switching to a fresh local session resets worker handoff state.
    agent().clearMessages();
    const afterClear = agent().getAttemptLedgerReport();
    expect(afterClear.status).toBe("available");
    if (afterClear.status === "available") {
      expect(afterClear.summary.totalAttempts).toBe(0);
    }
  });
});
