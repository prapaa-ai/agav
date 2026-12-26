import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOptimizationPolicy, type OptimizationPolicy } from "../agent/optimization.js";
import { loadPlan, savePlan, setPlanScope, type Plan } from "../agent/planner.js";
import type { AgavConfig } from "../config/config.js";
import type { SessionRecord } from "../config/history.js";
import type { LLMProvider, Message, StreamEvent } from "../providers/types.js";

let tempAgavDir: string;

vi.mock("../config/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/config.js")>(),
  getAgavDir: () => tempAgavDir,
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

import { useAgent } from "../hooks/use-agent.js";
import render from "../ink/render.js";

function makePlan(goal: string): Plan {
  return {
    goal,
    createdAt: "2026-01-01T00:00:00.000Z",
    currentStep: 0,
    steps: [
      { id: 1, title: "Step one", description: "First step", status: "pending" },
      { id: 2, title: "Step two", description: "Second step", status: "pending" },
    ],
  };
}

function lastUserText(messages: Message[]): string {
  const userMessages = messages.filter((m) => m.role === "user");
  const last = userMessages[userMessages.length - 1];
  if (!last) return "";
  return last.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function makeExistingSession(id: string): SessionRecord {
  return {
    id,
    name: "Existing",
    title: "Existing",
    model: "claude-sonnet",
    provider: "anthropic",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    messages: [
      { role: "user", content: [{ type: "text", text: "Earlier turn" }] },
      { role: "assistant", content: [{ type: "text", text: "Earlier reply" }] },
    ],
  };
}

describe("useAgent C05 active plan relevance", () => {
  const mounts: ReturnType<typeof render>[] = [];
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  let originalCwd: string;
  let workspaceDir: string;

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
    policy: () => OptimizationPolicy;
    initial?: SessionRecord;
  }) {
    const cfg: AgavConfig = {
      provider: "anthropic",
      model: "claude-sonnet",
      effort: "low",
      maxTokens: 1000,
      maxIterations: 2,
      errorRetries: 0,
      permissionMode: "auto-accept",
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
    };
  }

  beforeEach(async () => {
    vi.useRealTimers();
    originalCwd = process.cwd();
    workspaceDir = await realpath(await mkdtemp(join(tmpdir(), "agav-plan-rel-ws-")));
    tempAgavDir = await realpath(await mkdtemp(join(tmpdir(), "agav-plan-rel-home-")));
    process.chdir(workspaceDir);
    setPlanScope(null);
  });

  afterEach(async () => {
    for (const instance of mounts.splice(0)) instance.unmount();
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    setPlanScope(null);
    await rm(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    await rm(tempAgavDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("Lean: explicit plan request for a new goal mid-conversation creates a new plan instead of carrying an unrelated plan", async () => {
    const session = makeExistingSession("sess-lean-new-goal");
    setPlanScope(session.id);
    await savePlan(makePlan("Migrate the database"));

    let plannerCalls = 0;
    const executionPrompts: string[] = [];
    const provider: LLMProvider = {
      name: "anthropic",
      stream: async function* (params): AsyncGenerator<StreamEvent> {
        if (params.systemPrompt?.startsWith("You are a planning assistant.")) {
          plannerCalls++;
          yield {
            type: "text_delta",
            text: JSON.stringify({
              goal: "Add a health check endpoint",
              steps: [{ id: 1, title: "Add route", description: "Add /healthz" }],
            }),
          };
          yield { type: "usage", inputTokens: 40, outputTokens: 20 };
          yield { type: "message_end", stopReason: "end_turn" };
          return;
        }
        executionPrompts.push(lastUserText(params.messages));
        yield { type: "text_delta", text: "Created /healthz." };
        yield { type: "usage", inputTokens: 50, outputTokens: 10 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const { agent, until } = await mountAgent({
      provider,
      initial: session,
      policy: () => resolveOptimizationPolicy({ optimizationMode: "lean" }),
    });

    await agent().submit("plan: add a health check endpoint");
    await until(() => !agent().isLoading && executionPrompts.length >= 1);

    expect(plannerCalls).toBe(1);
    expect(executionPrompts[0]).toContain("ACTIVE PLAN: Add a health check endpoint");
    expect(executionPrompts[0]).not.toContain("ACTIVE PLAN: Migrate the database");
    expect((await loadPlan())?.goal).toBe("Add a health check endpoint");

    // Prior AttemptLedger tracking remains intact for the planning + execution calls.
    const report = agent().getAttemptLedgerReport();
    expect(report.status).toBe("available");
    if (report.status === "available") {
      expect(report.summary.byPhase.planning.attempts).toBe(1);
      expect(report.summary.byPhase.execution.attempts).toBeGreaterThanOrEqual(1);
    }
  });

  it("Lean: reuses an active plan without regenerating on exact same goal or explicit continuation", async () => {
    const session = makeExistingSession("sess-lean-reuse");
    setPlanScope(session.id);
    await savePlan(makePlan("Migrate the database"));

    let plannerCalls = 0;
    const executionPrompts: string[] = [];
    const provider: LLMProvider = {
      name: "anthropic",
      stream: async function* (params): AsyncGenerator<StreamEvent> {
        if (params.systemPrompt?.startsWith("You are a planning assistant.")) {
          plannerCalls++;
          yield { type: "text_delta", text: JSON.stringify({ goal: "Regenerated", steps: [{ id: 1, title: "X", description: "X" }] }) };
          yield { type: "message_end", stopReason: "end_turn" };
          return;
        }
        executionPrompts.push(lastUserText(params.messages));
        yield { type: "text_delta", text: "Working on step." };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    // Exact same goal on a fresh conversation still reuses the active plan instead of regenerating.
    const freshSession: SessionRecord = { ...session, messages: [] };
    const { agent, until } = await mountAgent({
      provider,
      initial: freshSession,
      policy: () => resolveOptimizationPolicy({ optimizationMode: "lean" }),
    });

    await agent().submit("plan: migrate the database");
    await until(() => !agent().isLoading && executionPrompts.length >= 1);

    expect(plannerCalls).toBe(0);
    expect(executionPrompts[0]).toContain("ACTIVE PLAN: Migrate the database");

    // Explicit continuation also reuses without planning calls.
    const countBefore = executionPrompts.length;
    await agent().submit("continue");
    await until(() => !agent().isLoading && executionPrompts.length > countBefore);

    expect(plannerCalls).toBe(0);
    expect(executionPrompts[countBefore]).toContain("ACTIVE PLAN: Migrate the database");
  });

  it("Lean: explicit opt-out and narrow lookup bypass do not create, inject, or auto-continue an active plan", async () => {
    const session = makeExistingSession("sess-lean-bypass");
    setPlanScope(session.id);
    await savePlan(makePlan("Migrate the database"));

    let plannerCalls = 0;
    const executionPrompts: string[] = [];
    const provider: LLMProvider = {
      name: "anthropic",
      stream: async function* (params): AsyncGenerator<StreamEvent> {
        if (params.systemPrompt?.startsWith("You are a planning assistant.")) {
          plannerCalls++;
          yield { type: "text_delta", text: "{}" };
          yield { type: "message_end", stopReason: "end_turn" };
          return;
        }
        executionPrompts.push(lastUserText(params.messages));
        yield { type: "text_delta", text: "Answered." };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const { agent, until } = await mountAgent({
      provider,
      initial: session,
      policy: () => resolveOptimizationPolicy({ optimizationMode: "lean" }),
    });

    await agent().submit("Where is migrate defined?");
    await until(() => !agent().isLoading && executionPrompts.length === 1);
    await sleep(160); // wait past the 100ms auto-continue timer
    expect(executionPrompts.length).toBe(1);
    expect(executionPrompts[0]).not.toContain("ACTIVE PLAN:");

    await agent().submit("refactor the code, no plan");
    await until(() => !agent().isLoading && executionPrompts.length === 2);
    await sleep(160);
    expect(executionPrompts.length).toBe(2);
    expect(executionPrompts[1]).not.toContain("ACTIVE PLAN:");
    expect(plannerCalls).toBe(0);
  });

  it("keeps baseline behavior for mid-conversation plan requests outside Lean or with planning disabled", async () => {
    const policies: OptimizationPolicy[] = [
      resolveOptimizationPolicy({}),
      { version: 1, mode: "lean", source: "session", disabledLeanFeatures: ["planning"] },
    ];
    for (const policy of policies) {
      const session = makeExistingSession(`sess-${policy.mode ?? "unset"}`);
      setPlanScope(session.id);
      await savePlan(makePlan("Migrate the database"));

      let plannerCalls = 0;
      const executionPrompts: string[] = [];
      const provider: LLMProvider = {
        name: "anthropic",
        stream: async function* (params): AsyncGenerator<StreamEvent> {
          if (params.systemPrompt?.startsWith("You are a planning assistant.")) {
            plannerCalls++;
            yield { type: "text_delta", text: JSON.stringify({ goal: "New", steps: [{ id: 1, title: "X", description: "X" }] }) };
            yield { type: "message_end", stopReason: "end_turn" };
            return;
          }
          executionPrompts.push(lastUserText(params.messages));
          yield { type: "text_delta", text: "Done." };
          yield { type: "message_end", stopReason: "end_turn" };
        },
      };

      const { agent, until } = await mountAgent({
        provider,
        initial: session,
        policy: () => policy,
      });

      await agent().submit("plan: add a health check endpoint");
      await until(() => !agent().isLoading && executionPrompts.length >= 1);

      // The baseline does not supersede an existing plan mid-conversation.
      expect(plannerCalls).toBe(0);
      expect(executionPrompts[0]).toContain("ACTIVE PLAN: Migrate the database");
    }
  });
});
