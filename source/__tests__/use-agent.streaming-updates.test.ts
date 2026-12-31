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

it("batches streamed thinking deltas per animation-clock tick and cancels on turn end", async () => {
  let streamStart = 0;
  let streamEnd = 0;
  const provider: LLMProvider = {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      streamStart = Date.now();
      for (let i = 0; i < DELTAS; i++) {
        yield { type: "thinking_delta", text: `word${i} ` };
        await nextTask();
      }
      streamEnd = Date.now();
      await sleep(4 * FRAME_MS);
      yield { type: "text_delta", text: "Final answer" };
      yield { type: "usage", inputTokens: 10, outputTokens: 20 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
  const ui = mount(provider);
  try {
    await ui.instance.waitUntilRenderFlush();
    void ui.agent().submit("first");
    await vi.waitFor(() => expect(ui.agent().thinkingText).toBe(FULL_TEXT));
    const updates = ui.shownThinking.filter((text) => text !== "");
    expect(updates.length).toBeLessThanOrEqual(Math.ceil((streamEnd - streamStart) / FRAME_MS) + 2);
    expect(updates.length).toBeLessThan(DELTAS / 4);

    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    expect(ui.agent().thinkingText).toBe("");
    await sleep(2 * FRAME_MS);
    expect(ui.agent().thinkingText).toBe("");
  } finally {
    ui.instance.unmount();
  }
});

it("cancels a queued thinking update when the turn ends within the same clock tick", async () => {
  const provider: LLMProvider = {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "thinking_delta", text: "Brief thought" };
      yield { type: "text_delta", text: "Reply" };
      yield { type: "usage", inputTokens: 10, outputTokens: 2 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
  const ui = mount(provider);
  try {
    await ui.instance.waitUntilRenderFlush();
    void ui.agent().submit("first");
    await vi.waitFor(() => expect(ui.agent().messages).toContainEqual(expect.objectContaining({ role: "assistant", content: "Reply" })));
    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    await sleep(2 * FRAME_MS);
    expect(ui.agent().thinkingText).toBe("");
    expect(ui.shownThinking.every((text) => text === "" || text === "Brief thought")).toBe(true);
  } finally {
    ui.instance.unmount();
  }
});
