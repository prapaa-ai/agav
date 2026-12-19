import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { useAgent } from "../hooks/use-agent.js";
import { CommandRegistry } from "../commands/registry.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { stripAnsi } from "../utils/wrap-text.js";

// Built-in commands with a fixed first argument declare it, and the composer
// completes it from the real registry without running the command.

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
    tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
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

const shown = (rows: string[], text: string) => rows.some(row => row.includes(text));

describe("slash command argument completion", () => {
  it.each([["Tab", "\t"], ["Enter", "\r"]])("completes `/effort h` to `/effort high ` on %s and runs it only on the next Enter", async (_name, key) => {
    const ui = await mount();
    try {
      await ui.type("/effort h");
      await vi.waitFor(() => expect(ui.rows().some(row => row.trim() === "high")).toBe(true));
      await ui.type(key);
      await vi.waitFor(() => expect(ui.composer()).toMatch(/^❯ \/effort high\s*$/));
      expect(shown(ui.rows(), "Effort changed")).toBe(false);
      expect(shown(ui.rows(), "Invalid effort level")).toBe(false);

      await ui.type("\r");
      await vi.waitFor(() => expect(shown(ui.rows(), "Effort changed to: high")).toBe(true));
    } finally { ui.unmount(); }
  });

  it("still runs the bare command from the completed `/effort `", async () => {
    const ui = await mount();
    try {
      await ui.type("/eff\t");
      await vi.waitFor(() => expect(ui.composer()).toMatch(/^❯ \/effort\s+\[minimal\|low\|medium\|high\|max\]/));
      await ui.type("\r");
      await vi.waitFor(() => expect(shown(ui.rows(), "Reasoning effort")).toBe(true));
      expect(ui.rows().find(row => row.includes("❯ low "))).toContain("· current");
    } finally { ui.unmount(); }
  });
});

describe("declared argument choices", () => {
  const commands = new CommandRegistry().list();

  it.each([
    ["effort", ["minimal", "low", "medium", "high", "max"]],
    ["permission", ["ask", "auto-accept", "deny-writes"]],
    ["plan", ["list", "show", "clear"]],
    ["memory", ["list", "add", "search", "show", "delete", "rename", "clear", "path"]],
    ["steer", ["list", "remove", "clear"]],
    ["schedule", ["list", "add", "remove", "enable", "disable", "update", "run"]],
    ["undo", ["list", "show"]],
  ])("/%s declares %j", (name, choices) => {
    expect(commands.find(command => command.name === name)?.argumentChoices).toEqual(choices);
  });

  it("only declares choices that the command's own usage text lists", () => {
    const declaring = commands.filter(command => command.argumentChoices);
    expect(declaring.length).toBeGreaterThan(0);
    for (const command of declaring) {
      for (const choice of command.argumentChoices!) {
        expect(command.usage, `/${command.name} ${choice}`).toContain(`/${command.name} ${choice}`);
      }
    }
  });

  it("leaves free-form commands without choices", () => {
    for (const name of ["name", "usage", "remember", "model"]) {
      expect(commands.find(command => command.name === name)?.argumentChoices).toBeUndefined();
    }
  });
});
