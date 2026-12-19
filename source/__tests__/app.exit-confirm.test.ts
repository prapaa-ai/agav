import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { expect, it, vi, beforeAll, afterAll } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { useAgent } from "../hooks/use-agent.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { stripAnsi } from "../utils/wrap-text.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};
const NOTICE = "Press ⌃C again to exit";

async function mount() {
  const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 24, fd: 1, isTTY: true, write: () => true }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
  const unmount = vi.spyOn(ink, "unmount");
  const state = { messages: [], toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [], mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 }, error: null, mcpAuthWarning: null, mcpStartupWarnings: [], cancel: vi.fn(async () => undefined), saveDraft: vi.fn(async () => {}) } as unknown as ReturnType<typeof useAgent>;
  vi.mocked(useAgent).mockReturnValue(state);
  ink.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  const output = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput ?? "");
  const key = (value: string) => stdin.emit("data", Buffer.from(value));
  const stop = () => { ink.unmount(); stdoutSpy.mockRestore(); };
  return { output, key, unmount, stop };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 80));

it("asks for a second Ctrl+C before exiting with an unsent draft, and a second press exits", async () => {
  const ui = await mount();
  try {
    ui.key("draft");
    await vi.waitFor(() => expect(ui.output()).toContain("draft"));
    ui.key("\x03");
    await vi.waitFor(() => expect(ui.output()).toContain(NOTICE));
    await settle();
    expect(ui.unmount).not.toHaveBeenCalled();
    expect(ui.output()).toContain("draft");
    ui.key("\x03");
    await vi.waitFor(() => expect(ui.unmount).toHaveBeenCalled());
  } finally { ui.stop(); }
});

it("dismisses the notice on any other key and asks again on the next Ctrl+C", async () => {
  const ui = await mount();
  try {
    ui.key("draft");
    await vi.waitFor(() => expect(ui.output()).toContain("draft"));
    ui.key("\x03");
    await vi.waitFor(() => expect(ui.output()).toContain(NOTICE));
    ui.key("!");
    await vi.waitFor(() => expect(ui.output()).not.toContain(NOTICE));
    expect(ui.output()).toContain("draft!");
    ui.key("\x03");
    await vi.waitFor(() => expect(ui.output()).toContain(NOTICE));
    await settle();
    expect(ui.unmount).not.toHaveBeenCalled();
  } finally { ui.stop(); }
});

it("forgets the first Ctrl+C after a few seconds", async () => {
  const ui = await mount();
  try {
    ui.key("draft");
    await vi.waitFor(() => expect(ui.output()).toContain("draft"));
    ui.key("\x03");
    await vi.waitFor(() => expect(ui.output()).toContain(NOTICE));
    await vi.waitFor(() => expect(ui.output()).not.toContain(NOTICE), { timeout: 5000 });
    expect(ui.unmount).not.toHaveBeenCalled();
  } finally { ui.stop(); }
}, 10000);

it("exits on the first Ctrl+C when the composer is empty", async () => {
  const ui = await mount();
  try {
    await settle();
    ui.key("\x03");
    await vi.waitFor(() => expect(ui.unmount).toHaveBeenCalled());
    expect(ui.output()).not.toContain(NOTICE);
  } finally { ui.stop(); }
});

it("still exits on the first Ctrl+C while a tool confirmation is open", async () => {
  const ui = await mount();
  try {
    const idle = vi.mocked(useAgent).mock.results.at(-1)!.value as ReturnType<typeof useAgent>;
    let state = idle;
    vi.mocked(useAgent).mockImplementation(() => state);
    ui.key("draf");
    await vi.waitFor(() => expect(ui.output()).toContain("draf"));
    // A turn is running and a tool confirmation hides the composer, which still holds the draft.
    state = { ...idle, isLoading: true, pendingConfirmation: { toolName: "run_command", input: { command: "echo confirm-me" }, resolve: vi.fn() } } as unknown as ReturnType<typeof useAgent>;
    ui.key("t");
    await vi.waitFor(() => expect(ui.output()).toContain("confirm-me"));
    ui.key("\x03");
    await vi.waitFor(() => expect(ui.unmount).toHaveBeenCalled());
    expect(ui.output()).not.toContain(NOTICE);
  } finally { ui.stop(); }
});
