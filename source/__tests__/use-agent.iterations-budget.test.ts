import { EventEmitter } from "node:events";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { messagesToDisplay, useAgent } from "../hooks/use-agent.js";
import type { LLMProvider } from "../providers/types.js";
import type { Plan } from "../agent/planner.js";
import { clearSteers, drainSteers } from "../commands/steer.js";
import { copyCommand } from "../commands/copy.js";
import { writeClipboard } from "../ink/termio/clipboard.js";

vi.mock("../ink/termio/clipboard.js", () => ({ writeClipboard: vi.fn() }));

const boundary = vi.hoisted(() => ({
  plan: null as Plan | null,
  budgets: [] as { remaining: number; total: number }[],
  allowances: [] as number[],
}));
// Observe budget identity while retaining the real loop's request/exhaustion behavior.
vi.mock("../agent/loop.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../agent/loop.js")>();
  return { ...original, runAgentLoop: async function* (params: Parameters<typeof original.runAgentLoop>[0]) {
    boundary.budgets.push(params.iterationsBudget!);
    boundary.allowances.push(params.iterationsBudget!.remaining);
    yield* original.runAgentLoop(params);
  } };
});
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(async () => {}), loadPlan: async () => boundary.plan, clearPlan: vi.fn(async () => {}), isPlanActive: (plan: Plan | null) => !!plan, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

async function mount(complete = false, maxIterations = 1) {
  const stream = vi.fn(async function* () {
    if (complete) yield { type: "text_delta" as const, text: "done" };
    else {
      yield { type: "tool_call_start" as const, toolCallId: "call", toolName: "noop" };
      yield { type: "tool_call_delta" as const, toolCallId: "call", argsJson: "{}" };
    }
  });
  const provider: LLMProvider = { name: "mock", stream };
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent!: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations, errorRetries: 1, permissionMode: "auto-accept" });
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  await instance.waitUntilRenderFlush();
  agent.toolRegistry.register({ schema: { name: "noop", description: "No-op", inputSchema: { type: "object", properties: {} } }, execute: async () => ({ output: "ok", isError: false }) });
  return { instance, stream, agent: () => agent };
}

