import { EventEmitter } from "node:events";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";

// Keep this test at the real useAgent/agent-loop boundary while removing disk and
// extension work that is unrelated to output-speed accounting.
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "speed-session") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => [] }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  refreshStableContext: async () => "",
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: () => "",
}));
vi.mock("../agent/planner.js", () => ({
  shouldAutoPlan: () => false,
  savePlan: vi.fn(async () => {}),
  loadPlan: async () => null,
  clearPlan: vi.fn(async () => {}),
  isPlanActive: () => false,
  setPlanScope: vi.fn(),
  adoptPlanScope: vi.fn(),
  prunePlans: async () => {},
  formatPlanForPrompt: () => "",
  ensurePlanFile: async () => {},
}));

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

function terminalStreams() {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, {
    isTTY: true,
    setRawMode: () => stdin,
    resume: () => stdin,
    pause: () => stdin,
    read: () => null,
  });
  return { stdout, stdin };
}

const config = {
  provider: "anthropic" as const,
  model: "mock",
  effort: "low" as const,
  maxTokens: 1000,
  maxIterations: 2,
  errorRetries: 0,
  permissionMode: "auto-accept" as const,
};

async function mount(provider: LLMProvider) {
  let agent!: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, config);
    return null;
  }
  const instance = render(createElement(App), { ...terminalStreams(), patchConsole: false, exitOnCtrlC: false });
  // Initialization effects (including the confirmation queue binding) must run
  // before submit; omitting this flush was the source of the previous hanging
  // harness.
  await instance.waitUntilRenderFlush();
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 1000; i++) {
      await instance.waitUntilRenderFlush();
      if (predicate()) return;
    }
    throw new Error("useAgent did not reach the expected state");
  }
  return { agent: () => agent, instance, until };
}

type UI = Awaited<ReturnType<typeof mount>>;

async function finish(ui: UI) {
  await ui.until(() => !ui.agent().isLoading);
  ui.instance.unmount();
}

function stream(events: StreamEvent[], beforeComplete?: () => Promise<void>): LLMProvider {
  return {
    name: "mock",
    stream: async function* (_params: StreamParams) {
      for (const event of events) {
        yield event;
        if (event.type === "text_delta" && beforeComplete) await beforeComplete();
      }
    },
  };
}

let now = 1_000_000;
beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("useAgent output speed", () => {
  it("publishes a measurable speed for an ordinary response", async () => {
    const hold = gate();
    const ui = await mount(stream([
      { type: "text_delta", text: "A sufficiently long response." },
      { type: "usage", inputTokens: 1, outputTokens: 20 },
    ], () => hold.promise));
    try {
      const pending = ui.agent().submit("hello");
      await ui.until(() => ui.agent().streamingText.length > 0);
      now += 1_000;
      hold.resolve();
      await pending;
      await ui.until(() => !ui.agent().isLoading);
      expect(ui.agent().outputTokensPerSecond).toBe(20);
    } finally { await finish(ui); }
  });

  it("publishes no speed when the response is paused", async () => {
    const hold = gate();
    const ui = await mount(stream([
      { type: "text_delta", text: "A response interrupted by pause." },
      { type: "usage", inputTokens: 1, outputTokens: 20 },
    ], () => hold.promise));
    try {
      const pending = ui.agent().submit("hello");
      await ui.until(() => ui.agent().streamingText.length > 0);
      ui.agent().togglePause();
      await ui.until(() => ui.agent().isGenerationPaused);
      now += 1_000;
      hold.resolve();
      ui.agent().togglePause();
      await pending;
      await ui.until(() => !ui.agent().isLoading);
      expect(ui.agent().outputTokensPerSecond).toBeNull();
    } finally { await finish(ui); }
  });

  it("measures only the final provider retry attempt", async () => {
    const failedAttempt = gate();
    const retryEmitted = gate();
    const finalAttempt = gate();
    const retrying: LLMProvider = {
      name: "mock",
      stream: async function* (_params: StreamParams) {
        // Model a provider that emits partial output, then an explicit retry event.
        yield { type: "text_delta", text: "Partial failed response." };
        await failedAttempt.promise;
        yield { type: "usage", inputTokens: 1, outputTokens: 90 };
        yield { type: "retry", message: "Retrying", delayMs: 0 };
        retryEmitted.resolve();
        yield { type: "text_delta", text: "The final attempt succeeded." };
        await finalAttempt.promise;
        yield { type: "usage", inputTokens: 1, outputTokens: 50 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };
    const ui = await mount(retrying);
    try {
      const pending = ui.agent().submit("hello");
      await ui.until(() => ui.agent().streamingText.includes("Partial failed response."));
      now += 3_000;
      failedAttempt.resolve();
      await retryEmitted.promise;
      await ui.until(() => ui.agent().streamingText.includes("final attempt succeeded."));
      now += 650;
      finalAttempt.resolve();
      await pending;
      await ui.until(() => !ui.agent().isLoading);
      expect(ui.agent().outputTokensPerSecond).toBeCloseTo(50 / 0.65);
      expect(ui.agent().outputTokensPerSecond).toBeGreaterThan(60);
    } finally { await finish(ui); }
  });

  it("measures a tool-call-only response", async () => {
    let calls = 0;
    const toolResponse = gate();
    const provider: LLMProvider = {
      name: "mock",
      stream: async function* (_params: StreamParams) {
        calls++;
        if (calls === 1) {
          yield { type: "tool_call_start", toolCallId: "call-1", toolName: "echo_tool" };
          yield { type: "tool_call_delta", toolCallId: "call-1", argsJson: "{}" };
          yield { type: "usage", inputTokens: 1, outputTokens: 20 };
          await toolResponse.promise;
        } else {
          yield { type: "usage", inputTokens: 1, outputTokens: 0 };
        }
      },
    };
    const ui = await mount(provider);
    try {
      ui.agent().toolRegistry.register({
        schema: { name: "echo_tool", description: "echo", inputSchema: { type: "object", properties: {} } },
        execute: async () => ({ output: "ok", isError: false }),
      });
      const pending = ui.agent().submit("use the tool");
      await ui.until(() => calls === 1);
      now += 1_000;
      toolResponse.resolve();
      await pending;
      await ui.until(() => !ui.agent().isLoading);
      expect(ui.agent().outputTokensPerSecond).toBe(20);
    } finally { await finish(ui); }
  });
});
