import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { useAgent } from "../hooks/use-agent.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { stripAnsi } from "../utils/wrap-text.js";

// `/usage` takes an optional `--json`, so choosing it from the dropdown has to
// complete to `/usage ` and wait instead of running the text report at once.

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

async function mount() {
  const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 40, fd: 1, isTTY: true, write: () => true }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
  vi.mocked(useAgent).mockReturnValue({
    messages: [], toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [], mcpPromptCommands: [], skillCommands: [], agentCommands: [],
    tokenUsage: { inputTokens: 1234, outputTokens: 56, cacheReadTokens: 0, cacheWriteTokens: 0 },
    getUsageAttribution: () => undefined, error: null, mcpAuthWarning: null, mcpStartupWarnings: [],
  } as unknown as ReturnType<typeof useAgent>);
  ink.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  const rows = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput).split("\n");
  const composer = () => rows().find(row => row.startsWith("❯")) ?? "";
  const type = async (text: string) => {
    for (const char of text) {
      stdin.emit("data", Buffer.from(char));
      // eslint-disable-next-line no-await-in-loop
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  await vi.waitFor(() => expect(composer()).toContain("Type a message"));
  return { rows, composer, type, unmount: () => { ink.unmount(); stdoutSpy.mockRestore(); } };
}

const reportShown = (rows: string[]) => rows.some(row => row.includes("Recorded totals"));

describe("/usage completion", () => {
  it.each([["Tab", "\t"], ["Enter", "\r"]])("completes to `/usage ` with the --json hint on %s instead of running the report", async (_name, key) => {
    const ui = await mount();
    try {
      await ui.type("/usa");
      await vi.waitFor(() => expect(ui.rows().some(row => row.includes("/usage") && row.includes("[--json]"))).toBe(true));
      await ui.type(key);
      await vi.waitFor(() => expect(ui.composer()).toMatch(/^❯ \/usage\s+\[--json\]/));
      expect(reportShown(ui.rows())).toBe(false);

      // The flag can now be appended and still produces the JSON report.
      await ui.type("--json\r");
      await vi.waitFor(() => expect(ui.rows().some(row => row.includes('"totals":{"inputTokens":1234'))).toBe(true));
      expect(reportShown(ui.rows())).toBe(false);
    } finally { ui.unmount(); }
  });

  it("still runs the text report when Enter is pressed on a fully typed /usage", async () => {
    const ui = await mount();
    try {
      await ui.type("/usage");
      await vi.waitFor(() => expect(ui.composer()).toContain("/usage"));
      await ui.type("\r");
      await vi.waitFor(() => expect(reportShown(ui.rows())).toBe(true));
      expect(ui.rows().some(row => /Input\s+1\.2k/.test(row))).toBe(true);
      expect(ui.composer()).not.toContain("/usage");
    } finally { ui.unmount(); }
  });

  it("runs the text report from the completed `/usage ` without a flag", async () => {
    const ui = await mount();
    try {
      await ui.type("/usa\t");
      await vi.waitFor(() => expect(ui.composer()).toMatch(/^❯ \/usage\s+\[--json\]/));
      await ui.type("\r");
      await vi.waitFor(() => expect(reportShown(ui.rows())).toBe(true));
    } finally { ui.unmount(); }
  });

  it("keeps running an argument-less command such as /customize on Tab", async () => {
    const ui = await mount();
    try {
      await ui.type("/custo");
      await vi.waitFor(() => expect(ui.rows().some(row => row.includes("/customize"))).toBe(true));
      await ui.type("\t");
      // Either line is printed by /customize itself, so the command ran on Tab.
      await vi.waitFor(() => expect(ui.rows().join("\n")).toMatch(/Customize Agav|Run \/customize in an interactive terminal session/));
      expect(ui.composer()).not.toContain("/customize");
    } finally { ui.unmount(); }
  });
});
