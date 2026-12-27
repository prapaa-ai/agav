import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";

// Isolate session side effects; drive the real hook and agent loop.
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session-1") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  refreshStableContext: async () => "",
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: () => "",
}));
vi.mock("../agent/planner.js", () => ({
  shouldAutoPlan: () => false,
  savePlan: vi.fn(),
  loadPlan: async () => null,
  clearPlan: vi.fn(async () => {}),
  isPlanActive: () => false,
  setPlanScope: vi.fn(),
  adoptPlanScope: vi.fn(),
  prunePlans: async () => {},
  formatPlanForPrompt: () => "",
  ensurePlanFile: async () => {},
}));

function scripted(responses: ((params: StreamParams) => AsyncGenerator<StreamEvent>)[]): LLMProvider {
  return { name: "mock", stream: (params) => responses.shift()!(params) };
}

function mount(provider: LLMProvider) {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, {
      provider: "anthropic",
      model: "model-a",
      effort: "low",
      maxTokens: 1000,
      maxIterations: 5,
      errorRetries: 0,
      permissionMode: "auto-accept",
      systemPrompt: "You are Agav.",
    });
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  return { instance, agent: () => agent! };
}

describe("useAgent live tool output", () => {
  it("keeps the finished subagent title and input without leaking them to a reused call id", async () => {
    let release!: () => void;
    const firstResult = new Promise<void>((resolve) => { release = resolve; });
    const input = { title: "Review files", task: "check changes" };
    const ui = mount(scripted([
      async function* () {
        yield { type: "tool_call_start", toolCallId: "same", toolName: "subagent" };
        yield { type: "tool_call_delta", toolCallId: "same", argsJson: JSON.stringify(input) };
        yield { type: "message_end", stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "tool_call_start", toolCallId: "same", toolName: "subagent" };
        yield { type: "message_end", stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "text_delta", text: "Done" };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    ]));
    try {
      await ui.instance.waitUntilRenderFlush();
      ui.agent().toolRegistry.registerBuiltin({
        schema: { name: "subagent", description: "delegate", inputSchema: { type: "object", properties: {} } },
        execute: async () => {
          await firstResult;
          return { output: "finished", isError: false };
        },
      });
      await ui.agent().submit("review");
      await vi.waitFor(() => expect(ui.agent().toolCalls[0]?.input).toEqual(input));
      release();
      await vi.waitFor(() => {
        const rows = ui.agent().messages.filter((m) => m.role === "tool");
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({ toolDisplayName: input.title, toolInput: input });
        expect(rows[1]?.toolDisplayName).toBeUndefined();
        expect(rows[1]?.toolInput).toBeUndefined();
      });
    } finally {
      release();
      ui.instance.unmount();
    }
  });

  it("tracks latestOutput while run_command runs and keeps the finished transcript unchanged", async () => {
    let releaseCommand!: () => void;
    const commandGate = new Promise<void>((resolve) => { releaseCommand = resolve; });

    const provider = scripted([
      async function* () {
        yield { type: "tool_call_start", toolCallId: "sh-1", toolName: "run_command" };
        yield { type: "tool_call_delta", toolCallId: "sh-1", argsJson: JSON.stringify({ command: "npm test" }) };
        yield { type: "message_end", stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "text_delta", text: "Tests passed." };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    ]);

    const ui = mount(provider);
    try {
      await ui.instance.waitUntilRenderFlush();
      let emitLine!: (line: string) => void;
      ui.agent().toolRegistry.registerBuiltin({
        schema: { name: "run_command", description: "run", inputSchema: { type: "object", properties: {} } },
        execute: async (_input, context) => {
          emitLine = (line: string) => context?.onOutput?.(line);
          emitLine("running suite 1...");
          await commandGate;
          return { output: "final output", isError: false };
        },
      });

      await ui.agent().submit("run tests");

      await vi.waitFor(() => {
        expect(ui.agent().toolCalls).toHaveLength(1);
        expect(ui.agent().toolCalls[0]).toMatchObject({
          toolCallId: "sh-1",
          toolName: "run_command",
          status: "running",
          latestOutput: "running suite 1...",
        });
      });

      emitLine("running suite 2...");
      await vi.waitFor(() => {
        expect(ui.agent().toolCalls[0]?.latestOutput).toBe("running suite 2...");
      });

      releaseCommand();
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false), { timeout: 8000 });
      await ui.instance.waitUntilRenderFlush();

      expect(ui.agent().toolCalls).toEqual([]);
      const toolMessage = ui.agent().messages.find((m) => m.role === "tool");
      expect(toolMessage?.content).toBe("final output");
    } finally {
      releaseCommand();
      ui.instance.unmount();
    }
  }, 10000);

  it("does not keep a finished call's row once the transcript shows its result", async () => {
    let releaseReply!: () => void;
    const replyGate = new Promise<void>((resolve) => { releaseReply = resolve; });
    const provider = scripted([
      async function* () {
        yield { type: "tool_call_start", toolCallId: "sh-1", toolName: "run_command" };
        yield { type: "tool_call_delta", toolCallId: "sh-1", argsJson: JSON.stringify({ command: "npm test" }) };
        yield { type: "message_end", stopReason: "tool_use" };
      },
      async function* () {
        yield { type: "text_delta", text: "Looking at the results" };
        await replyGate;
        yield { type: "message_end", stopReason: "end_turn" };
      },
    ]);

    const ui = mount(provider);
    try {
      await ui.instance.waitUntilRenderFlush();
      ui.agent().toolRegistry.registerBuiltin({
        schema: { name: "run_command", description: "run", inputSchema: { type: "object", properties: {} } },
        execute: async () => ({ output: "final output", isError: false }),
      });
      await ui.agent().submit("run tests");

      // While the next response streams, the result is in the transcript and nowhere else.
      await vi.waitFor(() => expect(ui.agent().streamingText).toContain("Looking at the results"));
      expect(ui.agent().messages.filter((m) => m.role === "tool").map((m) => m.content)).toEqual(["final output"]);
      expect(ui.agent().toolCalls).toEqual([]);
    } finally {
      releaseReply();
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false), { timeout: 8000 });
      ui.instance.unmount();
    }
  }, 10000);
});
