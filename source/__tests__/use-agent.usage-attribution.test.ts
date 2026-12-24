import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import { saveSession } from "../config/history.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import type { PromptSegment } from "../utils/usage-attribution.js";
import { estimateTokens } from "../utils/tokens.js";

const MEMORY = "Memories:\n- prefers small diffs";
// Isolate session side effects; drive the real hook and agent loop.
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session-1") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn() }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  // Stable context reports where its memory sits, as the real builder does.
  refreshStableContext: async (_mcp: unknown, segments?: PromptSegment[]) => {
    segments?.push({ component: "memory", start: 0, end: MEMORY.length });
    return MEMORY;
  },
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: () => "",
}));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

function mount(provider: LLMProvider) {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "auto-accept", systemPrompt: "You are Agav." });
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  return { instance, agent: () => agent! };
}

describe("useAgent usage attribution", () => {
  it("records each turn's requests, saves them with the totals, and clears with the session", async () => {
    const requests: StreamParams[] = [];
    const provider: LLMProvider = { name: "mock", stream: (params: StreamParams) => {
      requests.push(params);
      return (async function* (): AsyncGenerator<StreamEvent> {
        yield { type: "usage", inputTokens: 500, outputTokens: 20 };
        yield { type: "text_delta", text: "done" };
        yield { type: "message_end", stopReason: "end_turn" };
      })();
    } };
    const ui = mount(provider);
    try {
      await ui.instance.waitUntilRenderFlush();
      expect(ui.agent().getUsageAttribution()).toBeUndefined();
      await ui.agent().submit("hello");
      await vi.waitFor(() => expect(vi.mocked(saveSession)).toHaveBeenCalled());

      const attribution = ui.agent().getUsageAttribution()!;
      expect(attribution.requests).toBe(requests.length);
      expect(requests[0]!.systemPrompt).toBe(`You are Agav.\n\n${MEMORY}`);
      // Memory embedded in the system prompt is not also counted as the base prompt.
      expect(attribution.components.memory).toBe(estimateTokens(MEMORY));
      expect(attribution.components.basePrompt).toBe(estimateTokens("You are Agav.\n\n"));
      expect(attribution.components.conversation).toBeGreaterThan(0);
      expect(attribution.partial).toBeUndefined();
      // Saved beside the totals, at the usageAttribution parameter slot.
      expect(vi.mocked(saveSession).mock.calls.at(-1)![10]).toEqual(attribution);

      ui.agent().clearMessages();
      expect(ui.agent().getUsageAttribution()).toBeUndefined();
    } finally {
      ui.instance.unmount();
    }
  });

  it("restores saved attribution on load and marks legacy totals as partial", async () => {
    const ui = mount({ name: "mock", stream: vi.fn() } as unknown as LLMProvider);
    try {
      await ui.instance.waitUntilRenderFlush();
      const usage = { inputTokens: 40, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
      ui.agent().loadSession({ id: "legacy", createdAt: "2026-01-01T00:00:00Z", model: "mock", provider: "anthropic", title: "Legacy", messages: [], tokenUsage: usage });
      expect(ui.agent().getUsageAttribution()).toEqual({ version: 1, requests: 0, components: expect.any(Object), partial: true });

      const saved = { version: 1 as const, requests: 4, components: { basePrompt: 10, skillCatalog: 0, skillInstructions: 0, memory: 2, builtinTools: 30, mcpTools: 0, conversation: 8, toolResults: 4, other: 1 } };
      ui.agent().loadSession({ id: "recent", createdAt: "2026-01-01T00:00:00Z", model: "mock", provider: "anthropic", title: "Recent", messages: [], tokenUsage: usage, usageAttribution: saved });
      expect(ui.agent().getUsageAttribution()).toEqual(saved);
    } finally {
      ui.instance.unmount();
    }
  });
});
