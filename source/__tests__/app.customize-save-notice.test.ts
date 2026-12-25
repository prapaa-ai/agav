import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createElement as h } from "react";
import { expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import { saveStatusBarLayout, type AgavConfig } from "../config/config.js";

const boundary = vi.hoisted(() => ({ customize: undefined as any, saveError: null as Error | null, backupPath: undefined as string | undefined }));
vi.mock("../components/customize-tui.js", () => ({
  CustomizeTUI: (props: unknown) => { boundary.customize = props; return null; },
}));
vi.mock("../config/config.js", async original => ({
  ...await original<typeof import("../config/config.js")>(),
  saveStatusBarLayout: vi.fn(async () => { if (boundary.saveError) throw boundary.saveError; return boundary.backupPath; }),
}));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));
vi.mock("../hooks/use-agent.js", () => ({ useAgent: () => ({
  messages: [], isLoading: false, toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [],
  mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 },
  pendingConfirmation: null, confirmTool: vi.fn(), conversation: { getMessages: () => [] }, submit: vi.fn(), cancel: vi.fn(),
}) }));

const config: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 1, permissionMode: "ask" };
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

/** Mount App, run `body` with a helper that saves a layout through /customize, then always clean up. */
async function withApp(body: (ui: { customize: (saveError: Error | null) => Promise<void>; frame: () => string }) => Promise<void>) {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  vi.mocked(saveStatusBarLayout).mockClear();
  const chunks: string[] = [];
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 120, rows: 30,
    write: (s: string) => { chunks.push(s); return true; } }) as unknown as NodeJS.WriteStream;
  const stream = Object.assign(new PassThrough(), { isTTY: true, isRaw: false,
    setRawMode(value: boolean) { this.isRaw = value; return this; } });
  const instance = render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }), {
    stdout, stdin: stream as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false,
  });
  const settle = async () => { await new Promise(r => setTimeout(r, 100)); await instance.waitUntilRenderFlush(); };
  /** The newest painted frame, without escape sequences. */
  const frame = () => stripAnsi(chunks.filter(text => /[a-z]/i.test(stripAnsi(text))).at(-1) ?? "");
  const customize = async (saveError: Error | null) => {
    boundary.saveError = saveError;
    boundary.customize = undefined;
    stream.write("/customize"); await settle();
    stream.write("\r"); await settle();
    expect(boundary.customize).toBeDefined();
    boundary.customize.onExit({ rows: [] });
    await settle();
  };
  try {
    await settle();
    await body({ customize, frame });
  } finally {
    instance.unmount();
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty); else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}

it("tells the user when a customized layout could not be saved, naming the error code", async () => {
  await withApp(async ui => {
    await ui.customize(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    expect(saveStatusBarLayout).toHaveBeenCalledTimes(1);
    expect(ui.frame()).toContain("Could not save the status bar layout (EACCES). It applies to this session only.");
  });
});

it("omits the code when the error has none, such as a config lock timeout", async () => {
  await withApp(async ui => {
    await ui.customize(new Error("Could not acquire the Agav config lock."));
    expect(saveStatusBarLayout).toHaveBeenCalledTimes(1);
    expect(ui.frame()).toContain("Could not save the status bar layout. It applies to this session only.");
  });
});

it("stays quiet when the layout is saved", async () => {
  await withApp(async ui => {
    await ui.customize(null);
    expect(saveStatusBarLayout).toHaveBeenCalledTimes(1);
    expect(ui.frame()).not.toContain("Could not save");
  });
});

it("clears the warning once a later save succeeds", async () => {
  await withApp(async ui => {
    await ui.customize(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    expect(ui.frame()).toContain("Could not save the status bar layout (ENOSPC)");
    await ui.customize(null);
    expect(saveStatusBarLayout).toHaveBeenCalledTimes(2);
    expect(ui.frame()).not.toContain("Could not save");
  });
});

it("replaces an earlier warning rather than stacking a second one", async () => {
  await withApp(async ui => {
    await ui.customize(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    // The notice row shows only the newest notice and adds "/notices" once there are more.
    expect(ui.frame()).not.toContain("/notices");
    await ui.customize(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    const frame = ui.frame();
    expect(frame).toContain("Could not save the status bar layout (EACCES)");
    expect(frame).not.toContain("/notices");
  });
});

it("says where a broken config.json was backed up before the layout was saved", async () => {
  boundary.backupPath = "/home/dev/.agav/config.json.bak-2026-01-02T03-04-05-006Z";
  try {
    await withApp(async ui => {
      await ui.customize(null);
      const frame = ui.frame();
      expect(frame).toContain("The invalid config.json was kept as config.json.bak-2026-01-02T03-04-05-006Z");
      expect(frame).not.toContain("Could not save");
    });
  } finally {
    boundary.backupPath = undefined;
  }
});
