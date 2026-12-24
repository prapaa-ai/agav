import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Ink from "../ink/ink.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";
import { defaultStatusBarLayout } from "../config/status-bar-layout.js";
import { computeContextOccupancy } from "../commands/context-usage.js";
import { stripAnsi } from "../utils/wrap-text.js";

const boundary = vi.hoisted(() => ({
  agent: undefined as ReturnType<typeof import("../hooks/use-agent.js").useAgent> | undefined,
  provider: undefined as import("../providers/types.js").LLMProvider | undefined,
  prompt: undefined as any,
}));
// The real hook and agent loop run against a scripted provider.
vi.mock("../hooks/use-agent.js", async importOriginal => {
  const original = await importOriginal<typeof import("../hooks/use-agent.js")>();
  return { ...original, useAgent: (_provider: unknown, ...rest: any[]) => {
    boundary.agent = (original.useAgent as any)(boundary.provider, ...rest);
    return boundary.agent;
  } };
});
// Counts how often the /context estimate is computed.
vi.mock("../commands/context-usage.js", async importOriginal => {
  const original = await importOriginal<typeof import("../commands/context-usage.js")>();
  return { ...original, computeContextOccupancy: vi.fn(original.computeContextOccupancy) };
});
vi.mock("../components/input-prompt.js", async importOriginal => ({
  ...await importOriginal<typeof import("../components/input-prompt.js")>(),
  default: (props: any) => { boundary.prompt = props; return null; },
}));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session"), saveSessionDraft: vi.fn(async () => {}) }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [], buildSkillCatalog: () => "" }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(async () => {}), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

const estimate = vi.mocked(computeContextOccupancy);
const SHOWN = defaultStatusBarLayout().map(item => item.id === "context" ? { ...item, enabled: true } : item);
// claude-haiku-4-5 is 200k in the name table; the scripted provider reports no window of its own.
const base: AgavConfig = {
  provider: "anthropic", model: "claude-haiku-4-5", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0,
  permissionMode: "auto-accept", systemPrompt: "You are Agav.", statusBar: SHOWN,
};

/** Each request reports the next input size; an undefined entry reports no usage at all. */
function reporting(inputSizes: (number | undefined)[]): LLMProvider {
  return {
    name: "mock",
    stream: () => (async function* (): AsyncGenerator<StreamEvent> {
      const inputTokens = inputSizes.shift();
      yield { type: "text_delta", text: "ok" };
      if (inputTokens !== undefined) yield { type: "usage", inputTokens, outputTokens: 5 };
      yield { type: "message_end", stopReason: "end_turn" };
    })(),
  };
}

let instance: Ink | undefined;
afterEach(() => { boundary.agent?.cancel(); instance?.unmount(); instance = undefined; boundary.prompt = undefined; estimate.mockClear(); });

async function mount(provider: LLMProvider, config: AgavConfig = base) {
  boundary.provider = provider;
  // Wide enough that the status line never wraps.
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 200, rows: 40, write: () => true }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null }) as unknown as NodeJS.ReadStream;
  instance = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  instance.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
  const footer = () => stripAnsi((instance as unknown as { lastOutput: string }).lastOutput).split("\n")
    .find(row => row.startsWith(`anthropic/${config.model} · `)) ?? "";
  const turn = async (text: string) => {
    await boundary.agent!.submit(text);
    await vi.waitFor(() => expect(boundary.agent!.isLoading).toBe(false));
    await instance!.waitUntilRenderFlush();
  };
  await vi.waitFor(() => expect(footer()).toContain("0 msgs"));
  return { footer, turn };
}

/** The percentage the latest computed /context estimate gives against the 200k window. */
async function estimatedPercent() {
  const { usedTokens } = await estimate.mock.results.at(-1)!.value;
  expect(usedTokens).toBeGreaterThan(0);
  return Math.round(usedTokens / 200_000 * 100);
}

describe("footer context segment", () => {
  it("shows the /context estimate before any request and does not recompute it on re-renders", async () => {
    const { footer } = await mount(reporting([]));
    await vi.waitFor(() => expect(footer()).toMatch(/ · 0 tokens · ctx \d+% · /));
    expect(footer()).toContain(` · ctx ${await estimatedPercent()}% · `);
    expect(boundary.agent!.conversation.getReportedInputTokens()).toBeUndefined();

    await new Promise(resolve => setTimeout(resolve, 100));
    const computed = estimate.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      boundary.agent!.addDisplayMessage({ id: `note-${i}`, role: "system", content: `note ${i}` });
      await instance!.waitUntilRenderFlush();
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(estimate.mock.calls.length).toBe(computed);
  });

  it("switches to the input size the provider reported for the latest request", async () => {
    const { footer, turn } = await mount(reporting([124_000, 182_000]));
    await turn("first");
    await vi.waitFor(() => expect(footer()).toContain(" · ctx 62% · "));
    expect(boundary.agent!.contextPercent).toBe(62);

    // With a reported count, later turns need no estimate at all.
    await new Promise(resolve => setTimeout(resolve, 100));
    const computed = estimate.mock.calls.length;
    await turn("second");
    await vi.waitFor(() => expect(footer()).toContain(" · ctx 91% · "));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(estimate.mock.calls.length).toBe(computed);
  });

  it("keeps following the estimate while the provider reports no usage", async () => {
    const { footer, turn } = await mount(reporting([undefined]));
    await vi.waitFor(() => expect(footer()).toMatch(/ctx \d+%/));
    const before = (await estimate.mock.results.at(-1)!.value).usedTokens;
    await turn("a question ".repeat(2_000));
    await vi.waitFor(async () => expect((await estimate.mock.results.at(-1)!.value).usedTokens).toBeGreaterThan(before + 2_000));
    await vi.waitFor(async () => expect(footer()).toContain(` · ctx ${await estimatedPercent()}% · `));
    expect(boundary.agent!.conversation.getReportedInputTokens()).toBeUndefined();
  });

  it("returns to the estimate when /clear starts a new conversation", async () => {
    const { footer, turn } = await mount(reporting([124_000]));
    await turn("first");
    await vi.waitFor(() => expect(footer()).toContain(" · ctx 62% · "));
    await boundary.prompt.onSubmit("/clear");
    await vi.waitFor(() => expect(footer()).not.toContain("ctx 62%"));
    await vi.waitFor(async () => expect(footer()).toContain(` · ctx ${await estimatedPercent()}% · `));
  });

  it("stays empty when the context window is unknown", async () => {
    const { footer, turn } = await mount(reporting([50_000]), { ...base, model: "mock" });
    await turn("first");
    await vi.waitFor(() => expect(footer()).toMatch(/50\.0k ↑/));
    expect(boundary.agent!.conversation.getReportedInputTokens()).toBe(50_000);
    expect(boundary.agent!.contextPercent).toBeUndefined();
    expect(footer()).not.toContain("ctx");
  });

  it("stays out of the default footer and of a layout saved before the segment existed", async () => {
    const saved = defaultStatusBarLayout().filter(item => item.id !== "context");
    for (const statusBar of [undefined, saved]) {
      const { footer, turn } = await mount(reporting([124_000]), { ...base, statusBar });
      await turn("first");
      await vi.waitFor(() => expect(boundary.agent!.contextPercent).toBe(62));
      expect(footer()).not.toContain("ctx");
      expect(footer()).toMatch(/1 msgs · 124\.0k ↑ 5 ↓ 0 ⇢ · ⏱ /);
      boundary.agent!.cancel(); instance!.unmount(); instance = undefined; boundary.prompt = undefined;
    }
  });
});
