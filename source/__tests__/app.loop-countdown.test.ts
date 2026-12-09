import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { useAgent } from "../hooks/use-agent.js";
import { loopCommand, stopActiveLoop } from "../commands/loop.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import type { CommandContext } from "../commands/types.js";
import { stripAnsi } from "../utils/wrap-text.js";

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

afterEach(() => {
  stopActiveLoop();
  vi.useRealTimers();
});

/** Mount the app with a fake Date clock and return helpers to redraw and read the screen rows. */
async function mountApp() {
  // Pin only the clock; the app's own timers stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T10:00:00.000Z"));
  const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 24, fd: 1, isTTY: true, write: () => true }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
  const state = { messages: [], toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [], mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 }, error: null, mcpAuthWarning: null, mcpStartupWarnings: [] } as unknown as ReturnType<typeof useAgent>;
  vi.mocked(useAgent).mockReturnValue(state);
  const draw = () => ink.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  const rows = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput).split("\n");
  const unmount = () => {
    ink.unmount();
    stdoutSpy.mockRestore();
  };
  draw();
  await vi.waitFor(() => expect(rows().some(row => row.includes("anthropic/mock"))).toBe(true));
  return { draw, rows, unmount };
}

it("shows the time until the next loop tick in the footer loop line", async () => {
  const { draw, rows, unmount } = await mountApp();
  try {
    expect(rows().some(row => row.includes("Loop:"))).toBe(false);

    await loopCommand.execute("5m check status", { handleSubmit: vi.fn() } as unknown as CommandContext);
    draw();
    await vi.waitFor(() => expect(rows().map(row => row.trim())).toContain('⟳ Loop: "check status" every 5m (tick #0) · next in 5m 0s'));

    vi.setSystemTime(new Date("2026-12-08T10:01:48.000Z"));
    draw();
    await vi.waitFor(() => expect(rows().map(row => row.trim())).toContain('⟳ Loop: "check status" every 5m (tick #0) · next in 3m 12s'));
  } finally {
    unmount();
  }
});

it("keeps the footer loop line on one row for a multiline prompt", async () => {
  const { draw, rows, unmount } = await mountApp();
  try {
    await loopCommand.execute("5m check:\n- [ ] tests\n    indented  item", { handleSubmit: vi.fn() } as unknown as CommandContext);
    draw();
    await vi.waitFor(() => expect(rows().map(row => row.trim())).toContain('⟳ Loop: "check: - [ ] tests indented item" every 5m (tick #0) · next in 5m 0s'));
  } finally {
    unmount();
  }
});

it("keeps a long footer loop prompt on a single footer row", async () => {
  const { draw, rows, unmount } = await mountApp();
  try {
    const prompt = "review ".repeat(20).trim();
    await loopCommand.execute(`5m ${prompt}`, { handleSubmit: vi.fn() } as unknown as CommandContext);
    draw();
    await vi.waitFor(() => {
      const loopRows = rows().filter(row => row.includes("Loop:"));
      expect(loopRows).toHaveLength(1);
      expect(loopRows[0]!.trim().startsWith('⟳ Loop: "review review')).toBe(true);
    });
  } finally {
    unmount();
  }
});
