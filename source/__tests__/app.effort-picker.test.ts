import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { useAgent } from "../hooks/use-agent.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { stripAnsi } from "../utils/wrap-text.js";

// Bare /effort typed into the real composer: the picker opens over an idle TTY
// session only, and the level reaches the config the agent hook receives.

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

async function mount({ tty = true, isLoading = false } = {}) {
  const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 40, fd: 1, isTTY: tty, write: () => true }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
  const agent = (busy: boolean) => ({
    messages: [], toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [], mcpPromptCommands: [], skillCommands: [], agentCommands: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    getUsageAttribution: () => undefined, error: null, mcpAuthWarning: null, mcpStartupWarnings: [], isLoading: busy,
  } as unknown as ReturnType<typeof useAgent>);
  vi.mocked(useAgent).mockReset().mockReturnValue(agent(isLoading));
  ink.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  const rows = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput).split("\n");
  const shown = (text: string) => rows().some(row => row.includes(text));
  const send = async (data: string) => {
    stdin.emit("data", Buffer.from(data));
    await new Promise(resolve => setTimeout(resolve, 30));
  };
  const type = async (text: string) => {
    // eslint-disable-next-line no-await-in-loop
    for (const char of text) await send(char);
  };
  const click = async (label: string) => {
    const row = rows().findIndex(line => line.includes(label));
    expect(row, `rendered position of ${label}`).toBeGreaterThanOrEqual(0);
    const column = stringWidth(rows()[row]!.slice(0, rows()[row]!.indexOf(label))) + 1;
    await send(`\x1b[<0;${column};${row + 1}M\x1b[<0;${column};${row + 1}m`);
  };
  await vi.waitFor(() => expect(rows().some(row => row.startsWith("❯"))).toBe(true));
  return {
    rows, shown, send, type, click,
    composer: () => rows().find(row => row.startsWith("❯")) ?? "",
    highlighted: () => rows().find(row => row.startsWith("│ ❯")) ?? "",
    effort: () => vi.mocked(useAgent).mock.calls.at(-1)![1].effort,
    finishTurn: () => { vi.mocked(useAgent).mockReturnValue(agent(false)); ink.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS })); },
    unmount: () => { ink.unmount(); stdoutSpy.mockRestore(); },
  };
}

const PICKER = "Reasoning effort";

describe("/effort picker in App", () => {
  it("opens with the current level highlighted, takes the keyboard from the composer and applies on Enter", async () => {
    const ui = await mount();
    try {
      await ui.type("/effort\r");
      await vi.waitFor(() => expect(ui.highlighted()).toMatch(/❯ low .* · current/));
      expect(ui.shown(PICKER)).toBe(true);
      expect(ui.shown("Current effort")).toBe(false);

      await ui.type("x");
      expect(ui.composer()).not.toContain("x");
      await ui.send("\x1b[B");
      await vi.waitFor(() => expect(ui.highlighted()).toContain("❯ medium "));
      expect(ui.effort()).toBe("low");

      await ui.send("\r");
      await vi.waitFor(() => expect(ui.shown("Effort changed to: medium")).toBe(true));
      expect(ui.shown(PICKER)).toBe(false);
      expect(ui.effort()).toBe("medium");

      await ui.type("hello");
      await vi.waitFor(() => expect(ui.composer()).toMatch(/^❯ hello\s*$/));
    } finally { ui.unmount(); }
  });

  it("applies the clicked level", async () => {
    const ui = await mount();
    try {
      await ui.type("/effort\r");
      await vi.waitFor(() => expect(ui.shown(PICKER)).toBe(true));
      await ui.click("Maximum depth and verification");
      await vi.waitFor(() => expect(ui.shown("Effort changed to: max")).toBe(true));
      expect(ui.shown(PICKER)).toBe(false);
      expect(ui.effort()).toBe("max");
    } finally { ui.unmount(); }
  });

  it("closes on Escape without changing the level or printing a result, and reopens", async () => {
    const ui = await mount();
    try {
      for (let i = 0; i < 2; i++) {
        await ui.type("/effort\r");
        await vi.waitFor(() => expect(ui.highlighted()).toMatch(/❯ low .* · current/));
        await ui.send("\x1b[B");
        await ui.send("\x1b");
        await vi.waitFor(() => expect(ui.shown(PICKER)).toBe(false));
        expect(ui.shown("Effort changed")).toBe(false);
        expect(ui.shown("Current effort")).toBe(false);
        expect(ui.effort()).toBe("low");
      }
      await ui.type("hello");
      await vi.waitFor(() => expect(ui.composer()).toMatch(/^❯ hello\s*$/));
    } finally { ui.unmount(); }
  });

  it("keeps `/effort <level>` a direct change without a picker", async () => {
    const ui = await mount();
    try {
      await ui.type("/effort max\r");
      await vi.waitFor(() => expect(ui.shown("Effort changed to: max")).toBe(true));
      expect(ui.shown(PICKER)).toBe(false);
      expect(ui.effort()).toBe("max");
    } finally { ui.unmount(); }
  });

  it("prints the current level without a picker when the output is not a terminal", async () => {
    const ui = await mount({ tty: false });
    try {
      await ui.type("/effort\r");
      await vi.waitFor(() => expect(ui.shown("Current effort: low")).toBe(true));
      expect(ui.shown(PICKER)).toBe(false);
    } finally { ui.unmount(); }
  });

  it("queues bare /effort while a turn is running and opens the picker only once the turn has ended", async () => {
    const ui = await mount({ isLoading: true });
    try {
      await ui.type("/effort\r");
      await vi.waitFor(() => expect(ui.shown("Queued /effort")).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(ui.shown(PICKER)).toBe(false);
      expect(ui.shown("Current effort")).toBe(false);

      ui.finishTurn();
      await vi.waitFor(() => expect(ui.highlighted()).toMatch(/❯ low .* · current/));
    } finally { ui.unmount(); }
  });
});

describe("/cost-efficient in App", () => {
  const policy = () => vi.mocked(useAgent).mock.calls.at(-1)![11]?.getOptimizationPolicy?.();

  it("turns on and off without changing effort", async () => {
    const ui = await mount();
    try {
      expect(policy()?.source).toBe("unset");
      await ui.type("/cost-efficient on\r");
      await vi.waitFor(() => expect(policy()).toMatchObject({ mode: "lean", source: "session" }));
      await vi.waitFor(() => expect(ui.shown("effort: low · ⚡ Lean")).toBe(true));
      await ui.type("/cost-efficient off\r");
      await vi.waitFor(() => expect(policy()?.mode).toBeUndefined());
      expect(ui.effort()).toBe("low");
    } finally { ui.unmount(); }
  });

  it("shows pending changes without mutating the current turn and applies only the last choice", async () => {
    const ui = await mount({ isLoading: true });
    try {
      const initial = policy();
      await ui.type("/cost-efficient on\r");
      await vi.waitFor(() => expect(ui.shown("⚡ Lean (pending)")).toBe(true));
      expect(initial?.mode).toBeUndefined();
      expect(Object.isFrozen(initial)).toBe(true);
      ui.finishTurn();
      await vi.waitFor(() => expect(ui.shown("(pending)")).toBe(false));
      expect(policy()?.mode).toBe("lean");
    } finally { ui.unmount(); }
  });
});
