import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";

// The compaction summary toggles with Ctrl+O, and on macOS with Cmd+O too, the
// same way Cmd presses bound Ctrl shortcuts there.

vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../components/input-prompt.js", () => ({ default: () => null }));
vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn(() => ({
  messages: [], streamingText: "", isLoading: false, subagentStates: [], activePlan: null,
  thinkingText: "", toolCalls: [], loadedPlugins: [], mcpServers: [],
  mcpPromptCommands: [], skillCommands: [], agentCommands: [],
  tokenUsage: { inputTokens: 0, outputTokens: 0 },
  conversation: { lastCompactionSummary: "Summary of the earlier conversation." },
  addDisplayMessage: () => {}, refreshPlan: () => {}, cancel: () => {}, cancelSubagent: () => {},
  steer: async () => {},
})) }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
async function mount() {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 40, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const instance = render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 80)); await instance.waitUntilRenderFlush(); };
  const frame = () => stripAnsi(chunks.filter(text => /[a-z]/i.test(stripAnsi(text))).at(-1) ?? "");
  const press = async (sequence: string) => { stdin.emit("data", Buffer.from(sequence)); await settle(); };
  await settle();
  return { instance, frame, press };
}

const originalPlatform = process.platform;
const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
beforeEach(() => { Object.defineProperty(process.stdout, "rows", { configurable: true, value: 40 }); });
afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
  else Reflect.deleteProperty(process.stdout, "rows");
});

// Kitty keyboard protocol encodings of the letter o (codepoint 111): modifier 5 is Ctrl, 9 is Cmd (super).
const CTRL_O = "\x1b[111;5u";
const CMD_O = "\x1b[111;9u";

describe("compaction summary shortcut", () => {
  it("opens with Ctrl+O on any platform", async () => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    const ui = await mount();
    try {
      expect(ui.frame()).not.toContain("Compaction Summary");
      await ui.press(CTRL_O);
      expect(ui.frame()).toContain("Compaction Summary");
    } finally { ui.instance.unmount(); }
  });

  it("also opens with Cmd+O on macOS, and not elsewhere", async () => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    const mac = await mount();
    try {
      await mac.press(CMD_O);
      expect(mac.frame()).toContain("Compaction Summary");
    } finally { mac.instance.unmount(); }

    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    const linux = await mount();
    try {
      await linux.press(CMD_O);
      expect(linux.frame()).not.toContain("Compaction Summary");
    } finally { linux.instance.unmount(); }
  });
});
