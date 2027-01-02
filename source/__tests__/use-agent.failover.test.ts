import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import { FailoverProvider } from "../providers/failover.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";

// Isolate session side effects; drive the real hook, loop and failover provider.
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

const rateLimited = () => Object.assign(new Error("Rate limited"), { status: 429, headers: { "retry-after": "0" } });

function mount(provider: LLMProvider) {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      effort: "low",
      maxTokens: 1000,
      maxIterations: 2,
      errorRetries: 0,
      permissionMode: "auto-accept",
    });
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  return { instance, agent: () => agent! };
}

describe("useAgent provider failover", () => {
  it("shows a failover notification and renders the fallback response", async () => {
    const primary: LLMProvider = {
      name: "anthropic",
      async *stream(): AsyncGenerator<StreamEvent> {
        throw rateLimited();
      },
    };
    const fallback: LLMProvider = {
      name: "openai",
      async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "fallback answer" };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };
    const provider = new FailoverProvider({ primary, fallback, fallbackModel: "gpt-5.4-mini" });
    const ui = mount(provider);
    try {
      await ui.instance.waitUntilRenderFlush();
      void ui.agent().submit("hello");
      await vi.waitFor(() => expect(ui.agent().messages.length).toBeGreaterThan(0));
      await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
      const contents = ui.agent().messages.map(message => message.content);
      expect(contents.some(content => /Failover activated: anthropic\/claude-sonnet-5-5 failed \(rate limit\)\. Switching to openai\/gpt-5\.4-mini\./.test(content))).toBe(true);
      expect(contents).toContain("fallback answer");
      expect(ui.agent().messages.filter(message => message.isError)).toEqual([]);
      expect(ui.agent().retryStatus).toBeNull();
    } finally {
      ui.instance.unmount();
    }
  });
});
