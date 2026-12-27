import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Ink from "../ink/ink.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { stripAnsi } from "../utils/wrap-text.js";

type Agent = ReturnType<typeof import("../hooks/use-agent.js").useAgent>;
const boundary = vi.hoisted(() => ({
  prompt: undefined as any,
  pending: undefined as Pick<Agent, "pendingConfirmation"> | undefined,
  tip: "Short tip",
}));
// The real hook runs; only the pending prompt is supplied by the test.
vi.mock("../hooks/use-agent.js", async importOriginal => {
  const original = await importOriginal<typeof import("../hooks/use-agent.js")>();
  return { ...original, useAgent: (...args: Parameters<typeof original.useAgent>) => {
    const agent = original.useAgent(...args);
    return boundary.pending ? { ...agent, ...boundary.pending } : agent;
  } };
});
// ToolConfirm still needs the module's helpers.
vi.mock("../components/input-prompt.js", async importOriginal => ({
  ...await importOriginal<typeof import("../components/input-prompt.js")>(),
  default: (props: any) => { boundary.prompt = props; return null; },
}));
// The footer tip is random and long tips wrap, so each case pins its own.
vi.mock("../utils/hints.js", async importOriginal => ({
  ...await importOriginal<typeof import("../utils/hints.js")>(),
  getRandomHint: () => boundary.tip,
}));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session"), saveSessionDraft: vi.fn(async () => {}) }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(async () => {}), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

const config: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "ask" };
const diffOf = (count: number) => Array.from({ length: count }, (_, i) => ({ type: "add" as const, lineNo: i + 1, text: `LINE_${i + 1}_` }));

let instance: Ink | undefined;
afterEach(() => { instance?.unmount(); instance = undefined; boundary.prompt = undefined; boundary.pending = undefined; boundary.tip = "Short tip"; });

// Every tip the real module can draw, found by stepping Math.random through [0, 1).
async function allTips() {
  const { getRandomHint } = await vi.importActual<typeof import("../utils/hints.js")>("../utils/hints.js");
  let step = 0;
  const random = vi.spyOn(Math, "random").mockImplementation(() => (step++ % 1000) / 1000);
  try {
    return new Set(Array.from({ length: 1000 }, () => getRandomHint()));
  } finally {
    random.mockRestore();
  }
}

async function mount(columns: number, rows: number) {
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns, rows, write: () => true }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null }) as unknown as NodeJS.ReadStream;
  instance = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  instance.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  return () => stripAnsi((instance as unknown as { lastOutput: string }).lastOutput).split("\n");
}

describe("App edit approval with a long diff", () => {
  it.each([
    ["at 80x24", 80, 24, { path: "src/long.ts", old_string: "a", new_string: "b" }, undefined],
    ["at a narrow width with a wrapped path and warning", 60, 24,
      { path: "packages/some-deeply/nested/directory/structure/with/a/very-long-file-name.ts", old_string: "a", new_string: "b" },
      "Writes outside the project directory: this target resolves outside the workspace root"],
  ])("keeps the choices and the status bar on screen %s", async (_name, columns, rows, input, warning) => {
    boundary.pending = { pendingConfirmation: { toolName: "edit_file", input, diffLines: diffOf(180), warning, resolve: () => {} } };
    const screen = await mount(columns, rows);
    // The prompt settles once the app has measured the status bar under it.
    await vi.waitFor(() => {
      const lines = screen();
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines.join("\n")).toContain("Scroll diff");
      expect(lines.join("\n")).toContain("LINE_1_");
      expect(lines.join("\n")).toContain("[Y]es");
      // The status line and the hint under it.
      const tipIdx = lines.findIndex(line => line.includes("💡"));
      expect(tipIdx).toBeGreaterThan(0);
      expect(lines[tipIdx - 1]).toContain("anthropic/mock");
    });
  });

  it("truncates the longest tip on one line at a narrow width without pushing choices off screen", async () => {
    const columns = 60, rows = 24;
    const tip = [...await allTips()].reduce((a, b) => (b.length > a.length ? b : a));
    expect(`💡 ${tip}`.length).toBeGreaterThan(columns);
    boundary.tip = tip;
    boundary.pending = { pendingConfirmation: { toolName: "edit_file", input: { path: "src/long.ts", old_string: "a", new_string: "b" }, diffLines: diffOf(180), resolve: () => {} } };
    const screen = await mount(columns, rows);
    await vi.waitFor(() => {
      const lines = screen();
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines.join("\n")).toContain("[Y]es");
      const tipIdx = lines.findIndex(line => line.includes("💡"));
      expect(tipIdx).toBeGreaterThan(0);
      expect(lines[tipIdx - 1]).toContain("anthropic/mock");
      expect(lines[tipIdx]).toMatch(/💡 .*…$/);
      expect(lines.slice(tipIdx + 1).every(line => line.trim() === "")).toBe(true);
    });
  });
});