describe("useAgent per-submission iteration budget", () => {
  beforeEach(() => {
    boundary.plan = null;
    boundary.budgets = [];
    boundary.allowances = [];
  });

  it.each([undefined, "! printf done", "custom display label", ""])("resets an exhausted allowance for a new submission labelled %j", async (label) => {
    const ui = await mount();
    try {
      expect(await ui.agent().submit("first prompt")).toBe(true);
      await vi.waitFor(() => expect(ui.agent().messages.map(message => message.content).join("\n")).toContain("maximum iterations"));
      expect(ui.stream).toHaveBeenCalledTimes(1);
      expect(ui.agent().iterationsBudget?.remaining).toBe(0);
      expect(ui.agent().messages.filter(message => message.content.includes("raise maxIterations"))).toHaveLength(1);
      expect(JSON.stringify(ui.agent().conversation.getMessages())).not.toContain("Stopped at the");
      expect(await ui.agent().submit("new prompt or shell output", undefined, label)).toBe(true);
      await vi.waitFor(() => expect(boundary.allowances).toHaveLength(2));
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
      expect(ui.stream).toHaveBeenCalledTimes(2);
      expect(boundary.allowances).toEqual([1, 1]);
      expect(boundary.budgets[1]).not.toBe(boundary.budgets[0]);
    } finally { ui.instance.unmount(); }
  });

  it("refreshes the exhausted allowance for independent user prompts", async () => {
    const ui = await mount(true);
    try {
      for (const count of [1, 2]) {
        expect(await ui.agent().submit("inspect")).toBe(true);
        await vi.waitFor(() => expect(ui.stream).toHaveBeenCalledTimes(count));
        await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
        expect(ui.agent().iterationsBudget).toEqual({ remaining: 0, total: 1 });
      }
      expect(boundary.allowances).toEqual([1, 1]);
      expect(boundary.budgets[1]).not.toBe(boundary.budgets[0]);
    } finally { ui.instance.unmount(); }
  });

  it("appends a named acknowledgement when a running subagent receives a steer", async () => {
    clearSteers();
    const ui = await mount(false, 3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = vi.fn();
    ui.agent().toolRegistry.register({
      schema: { name: "noop", description: "Gated", inputSchema: { type: "object", properties: {} } },
      execute: async () => { entered(); await gate; return { output: "ok", isError: false }; },
    });
    const child = ui.agent().toolRegistry.execute("subagent", { title: "Inspect parser", task: "inspect parser" });
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
      ui.agent().addDisplayMessage({ id: "submission", role: "system", content: "Steer submitted" });
      await vi.waitFor(() => expect(ui.agent().subagentStates).toHaveLength(1));
      await ui.agent().steer("focus on boundaries", ui.agent().subagentStates[0]!.id);
      release();
      await child;
      await vi.waitFor(() => expect(ui.agent().messages.some(message => message.content === 'Delivered 1 steer to subagent "Inspect parser".')).toBe(true));
      ui.agent().addDisplayMessage({ id: "later", role: "assistant", content: "Later progress" });
      await vi.waitFor(() => expect(ui.agent().messages.at(-1)?.id).toBe("later"));
      expect(ui.agent().messages.map(message => message.content)).toEqual([
        "Steer submitted", 'Delivered 1 steer to subagent "Inspect parser".', "Later progress",
      ]);
      expect(drainSteers()).toEqual([]);
    } finally { release(); await child; clearSteers(); ui.instance.unmount(); }
  });

  it("updates the plan at its original timeline position and removes it on clear", async () => {
    const ui = await mount(true);
    try {
      boundary.plan = { goal: "Ship feature", createdAt: "2026-01-01", currentStep: 0, steps: [{ id: 1, title: "Inspect", description: "inspect", status: "pending" }] };
      ui.agent().refreshPlan();
      await vi.waitFor(() => expect(ui.agent().messages.filter(message => message.plan)).toHaveLength(1));
      const anchor = ui.agent().messages.find(message => message.plan)!;
      ui.agent().addDisplayMessage({ id: "later-progress", role: "assistant", content: "Later progress" });
      boundary.plan = { ...boundary.plan, steps: [{ ...boundary.plan.steps[0]!, status: "in_progress" }] };
      ui.agent().refreshPlan();
      await vi.waitFor(() => expect(ui.agent().messages.find(message => message.plan)?.plan?.steps[0]?.status).toBe("in_progress"));
      expect(ui.agent().messages.map(message => message.id)).toEqual([anchor.id, "later-progress"]);
      boundary.plan = null;
      ui.agent().refreshPlan();
      await vi.waitFor(() => expect(ui.agent().messages.map(message => message.id)).toEqual(["later-progress"]));
    } finally { ui.instance.unmount(); }
  });

  it("replaces the plan on session activation without retaining the previous panel", async () => {
    const ui = await mount(true);
    try {
      boundary.plan = { goal: "First plan", createdAt: "2026-01-01", currentStep: 0, steps: [{ id: 1, title: "Inspect", description: "inspect", status: "pending" }] };
      ui.agent().refreshPlan();
      await vi.waitFor(() => expect(ui.agent().messages.filter(message => message.plan)).toHaveLength(1));
      boundary.plan = { ...boundary.plan, goal: "Second plan", createdAt: "2026-01-02" };
      ui.agent().activateSession("second-session");
      await vi.waitFor(() => expect(ui.agent().activePlan?.goal).toBe("Second plan"));
      expect(ui.agent().messages.filter(message => message.plan).map(message => message.plan?.goal)).toEqual(["Second plan"]);
      ui.agent().clearMessages();
      await vi.waitFor(() => expect(ui.agent().messages).toEqual([]));
      expect(ui.agent().activePlan).toBeNull();
    } finally { ui.instance.unmount(); }
  });

  it("retains allowance through the automatic plan continuation scheduler", async () => {
    boundary.plan = { goal: "inspect", createdAt: new Date().toISOString(), currentStep: 1, steps: [{ id: 1, title: "Inspect", description: "inspect", status: "pending" }] };
    const ui = await mount(true, 2);
    try {
      expect(await ui.agent().submit("inspect")).toBe(true);
      await vi.waitFor(() => expect(ui.stream).toHaveBeenCalledTimes(2));
      // The continuation reuses the budget and ends on its last step, so it gets the notice
      // and no further continuation is started on the exhausted budget.
      await vi.waitFor(() => expect(ui.agent().messages.some(message => message.content.startsWith("Stopped at the 2-step limit."))).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(ui.agent().iterationsBudget).toEqual({ remaining: 0, total: 2 });
      expect(ui.stream).toHaveBeenCalledTimes(2);
      expect(ui.agent().messages.filter(message => message.role === "user").length).toBeGreaterThan(1);
      expect(ui.agent().messages.some(message => message.content.includes("maximum iterations"))).toBe(false);
      expect(boundary.allowances).toEqual([2, 1]);
      expect(boundary.budgets.every(budget => budget === boundary.budgets[0])).toBe(true);
    } finally { ui.instance.unmount(); }
  });

  it("does not count automatic plan continuations as user prompts", async () => {
    boundary.plan = { goal: "inspect", createdAt: new Date().toISOString(), currentStep: 1, steps: [{ id: 1, title: "Inspect", description: "inspect", status: "pending" }] };
    const ui = await mount(true, 2);
    try {
      const prompt = "Do Step 1 carefully, please";
      expect(await ui.agent().submit(prompt)).toBe(true);
      await vi.waitFor(() => expect(ui.agent().messages.some(message => message.content.startsWith("Stopped at the 2-step limit."))).toBe(true));
      const recorded = JSON.parse(JSON.stringify(ui.agent().conversation.getMessages()));
      const continuation = recorded.find((message: any) => message.sourceText?.startsWith("Do Step 1 only:"));
      expect(continuation.autoContinuation).toBe(true);
      expect(continuation.internal).toBeUndefined();
      expect(continuation.content[0].text).toContain("Do Step 1 only:");
      expect(ui.agent().messages.some(message => message.content === "▸ Plan step 1")).toBe(true);
      // Rebuilding the transcript (resume, reattach, refresh) keeps the marker.
      expect(messagesToDisplay(recorded).some(message => message.role === "user" && message.content === "▸ Plan step 1")).toBe(true);
      const context = { conversation: { getMessages: () => recorded } } as any;
      await copyCommand.execute("prompt", context);
      expect(writeClipboard).toHaveBeenCalledWith(process.stdout, prompt);
      expect((await copyCommand.execute("prompt 2", context) as any).text).toContain("only 1 user prompt");
    } finally { ui.instance.unmount(); }
  });

  it("shows the step-limit notice once and does not continue the plan on an exhausted budget", async () => {
    boundary.plan = { goal: "work", createdAt: new Date().toISOString(), currentStep: 0, steps: [{ id: 1, title: "Work", description: "work", status: "pending" }] };
    const ui = await mount(false, 2);
    let call = 0;
    ui.stream.mockImplementation(async function* () {
      call++;
      if (call === 1) {
        yield { type: "tool_call_start" as const, toolCallId: "c1", toolName: "noop" };
        yield { type: "tool_call_delta" as const, toolCallId: "c1", argsJson: "{}" };
      } else yield { type: "text_delta" as const, text: "summary" };
    });
    try {
      expect(await ui.agent().submit("start")).toBe(true);
      await vi.waitFor(() => expect(ui.agent().messages.some(message => message.content.startsWith("Stopped at the 2-step limit."))).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 150));
      const contents = ui.agent().messages.map(message => message.content);
      expect(contents.filter(content => content.includes("Stopped at the 2-step limit."))).toHaveLength(1);
      expect(contents.some(content => content.startsWith("▸ Plan step"))).toBe(false);
      expect(contents.some(content => content.includes("maximum iterations"))).toBe(false);
      expect(ui.stream).toHaveBeenCalledTimes(2);
      expect(boundary.allowances).toEqual([2]);
    } finally { ui.instance.unmount(); }
  });

  it("retains the original allowance for planned-work auto-continuations", async () => {
    boundary.plan = { goal: "Finish work", createdAt: "2026-01-01", currentStep: 0, steps: [{ id: 1, title: "Work", description: "Work", status: "pending" }] };
    const ui = await mount(true);
    try {
      // Even the first submission may have a presentation label.
      expect(await ui.agent().submit("start work", undefined, "custom label")).toBe(true);
      await vi.waitFor(() => expect(ui.agent().messages.some(message => message.content.includes("maximum iterations"))).toBe(true));
      expect(ui.stream).toHaveBeenCalledTimes(1);
      expect(boundary.allowances).toEqual([1, 0]);
      expect(boundary.budgets[1]).toBe(boundary.budgets[0]);
      expect(ui.agent().iterationsBudget).toBe(boundary.budgets[0]);
      expect(ui.agent().messages.some(message => message.content === "▸ Plan step 1")).toBe(true);
    } finally { ui.instance.unmount(); }
  });
});
