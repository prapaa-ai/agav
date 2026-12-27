import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { saveSession } from "../config/history.js";
import { saveSessionState } from "../config/session-state.js";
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
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

/** Each call to `stream` plays the next response. */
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

function mount(provider: LLMProvider) {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, { provider: "anthropic", model: "model-a", effort: "low", maxTokens: 1000, maxIterations: 5, errorRetries: 0, permissionMode: "auto-accept", systemPrompt: "You are Agav." });
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  return { instance, agent: () => agent! };
}

async function runTurn(provider: LLMProvider) {
  const ui = mount(provider);
  try {
    await ui.instance.waitUntilRenderFlush();
    await ui.agent().submit("go");
    await vi.waitFor(() => {
      expect(ui.agent().isLoading).toBe(false);
      expect(ui.agent().messages.length).toBeGreaterThan(1);
    }, { timeout: 8000 });
    await ui.instance.waitUntilRenderFlush();
    return ui.agent().messages.map(({ role, content }) => ({ role, content }));
  } finally {
    ui.instance.unmount();
  }
}

it("saves messages to history but only the dirty marker to session state", async () => {
  vi.mocked(saveSession).mockClear();
  vi.mocked(saveSessionState).mockClear();
  await runTurn(scripted([() => reply("All done.")]));
  expect(vi.mocked(saveSession).mock.calls.at(-1)?.[0].length).toBeGreaterThan(1);
  expect(saveSessionState).toHaveBeenLastCalledWith(false);
});

describe("useAgent turn summary", () => {
  it("adds a summary line below the reply of a turn that used tools", async () => {
    const messages = await runTurn(scripted([
      () => toolCall("c1", "no_such_tool", {}),
      () => toolCall("c2", "no_such_tool", {}),
      () => reply("All done."),
    ]));
    expect(messages.at(-2)).toEqual({ role: "assistant", content: "All done." });
    expect(messages.at(-1)?.role).toBe("system");
    expect(messages.at(-1)?.content).toMatch(/^Done in \S+ · 2 tool calls$/);
  }, 10000);

  it("adds nothing to a turn that only produced text", async () => {
    const messages = await runTurn(scripted([() => reply("Just text.")]));
    expect(messages).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: "Just text." },
    ]);
  }, 10000);

  it("says the turn stopped when it fails after using tools", async () => {
    const messages = await runTurn(scripted([
      () => toolCall("c1", "no_such_tool", {}),
      async function* () { throw new Error("provider went away"); },
    ]));
    expect(messages.at(-2)).toMatchObject({ role: "system", content: expect.stringContaining("provider went away") });
    expect(messages.at(-1)?.content).toMatch(/^Stopped after \S+ · 1 tool call$/);
    expect(messages.filter((message) => /^(Done in|Stopped after) /.test(message.content))).toHaveLength(1);
  }, 10000);
  it("says the turn stopped when it is cancelled after using tools", async () => {
    const ui = mount(scripted([
      () => toolCall("c1", "no_such_tool", {}),
      async function* (params) {
        yield { type: "text_delta", text: "Working" };
        await new Promise<void>((_, reject) => {
          if (params.signal?.aborted) return reject(new Error("Aborted"));
          params.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
        });
      },
    ]));
    try {
      await ui.instance.waitUntilRenderFlush();
      await ui.agent().submit("go");
      await vi.waitFor(() => expect(ui.agent().streamingText).toBe("Working"));
      void ui.agent().cancel();
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
      await ui.instance.waitUntilRenderFlush();
      expect(ui.agent().messages.at(-1)?.content).toMatch(/^Stopped after \S+ · 1 tool call$/);
    } finally {
      ui.instance.unmount();
    }
  }, 10000);
});
