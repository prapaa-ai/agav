import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import { RetryProvider } from "../providers/retry.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";

// Isolate session side effects; drive the real hook, agent loop and retry wrapper.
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
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

const transient = (message = "Rate limited") => Object.assign(new Error(message), { status: 429, headers: { "retry-after": "0" } });

function mount(provider: LLMProvider) {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "auto-accept" });
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  return { instance, agent: () => agent! };
}

const transcript = (agent: ReturnType<typeof useAgent>) => agent.messages.map(message => message.content);

describe("useAgent provider retry status", () => {
  it("keeps one updating retry status out of the transcript and clears it once a retry succeeds", async () => {
    let calls = 0;
    let startText!: () => void;
    let finish!: () => void;
    const textGate = new Promise<void>((resolve) => { startText = resolve; });
    const endGate = new Promise<void>((resolve) => { finish = resolve; });
    const inner: LLMProvider = { name: "mock", async *stream(): AsyncGenerator<StreamEvent> {
      calls++;
      // A failed attempt can report usage or an empty delta before it throws, and so can the next one before its output.
      yield { type: "usage", inputTokens: 1, outputTokens: 0 };
      yield { type: "text_delta", text: "" };
      if (calls < 3) throw transient(calls === 1 ? "Overloaded" : "Rate limited");
      await textGate;
      yield { type: "text_delta", text: "done" };
      await endGate;
      yield { type: "message_end", stopReason: "end_turn" };
    } };
    const ui = mount(new RetryProvider(inner, 3));
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("hello");
      await vi.waitFor(() => expect(calls).toBe(3));
      await vi.waitFor(() => expect(ui.agent().retryStatus).toMatchObject({ reason: "Rate limited", attempt: 3, maxAttempts: 4 }));
      expect(transcript(ui.agent()).some(content => /Retrying|Request failed/.test(content))).toBe(false);

      // The line goes as soon as the retried request produces output, not at the end of the turn.
      startText();
      await vi.waitFor(() => expect(ui.agent().streamingText).toBe("done"));
      expect(ui.agent().retryStatus).toBeNull();
      expect(ui.agent().isLoading).toBe(true);

      finish();
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
      expect(ui.agent().retryStatus).toBeNull();
      expect(transcript(ui.agent())).toContain("done");
      expect(ui.agent().messages.filter(message => message.isError)).toEqual([]);
      expect(transcript(ui.agent()).some(content => /Retrying|Request failed/.test(content))).toBe(false);
    } finally {
      ui.instance.unmount();
    }
  });

  it.each([
    ["nothing", []],
    ["an empty text delta", [{ type: "text_delta", text: "" }]],
  ] as [string, StreamEvent[]][])("reports the number of attempts made when every attempt fails after %s", async (_, before) => {
    let calls = 0;
    const inner: LLMProvider = { name: "mock", async *stream(): AsyncGenerator<StreamEvent> {
      calls++;
      yield* before;
      throw transient();
    } };
    const ui = mount(new RetryProvider(inner, 2));
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("hello");
      await vi.waitFor(() => expect(ui.agent().messages.some(message => message.isError)).toBe(true));
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
      expect(calls).toBe(3);
      expect(ui.agent().retryStatus).toBeNull();
      expect(ui.agent().messages.filter(message => message.isError).map(message => message.content))
        .toEqual(["Error: Rate limited (failed after 3 attempts)"]);
      // The notice under the composer matches the transcript line.
      expect(ui.agent().error).toBe("Rate limited (failed after 3 attempts)");
      expect(transcript(ui.agent()).some(content => /Retrying|Request failed/.test(content))).toBe(false);
    } finally {
      ui.instance.unmount();
    }
  });

  it("shows an error without an attempt count when the request was not retried", async () => {
    const inner: LLMProvider = { name: "mock", async *stream(): AsyncGenerator<StreamEvent> {
      throw Object.assign(new Error("Invalid request"), { status: 400 });
    } };
    const ui = mount(new RetryProvider(inner, 2));
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("hello");
      await vi.waitFor(() => expect(ui.agent().messages.some(message => message.isError)).toBe(true));
      expect(ui.agent().messages.filter(message => message.isError).map(message => message.content))
        .toEqual(["Error: Invalid request"]);
      expect(ui.agent().error).toBe("Invalid request");
    } finally {
      ui.instance.unmount();
    }
  });
});
