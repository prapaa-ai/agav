import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { useAgent } from "../hooks/use-agent.js";
import { useVoiceInput } from "../hooks/use-voice-input.js";
import { DEFAULT_KEYBINDINGS, type Keybindings } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { stripAnsi } from "../utils/wrap-text.js";
import {
  DISABLE_BRACKETED_PASTE,
  DISABLE_MOUSE_TRACKING,
  ENABLE_BRACKETED_PASTE,
  ENABLE_MOUSE_TRACKING,
  ENTER_ALT_SCREEN,
  ERASE_SCROLLBACK,
  EXIT_ALT_SCREEN,
} from "../ink/termio/dec.js";

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../hooks/use-voice-input.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/use-voice-input.js")>();
  return { ...actual, useVoiceInput: vi.fn(actual.useVoiceInput) };
});
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};
const CTRL_Z = "\x1a";
// Kitty keyboard protocol: "z" with the super (Cmd) modifier.
const SUPER_Z = "\x1b[122;9u";
const KITTY_PUSH = "\x1b[>1u";
const KITTY_POP = "\x1b[<u";
const BUSY_NOTICE = "Can't suspend while a turn or confirmation is active.";
const WINDOWS_NOTICE = "Suspending to the shell isn't supported on Windows.";
const NOT_A_JOB_NOTICE = "Agav isn't running as a shell job here, so Ctrl+Z can't suspend it.";

afterEach(() => {
  vi.restoreAllMocks();
  process.removeAllListeners("SIGCONT");
});

async function mount(keybindings: Keybindings = DEFAULT_KEYBINDINGS) {
  const chunks: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    columns: 80, rows: 24, fd: 1, isTTY: true,
    write: (data: string) => { chunks.push(String(data)); return true; },
  }) as unknown as typeof process.stdout;
  const setRawMode = vi.fn();
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode, resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: true, maxFps: 30, kittyKeyboard: { mode: "enabled" } });
  const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
  // A real stop returns from kill() only after `fg`; model that by moving the
  // clock past the wait.
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementationOnce(() => now + 1000);
    return true;
  });
  const idle = { messages: [], toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [], mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 }, error: null, mcpAuthWarning: null, mcpStartupWarnings: [], cancel: vi.fn(async () => undefined), saveDraft: vi.fn(async () => {}) } as unknown as ReturnType<typeof useAgent>;
  let state = idle;
  vi.mocked(useAgent).mockImplementation(() => state);
  ink.render(h(App, { config, keybindings }));
  const output = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput ?? "");
  const key = (value: string) => stdin.emit("data", Buffer.from(value));
  const setState = (next: Partial<ReturnType<typeof useAgent>>) => { state = { ...idle, ...next } as ReturnType<typeof useAgent>; };
  const stop = () => { ink.unmount(); stdoutSpy.mockRestore(); };
  return { output, key, kill, chunks, setRawMode, setState, stop };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 80));

it.skipIf(process.platform === "win32")("stops with SIGTSTP on Ctrl+Z when idle and restores the terminal and draft on SIGCONT", async () => {
  const ui = await mount();
  try {
    ui.key("draft");
    await vi.waitFor(() => expect(ui.output()).toContain("draft"));
    ui.chunks.length = 0;

    ui.key(CTRL_Z);
    await vi.waitFor(() => expect(ui.kill).toHaveBeenCalledWith(0, "SIGTSTP"));
    const handoff = ui.chunks.join("");
    expect(handoff).toContain(EXIT_ALT_SCREEN);
    expect(handoff).toContain(DISABLE_BRACKETED_PASTE);
    expect(handoff).toContain(DISABLE_MOUSE_TRACKING);
    expect(handoff).toContain(KITTY_POP);
    expect(ui.setRawMode).toHaveBeenLastCalledWith(false);

    // The shell, or whatever ran while Agav was stopped, leaves the main screen
    // with bracketed paste off.
    ui.chunks.length = 0;
    process.stdout.write(EXIT_ALT_SCREEN + DISABLE_BRACKETED_PASTE);
    ui.chunks.length = 0;
    process.emit("SIGCONT", "SIGCONT");

    const resumed = ui.chunks.join("");
    expect(resumed).toContain(ENTER_ALT_SCREEN);
    expect(resumed).toContain(ENABLE_BRACKETED_PASTE);
    expect(resumed).toContain(ENABLE_MOUSE_TRACKING);
    expect(resumed).toContain(KITTY_PUSH);
    expect(resumed.indexOf(ENTER_ALT_SCREEN)).toBeLessThan(resumed.indexOf(ERASE_SCROLLBACK));
    expect(ui.setRawMode).toHaveBeenLastCalledWith(true);
    expect(stripAnsi(resumed)).toContain("draft");
    expect(process.listenerCount("SIGCONT")).toBe(0);

    // Typing still reaches the same composer.
    ui.key("!");
    await vi.waitFor(() => expect(ui.output()).toContain("draft!"));
  } finally { ui.stop(); }
});

