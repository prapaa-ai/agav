import { EventEmitter } from "node:events";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";

const mockTools = vi.hoisted(() => ({
  execute: vi.fn<(name: string, input: Record<string, unknown>) => Promise<{ output: string; isError: boolean }>>(),
}));

vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session-1") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  refreshStableContext: async () => "",
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: () => "",
}));
vi.mock("../agent/planner.js", () => ({
  shouldAutoPlan: () => false, savePlan: vi.fn(), loadPlan: async () => null, clearPlan: vi.fn(async () => {}),
  isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {},
  formatPlanForPrompt: () => "", ensurePlanFile: async () => {},
}));
vi.mock("../tools/registry-factory.js", async () => {
  const { ToolRegistry } = await import("../tools/registry.js");
  const registry = new ToolRegistry();
  registry.registerBuiltin({
    schema: {
      name: "read_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    execute: (input) => mockTools.execute("read_file", input),
  });
  registry.registerBuiltin({
    schema: {
      name: "run_command",
      description: "run",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
    execute: (input) => mockTools.execute("run_command", input),
  });
  return { createToolRegistry: () => registry };
});

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function scripted(responses: ((params: StreamParams) => AsyncGenerator<StreamEvent>)[]): LLMProvider {
  return { name: "mock", stream: (params) => responses.shift()!(params) };
}

async function* toolCall(id: string, name: string, input: Record<string, unknown>): AsyncGenerator<StreamEvent> {
  yield { type: "tool_call_start", toolCallId: id, toolName: name };
  yield { type: "tool_call_delta", toolCallId: id, argsJson: JSON.stringify(input) };
  yield { type: "message_end", stopReason: "tool_use" };
}

async function* reply(text: string): AsyncGenerator<StreamEvent> {
  yield { type: "text_delta", text };
  yield { type: "message_end", stopReason: "end_turn" };
}

const T0 = Date.parse("2026-12-06T10:00:00.000Z");

async function mount(provider: LLMProvider, permissionMode: "ask" | "auto-accept" = "auto-accept") {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent!: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, {
      provider: "anthropic",
      model: "model-a",
      effort: "low",
      maxTokens: 1000,
      maxIterations: 5,
      errorRetries: 0,
      permissionMode,
      systemPrompt: "You are Agav.",
    });
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 1000; i++) {
      await instance.waitUntilRenderFlush();
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("Hook did not reach expected state");
  }
  await instance.waitUntilRenderFlush();
  return { instance, agent: () => agent, until };
}

describe("useAgent tool call duration tracking", () => {
  beforeEach(() => {
    mockTools.execute.mockReset();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("records duration on slow tool calls (>= 3s) and omits it on fast calls (< 3s)", async () => {
    const fastGate = gate<{ output: string; isError: boolean }>();
    const slowGate = gate<{ output: string; isError: boolean }>();
    mockTools.execute
      .mockImplementationOnce(() => fastGate.promise)
      .mockImplementationOnce(() => slowGate.promise);

    const ui = await mount(scripted([
      () => toolCall("c1", "read_file", { path: "a.ts" }),
      () => toolCall("c2", "read_file", { path: "b.ts" }),
      () => reply("done"),
    ]));

    try {
      const pendingTurn = ui.agent().submit("check files");
      await ui.until(() => mockTools.execute.mock.calls.length === 1);

      vi.setSystemTime(T0 + 1_200);
      fastGate.resolve({ output: "fast content", isError: false });

      await ui.until(() => mockTools.execute.mock.calls.length === 2);
      vi.setSystemTime(T0 + 1_200 + 112_000);
      slowGate.resolve({ output: "slow content", isError: false });

      await pendingTurn;
      await ui.until(() => !ui.agent().isLoading);

      const toolMessages = ui.agent().messages.filter((m) => m.role === "tool");
      expect(toolMessages).toHaveLength(2);
      expect(toolMessages[0]!.toolDurationMs).toBeUndefined();
      expect(toolMessages[1]!.toolDurationMs).toBe(112_000);
    } finally {
      ui.instance.unmount();
    }
  });

  it("excludes time spent waiting for tool confirmation from finished duration", async () => {
    const firstExec = gate<{ output: string; isError: boolean }>();
    const secondExec = gate<{ output: string; isError: boolean }>();
    mockTools.execute
      .mockImplementationOnce(() => firstExec.promise)
      .mockImplementationOnce(() => secondExec.promise);

    const ui = await mount(scripted([
      () => toolCall("c1", "run_command", { command: "echo fast" }),
      () => toolCall("c2", "run_command", { command: "npm test" }),
      () => reply("done"),
    ]), "ask");

    try {
      const pendingTurn = ui.agent().submit("run checks");

      // First call waits 60s for approval, then runs for 1s -> total active 1s (< 3s), omitted.
      await ui.until(() => ui.agent().pendingConfirmation !== null);
      vi.setSystemTime(T0 + 60_000);
      ui.agent().confirmTool("yes");

      await ui.until(() => mockTools.execute.mock.calls.length === 1);
      vi.setSystemTime(T0 + 61_000);
      firstExec.resolve({ output: "fast", isError: false });

      // Second call waits 45s for approval, then runs for 4.2s -> total active 4.2s (>= 3s), recorded as 4200ms.
      await ui.until(() => ui.agent().pendingConfirmation !== null);
      vi.setSystemTime(T0 + 61_000 + 45_000);
      ui.agent().confirmTool("yes");

      await ui.until(() => mockTools.execute.mock.calls.length === 2);
      vi.setSystemTime(T0 + 61_000 + 45_000 + 4_200);
      secondExec.resolve({ output: "passed", isError: false });

      await pendingTurn;
      await ui.until(() => !ui.agent().isLoading);

      const toolMessages = ui.agent().messages.filter((m) => m.role === "tool");
      expect(toolMessages).toHaveLength(2);
      expect(toolMessages[0]!.toolDurationMs).toBeUndefined();
      expect(toolMessages[1]!.toolDurationMs).toBe(4_200);
    } finally {
      ui.instance.unmount();
    }
  });
});
