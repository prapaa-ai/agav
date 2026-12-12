import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createElement as h } from "react";
import { expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";

const boundary = vi.hoisted(() => ({ customize: undefined as any, fail: true }));
vi.mock("../components/customize-tui.js", () => ({
  CustomizeTUI: (props: unknown) => { boundary.customize = props; return null; },
}));
vi.mock("../config/config.js", async original => ({
  ...await original<typeof import("../config/config.js")>(),
  saveStatusBarLayout: vi.fn(async () => { if (boundary.fail) throw new Error("disk full"); }),
}));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));
vi.mock("../hooks/use-agent.js", () => ({ useAgent: () => ({
  messages: [], isLoading: false, toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [],
  mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 },
  pendingConfirmation: null, confirmTool: vi.fn(), conversation: { getMessages: () => [] }, submit: vi.fn(), cancel: vi.fn(),
}) }));

const config: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 1, permissionMode: "ask" };

async function openAndSave() {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  boundary.customize = undefined;
  let output = "";
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 120, rows: 30,
    write: (s: string) => { output += s; return true; } }) as unknown as NodeJS.WriteStream;
  const stream = Object.assign(new PassThrough(), { isTTY: true, isRaw: false,
    setRawMode(value: boolean) { this.isRaw = value; return this; } });
  const instance = render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }), {
    stdout, stdin: stream as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false,
  });
  const settle = async () => { await new Promise(r => setTimeout(r, 100)); await instance.waitUntilRenderFlush(); };
  await settle();
  stream.write("/customize"); await settle();
  stream.write("\r"); await settle();
  expect(boundary.customize).toBeDefined();
  boundary.customize.onExit({ rows: [] });
  await settle();
  instance.unmount();
  if (tty) Object.defineProperty(process.stdin, "isTTY", tty); else delete (process.stdin as { isTTY?: boolean }).isTTY;
  return output;
}

it("tells the user when a customized layout could not be saved", async () => {
  boundary.fail = true;
  expect(await openAndSave()).toContain("Could not save the status bar layout");
});

it("stays quiet when the layout is saved", async () => {
  boundary.fail = false;
  expect(await openAndSave()).not.toContain("Could not save");
});
