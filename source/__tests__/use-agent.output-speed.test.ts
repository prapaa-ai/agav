import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";

// Isolate session side effects; drive the real hook and agent loop.
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session-1") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn() }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  refreshStableContext: async () => "",
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: () => "",
}));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Streams "a", then reports 100 output tokens after 650 ms. */
function provider(): LLMProvider {
  return {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text_delta", text: "a" };
      await sleep(650);
      yield { type: "usage", inputTokens: 10, outputTokens: 100 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
}

function mount(provider: LLMProvider) {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent: ReturnType<typeof useAgent>;
  function App({ model }: { model: string }) {
    agent = useAgent(provider, { provider: "anthropic", model, effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "auto-accept", systemPrompt: "You are Agav." });
    return null;
  }
  const instance = render(createElement(App, { model: "model-a" }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  return {
    instance,
    agent: () => agent!,
    switchModel: (model: string) => instance.rerender(createElement(App, { model })),
  };
}

describe("useAgent outputTokensPerSecond", () => {
  it("reports a measurable response", async () => {
    const ui = mount(provider());
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("first");
      await vi.waitFor(() => expect(ui.agent().outputTokensPerSecond).toBeGreaterThan(0));
    } finally {
      ui.instance.unmount();
    }
  });

  it("omits the speed of a response that was paused mid-stream", async () => {
    const ui = mount(provider());
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("first");
      await vi.waitFor(() => expect(ui.agent().streamingText).toBe("a"));
      ui.agent().togglePause(); // Ctrl+B: holds the event stream mid-response
      await sleep(1500);
      ui.agent().togglePause();
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
      expect(ui.agent().outputTokensPerSecond).toBeNull();
    } finally {
      ui.instance.unmount();
    }
  });

  it("measures only the final attempt after a provider retry", async () => {
    const retrying: LLMProvider = {
      name: "mock",
      stream: () => (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "partial" };
        await sleep(3000);
        yield { type: "usage", inputTokens: 10, outputTokens: 90 };
        yield { type: "retry", message: "Retrying", delayMs: 0 };
        yield { type: "text_delta", text: "a" };
        await sleep(650);
        yield { type: "usage", inputTokens: 10, outputTokens: 50 };
        yield { type: "message_end", stopReason: "end_turn" };
      })(),
    };
    const ui = mount(retrying);
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("first");
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(true));
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false), { timeout: 8000 });
      // 50 tokens over ~650 ms; counting the failed attempt gives 140 tokens over ~3.65 s (~38 tok/s).
      expect(ui.agent().outputTokensPerSecond).toBeGreaterThan(60);
    } finally {
      ui.instance.unmount();
    }
  }, 10000);

  it("measures a response that only streams a tool call", async () => {
    const responses: (() => AsyncGenerator<StreamEvent>)[] = [
      async function* () {
        yield { type: "tool_call_start", toolCallId: "c1", toolName: "no_such_tool" };
        yield { type: "tool_call_delta", toolCallId: "c1", argsJson: "{}" };
        await sleep(650);
        yield { type: "usage", inputTokens: 10, outputTokens: 100 };
        yield { type: "message_end", stopReason: "tool_use" };
      },
      async function* () { yield { type: "message_end", stopReason: "end_turn" }; },
    ];
    const ui = mount({ name: "mock", stream: () => responses.shift()!() });
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("first");
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(true));
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false), { timeout: 8000 });
      expect(ui.agent().outputTokensPerSecond).toBeGreaterThan(0);
    } finally {
      ui.instance.unmount();
    }
  }, 10000);
});
