import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS, formatKeybindings } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// The showKeybindings chord prints the same grouped view as /keys.

vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../components/input-prompt.js", () => ({ default: () => null }));
vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn(() => ({
  messages: [], streamingText: "", isLoading: false, subagentStates: [], activePlan: null,
  thinkingText: "", toolCalls: [], loadedPlugins: [], mcpServers: [],
  mcpPromptCommands: [], skillCommands: [], agentCommands: [],
  tokenUsage: { inputTokens: 0, outputTokens: 0 },
  conversation: {},
  addDisplayMessage: () => {}, refreshPlan: () => {}, cancel: () => {}, cancelSubagent: () => {},
  steer: async () => {},
})) }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

const ROWS = 70;
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

beforeAll(() => setKeyLabelStyle({ platform: "pc", glyphs: true }));
afterAll(() => setKeyLabelStyle());

const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
beforeEach(() => { Object.defineProperty(process.stdout, "rows", { configurable: true, value: ROWS }); });
afterEach(() => {
  if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
  else Reflect.deleteProperty(process.stdout, "rows");
});

describe("showKeybindings chord", () => {
  it("prints the grouped /keys view with the overridden binding marked", async () => {
    const keybindings = { ...DEFAULT_KEYBINDINGS, clearScreen: ["ctrl+k ctrl+l"] };
    const chunks: string[] = [];
    const stdout = new EventEmitter() as NodeJS.WriteStream;
    Object.assign(stdout, { isTTY: true, columns: 120, rows: ROWS, write: (text: string) => { chunks.push(text); return true; } });
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
    const instance = render(h(App, { config, keybindings }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
    const settle = async () => { await new Promise(resolve => setTimeout(resolve, 80)); await instance.waitUntilRenderFlush(); };
    const frame = () => stripAnsi(chunks.filter(text => /[a-z]/i.test(stripAnsi(text))).at(-1) ?? "");
    try {
      await settle();
      expect(frame()).not.toContain("Keyboard shortcuts");

      stdin.emit("data", Buffer.from("\x0b"));
      await settle();
      stdin.emit("data", Buffer.from("\x13"));
      await settle();

      const shown = frame().split("\n").map(line => line.trimEnd());
      for (const line of formatKeybindings(keybindings).split("\n")) {
        expect(shown.some(row => row.endsWith(line.trim())), line).toBe(true);
      }
      expect(frame()).toMatch(/clearScreen +Ctrl\+K Ctrl\+L +Clear the screen \(customized\)/);
    } finally {
      instance.unmount();
    }
  });
});
