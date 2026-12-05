import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";

// Isolate session side effects; drive the real hook and agent loop.
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session-1") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn() }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => [] }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  refreshStableContext: async () => "",
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: () => "",
}));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** First response reports usage over >500ms of streaming; later ones report none. */
function providerWith(responses: ("measurable" | "no-usage")[]): LLMProvider {
  return {
    name: "mock",
    stream: () => {
      const kind = responses.shift() ?? "no-usage";
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "a" };
        if (kind === "measurable") {
          await sleep(650); // comfortably past the minimum measurable duration
          yield { type: "usage", inputTokens: 10, outputTokens: 100 };
        } else {
          await sleep(50);
        }
        yield { type: "message_end", stopReason: "end_turn" };
      })();
    },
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

/** Run one measurable response and wait for its speed to show up. */
async function reachMeasuredSpeed(ui: ReturnType<typeof mount>) {
  await ui.instance.waitUntilRenderFlush();
  expect(ui.agent().lastOutputSpeed).toBeUndefined();
  await ui.agent().submit("first");
  await vi.waitFor(() => expect(ui.agent().lastOutputSpeed).toBeGreaterThan(0));
}

describe("useAgent lastOutputSpeed", () => {
  it("is set by a measurable response, then cleared by the next response that reports no usage", async () => {
    const ui = mount(providerWith(["measurable", "no-usage"]));
    try {
      await reachMeasuredSpeed(ui);
      await ui.agent().submit("second");
      await vi.waitFor(() => expect(ui.agent().lastOutputSpeed).toBeUndefined());
    } finally {
      ui.instance.unmount();
    }
  });

  it("is cleared when the model changes", async () => {
    const ui = mount(providerWith(["measurable"]));
    try {
      await reachMeasuredSpeed(ui);
      ui.switchModel("model-b");
      await vi.waitFor(() => expect(ui.agent().lastOutputSpeed).toBeUndefined());
    } finally {
      ui.instance.unmount();
    }
  });

  it("is cleared by /clear (clearMessages)", async () => {
    const ui = mount(providerWith(["measurable"]));
    try {
      await reachMeasuredSpeed(ui);
      ui.agent().clearMessages();
      await vi.waitFor(() => expect(ui.agent().lastOutputSpeed).toBeUndefined());
    } finally {
      ui.instance.unmount();
    }
  });

  it("is cleared when switching to another session", async () => {
    const ui = mount(providerWith(["measurable"]));
    try {
      await reachMeasuredSpeed(ui);
      ui.agent().loadSession({ id: "other", createdAt: "2026-01-01T00:00:00Z", model: "model-a", provider: "anthropic", title: "Other", messages: [] });
      await vi.waitFor(() => expect(ui.agent().lastOutputSpeed).toBeUndefined());
    } finally {
      ui.instance.unmount();
    }
  });

  it("is cleared when a session is activated by id", async () => {
    const ui = mount(providerWith(["measurable"]));
    try {
      await reachMeasuredSpeed(ui);
      ui.agent().activateSession("another-session", "Another");
      await vi.waitFor(() => expect(ui.agent().lastOutputSpeed).toBeUndefined());
    } finally {
      ui.instance.unmount();
    }
  });
});
