import { EventEmitter } from "node:events";
import { basename } from "node:path";
import { createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { useAgent } from "../hooks/use-agent.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { resolvedCwd } from "../utils/fs.js";

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

let ink: Ink | undefined;
afterEach(() => { ink?.unmount(); ink = undefined; });

function mount(terminalTitle: { set: (title: string) => void; restore: () => void }) {
  const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 24, fd: 1, isTTY: true, write: () => true }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const state = { messages: [], toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [], mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 }, error: null, mcpAuthWarning: null, mcpStartupWarnings: [], isLoading: false, pendingConfirmation: null, pendingContextWindowRequest: null, sessionName: undefined } as unknown as ReturnType<typeof useAgent>;
  return (patch: Partial<typeof state> = {}) => {
    Object.assign(state, patch);
    vi.mocked(useAgent).mockReturnValue({ ...state });
    ink!.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS, terminalTitle }));
  };
}

it("titles the terminal with the session and its activity as they change", async () => {
  const set = vi.fn();
  const draw = mount({ set, restore: vi.fn() });
  const last = () => set.mock.calls.at(-1)?.[0];
  const project = basename(resolvedCwd());

  draw();
  await vi.waitFor(() => expect(last()).toBe(`Agav · ${project}`));
  draw({ isLoading: true });
  await vi.waitFor(() => expect(last()).toBe(`… Agav · ${project}`));
  draw({ pendingConfirmation: { toolName: "write_file", input: { path: "a.txt" } } as never });
  await vi.waitFor(() => expect(last()).toBe(`! Agav · ${project}`));
  draw({ pendingConfirmation: null });
  await vi.waitFor(() => expect(last()).toBe(`… Agav · ${project}`));
  draw({ pendingContextWindowRequest: { model: "m" } as never });
  await vi.waitFor(() => expect(last()).toBe(`! Agav · ${project}`));
  draw({ pendingContextWindowRequest: null, isLoading: false, sessionName: "fix login" });
  await vi.waitFor(() => expect(last()).toBe("Agav · fix login"));
  draw({ sessionName: undefined });
  await vi.waitFor(() => expect(last()).toBe(`Agav · ${project}`));
});
