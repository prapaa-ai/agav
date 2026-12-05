import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { DisplayMessage } from "../components/message-list.js";
import type { AgavConfig } from "../config/config.js";

// The exit guard (#1189): a single idle Ctrl+C with an unsent draft keeps the
// draft and asks for a second press; a second press within the guard window
// exits, any other key dismisses the notice, and an empty composer exits at once.
const boundary = vi.hoisted(() => ({
  submit: vi.fn(),
  cancel: vi.fn(),
  handleSubmit: undefined as undefined | ((value: string) => Promise<void>),
  onChange: undefined as undefined | ((value: string) => void),
  busy: false,
}));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../components/input-prompt.js", () => ({ default: (props: any) => {
  boundary.handleSubmit = props.onSubmit;
  boundary.onChange = props.onChange;
  return null;
} }));
vi.mock("../hooks/use-agent.js", () => ({ useAgent: () => {
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  return {
    messages, isLoading: boundary.busy, toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [],
    mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 },
    conversation: { getMessages: () => [] }, submit: boundary.submit,
    addDisplayMessage: (message: DisplayMessage) => setMessages(prev => [...prev, message]),
    cancel: boundary.cancel,
  };
} }));

async function mount() {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 24, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const config: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 1, permissionMode: "ask" };
  const instance = render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  await new Promise(resolve => setTimeout(resolve, 100));
  await instance.waitUntilRenderFlush();
  return {
    instance, stdin,
    output: () => chunks.join("").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ""),
  };
}

const CTRL_C = Buffer.from("\x03");

describe.skipIf(process.platform === "win32")("App exit guard on idle Ctrl+C", () => {
  it("keeps an unsent draft and asks for a second Ctrl+C, then exits on the second press", async () => {
    boundary.busy = false;
    boundary.submit.mockReset().mockResolvedValue(false);
    boundary.cancel.mockReset().mockResolvedValue(undefined);
    const ui = await mount();
    try {
      boundary.onChange!("draft worth keeping");
      await new Promise(resolve => setTimeout(resolve, 100));
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.emit("data", CTRL_C);
      await vi.waitFor(() => expect(ui.output()).toContain("Press Ctrl+C again to exit"));

      let exited = false;
      const exit = ui.instance.waitUntilExit().then(() => { exited = true; });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(exited).toBe(false);

      ui.stdin.emit("data", CTRL_C);
      await exit;
      expect(exited).toBe(true);
    } finally { ui.instance.unmount(); }
  });

  it("dismisses the notice on any other key, so a later Ctrl+C asks again", async () => {
    boundary.busy = false;
    boundary.submit.mockReset().mockResolvedValue(false);
    boundary.cancel.mockReset().mockResolvedValue(undefined);
    const ui = await mount();
    try {
      boundary.onChange!("draft worth keeping");
      await new Promise(resolve => setTimeout(resolve, 100));
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.emit("data", CTRL_C);
      await vi.waitFor(() => expect(ui.output()).toContain("Press Ctrl+C again to exit"));

      // Any other key dismisses the notice, not the draft.
      ui.stdin.emit("data", Buffer.from("a"));
      await new Promise(resolve => setTimeout(resolve, 50));

      let exited = false;
      const exit = ui.instance.waitUntilExit().then(() => { exited = true; });
      ui.stdin.emit("data", CTRL_C);
      await vi.waitFor(() => expect(ui.output().lastIndexOf("Press Ctrl+C again to exit")).toBeGreaterThan(0));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(exited).toBe(false);
      void exit;
    } finally { ui.instance.unmount(); }
  });

  it("exits immediately on Ctrl+C with an empty composer", async () => {
    boundary.busy = false;
    boundary.submit.mockReset().mockResolvedValue(false);
    boundary.cancel.mockReset().mockResolvedValue(undefined);
    const ui = await mount();
    ui.stdin.emit("data", CTRL_C);
    await ui.instance.waitUntilExit();
  });
});