it.skipIf(process.platform === "win32")("resumes the terminal and shows a notice when the kernel discards the stop", async () => {
  const ui = await mount();
  // In an orphaned process group SIGTSTP is discarded: kill() returns at once
  // and no SIGCONT follows.
  ui.kill.mockImplementation(() => true);
  try {
    ui.key("draft");
    await vi.waitFor(() => expect(ui.output()).toContain("draft"));
    ui.chunks.length = 0;

    ui.key(CTRL_Z);
    await vi.waitFor(() => expect(ui.kill).toHaveBeenCalledWith(0, "SIGTSTP"));
    const output = ui.chunks.join("");
    expect(output.indexOf(EXIT_ALT_SCREEN)).toBeLessThan(output.lastIndexOf(ENTER_ALT_SCREEN));
    expect(ui.setRawMode).toHaveBeenLastCalledWith(true);
    expect(process.listenerCount("SIGCONT")).toBe(0);
    await vi.waitFor(() => expect(ui.output()).toContain(NOT_A_JOB_NOTICE));

    ui.key("!");
    await vi.waitFor(() => expect(ui.output()).toContain("draft!"));
  } finally { ui.stop(); }
});

it.skipIf(process.platform === "win32")("shows a notice instead of suspending while a turn is running", async () => {
  const ui = await mount();
  try {
    ui.setState({ isLoading: true } as Partial<ReturnType<typeof useAgent>>);
    ui.key("x");
    await settle();
    ui.key(CTRL_Z);
    await vi.waitFor(() => expect(ui.output()).toContain(BUSY_NOTICE));
    expect(ui.kill).not.toHaveBeenCalled();
  } finally { ui.stop(); }
});

it.skipIf(process.platform === "win32")("shows a notice instead of suspending while a tool confirmation is open", async () => {
  const ui = await mount();
  try {
    ui.setState({ pendingConfirmation: { toolName: "run_command", input: { command: "echo confirm-me" }, resolve: vi.fn() } } as unknown as Partial<ReturnType<typeof useAgent>>);
    ui.key("x");
    await vi.waitFor(() => expect(ui.output()).toContain("confirm-me"));
    ui.key(CTRL_Z);
    await vi.waitFor(() => expect(ui.output()).toContain(BUSY_NOTICE));
    expect(ui.kill).not.toHaveBeenCalled();
  } finally { ui.stop(); }
});

it.skipIf(process.platform === "win32")("does not suspend on Cmd+Z forwarded as super", async () => {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  const ui = await mount();
  try {
    await settle();
    ui.key(SUPER_Z);
    await settle();
    expect(ui.kill).not.toHaveBeenCalled();
    expect(ui.output()).not.toContain(BUSY_NOTICE);
  } finally { ui.stop(); platform.mockRestore(); }
});

it.skipIf(process.platform === "win32")("does not suspend while voice input is recording", async () => {
  const cancel = vi.fn();
  const recording = { phase: "recording", level: 0, partialText: "", elapsedSeconds: 1, model: null, downloadedBytes: 0, confirmDownload: vi.fn(), start: vi.fn(), stop: vi.fn(), cancel, isActive: () => true } as unknown as ReturnType<typeof useVoiceInput>;
  vi.mocked(useVoiceInput).mockImplementation(() => recording);
  const ui = await mount();
  try {
    await settle();
    ui.key(CTRL_Z);
    await settle();
    expect(ui.kill).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  } finally { ui.stop(); vi.mocked(useVoiceInput).mockRestore(); }
});

it("shows a notice instead of suspending on Windows", async () => {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const ui = await mount();
  try {
    await settle();
    ui.key(CTRL_Z);
    await vi.waitFor(() => expect(ui.output()).toContain(WINDOWS_NOTICE));
    expect(ui.kill).not.toHaveBeenCalled();
  } finally { ui.stop(); platform.mockRestore(); }
});

it.skipIf(process.platform === "win32")("follows a rebound suspend action", async () => {
  const ui = await mount({ ...DEFAULT_KEYBINDINGS, suspend: ["ctrl+k ctrl+z"] });
  try {
    await settle();
    ui.key(CTRL_Z);
    await settle();
    expect(ui.kill).not.toHaveBeenCalled();
    ui.key("\x0b");
    ui.key(CTRL_Z);
    await vi.waitFor(() => expect(ui.kill).toHaveBeenCalledWith(0, "SIGTSTP"));
    process.emit("SIGCONT", "SIGCONT");
  } finally { ui.stop(); }
});
