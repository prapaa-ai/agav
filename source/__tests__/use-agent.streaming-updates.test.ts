import { EventEmitter } from "node:events";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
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
const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve));

const DELTAS = 300;
const FULL_TEXT = Array.from({ length: DELTAS }, (_, i) => `word${i} `).join("");
const FRAME_MS = 80;

function mount(provider: LLMProvider) {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent: ReturnType<typeof useAgent>;
  const shown: string[] = [];
  const shownThinking: string[] = [];
  function App() {
    agent = useAgent(provider, { provider: "anthropic", model: "model-a", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "auto-accept", systemPrompt: "You are Agav." });
    if (agent.streamingText !== shown.at(-1)) shown.push(agent.streamingText);
    if (agent.thinkingText !== shownThinking.at(-1)) shownThinking.push(agent.thinkingText);
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  return { instance, agent: () => agent!, shown, shownThinking };
}

it("shows streamed text about once per animation-clock tick and drops nothing", async () => {
  let streamStart = 0;
  let streamEnd = 0;
  const provider: LLMProvider = {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      streamStart = Date.now();
      // One delta per event-loop turn, as network chunks arrive.
      for (let i = 0; i < DELTAS; i++) {
        yield { type: "text_delta", text: `word${i} ` };
        await nextTask();
      }
      streamEnd = Date.now();
      await sleep(4 * FRAME_MS);
      yield { type: "usage", inputTokens: 10, outputTokens: 100 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
  const ui = mount(provider);
  try {
    await ui.instance.waitUntilRenderFlush();
    void ui.agent().submit("first");
    await vi.waitFor(() => expect(ui.agent().streamingText).toBe(FULL_TEXT));
    const updates = ui.shown.filter((text) => text !== "");
    expect(updates.length).toBeLessThanOrEqual(Math.ceil((streamEnd - streamStart) / FRAME_MS) + 2);
    expect(updates.length).toBeLessThan(DELTAS / 4);

    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    expect(ui.agent().streamingText).toBe("");
    expect(ui.agent().messages).toContainEqual(expect.objectContaining({ role: "assistant", content: FULL_TEXT }));
    // A queued update must not bring the text back after the turn ended.
    await sleep(2 * FRAME_MS);
    expect(ui.agent().streamingText).toBe("");
  } finally {
    ui.instance.unmount();
  }
});

it("clears a queued update when the turn ends within the same clock tick", async () => {
  const provider: LLMProvider = {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text_delta", text: "Short reply" };
      yield { type: "usage", inputTokens: 10, outputTokens: 2 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
  const ui = mount(provider);
  try {
    await ui.instance.waitUntilRenderFlush();
    void ui.agent().submit("first");
    await vi.waitFor(() => expect(ui.agent().messages).toContainEqual(expect.objectContaining({ role: "assistant", content: "Short reply" })));
    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    await sleep(2 * FRAME_MS);
    expect(ui.agent().streamingText).toBe("");
    expect(ui.shown.every((text) => text === "" || text === "Short reply")).toBe(true);
  } finally {
    ui.instance.unmount();
  }
});

/** Mount with the shared animation clock under test control; everything else stays on real time. */
async function mountWithClock(provider: LLMProvider) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const ui = mount(provider);
  const flush = async () => {
    for (let i = 0; i < 10; i++) await nextTask();
    await ui.instance.waitUntilRenderFlush();
  };
  // vi.waitFor would advance the faked clock while polling.
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for the agent");
      await nextTask();
    }
    await flush();
  };
  const tick = async () => {
    vi.advanceTimersByTime(FRAME_MS);
    await flush();
  };
  const dispose = () => {
    ui.instance.unmount();
    vi.useRealTimers();
  };
  await flush();
  return { ...ui, flush, until, tick, dispose };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

it("delivers each burst of reasoning in one update per animation-clock tick", async () => {
  const bursts = [["a1 ", "a2 ", "a3 "], ["b1 ", "b2 ", "b3 "]];
  const sent = bursts.map(gate);
  const next = bursts.map(gate);
  const provider: LLMProvider = {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      for (const [i, burst] of bursts.entries()) {
        for (const text of burst) {
          yield { type: "thinking_delta", text };
          await nextTask();
        }
        sent[i]!.open();
        await next[i]!.opened;
      }
      yield { type: "text_delta", text: "Done" };
      yield { type: "usage", inputTokens: 10, outputTokens: 100 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
  const ui = await mountWithClock(provider);
  try {
    void ui.agent().submit("first");
    await sent[0]!.opened;
    await ui.flush();
    expect(ui.shownThinking).toEqual([""]);
    await ui.tick();
    expect(ui.shownThinking).toEqual(["", "a1 a2 a3 "]);

    next[0]!.open();
    await sent[1]!.opened;
    await ui.flush();
    expect(ui.shownThinking).toEqual(["", "a1 a2 a3 "]);
    await ui.tick();
    expect(ui.shownThinking).toEqual(["", "a1 a2 a3 ", "a1 a2 a3 b1 b2 b3 "]);

    next[1]!.open();
    await ui.until(() => !ui.agent().isLoading);
    await ui.tick();
    expect(ui.shownThinking).toEqual(["", "a1 a2 a3 ", "a1 a2 a3 b1 b2 b3 ", ""]);
  } finally {
    next.forEach(({ open }) => open());
    ui.dispose();
  }
});

/** A provider that streams reasoning, then ignores cancellation until released. */
function stuckProvider() {
  const streamed = gate();
  const released = gate();
  const provider: LLMProvider = {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "thinking_delta", text: "Old reasoning" };
      streamed.open();
      await released.opened;
      yield { type: "thinking_delta", text: " continued" };
      yield { type: "text_delta", text: "Short reply" };
      yield { type: "usage", inputTokens: 10, outputTokens: 2 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
  return { provider, streamed: streamed.opened, release: released.open };
}

it("drops queued reasoning when the turn ends before the first tick", async () => {
  const { provider, streamed, release } = stuckProvider();
  const ui = await mountWithClock(provider);
  try {
    void ui.agent().submit("first");
    await streamed;
    await ui.flush();
    release();
    await ui.until(() => !ui.agent().isLoading);
    expect(ui.agent().messages).toContainEqual(expect.objectContaining({ role: "assistant", content: "Short reply" }));
    await ui.tick();
    expect(ui.shownThinking).toEqual([""]);
  } finally {
    release();
    ui.dispose();
  }
});

it.each(["cancel", "clearMessages"] as const)("drops queued reasoning on %s before the provider stops", async (action) => {
  const { provider, streamed, release } = stuckProvider();
  const ui = await mountWithClock(provider);
  try {
    void ui.agent().submit("first");
    await streamed;
    await ui.flush();
    void ui.agent()[action]();
    await ui.tick();
    expect(ui.shownThinking).toEqual([""]);
  } finally {
    release();
    ui.dispose();
  }
});

it.each([
  ["loadSession", (agent: ReturnType<typeof useAgent>) => agent.loadSession({
    id: "session-2", createdAt: new Date().toISOString(), model: "model-a", provider: "anthropic", title: "Other",
    messages: [{ role: "user", content: [{ type: "text", text: "Other session" }] }],
  })],
  ["activateSession", (agent: ReturnType<typeof useAgent>) => agent.activateSession("session-2", "Other")],
] as const)("drops queued reasoning when %s switches sessions", async (_name, switchSession) => {
  const { provider, streamed, release } = stuckProvider();
  const ui = await mountWithClock(provider);
  try {
    void ui.agent().submit("first");
    await streamed;
    await ui.flush();
    switchSession(ui.agent());
    await ui.tick();
    expect(ui.agent().sessionId).toBe("session-2");
    expect(ui.shownThinking).toEqual([""]);

    release();
    await ui.until(() => !ui.agent().isLoading);
    await ui.tick();
    expect(ui.agent().sessionId).toBe("session-2");
    expect(ui.agent().thinkingText).toBe("");
    expect(ui.shownThinking).toEqual([""]);
  } finally {
    release();
    ui.dispose();
  }
});

it("stops the clock for queued reasoning on unmount", async () => {
  const { provider, streamed, release } = stuckProvider();
  const ui = await mountWithClock(provider);
  try {
    void ui.agent().submit("first");
    await streamed;
    await ui.flush();
    expect(vi.getTimerCount()).toBe(1);
    ui.instance.unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    release();
    ui.dispose();
  }
});
