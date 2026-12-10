import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import InputPrompt from "../components/input-prompt.js";
import { useAgent } from "../hooks/use-agent.js";
import { DEFAULT_KEYBINDINGS, type Keybindings } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import type { DisplayMessage } from "../components/message-list.js";
import { stripAnsi } from "../utils/wrap-text.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

// An action unbound with `[]` has no key to show, so the on-screen hints that
// would name it are left out instead of rendering a blank shortcut.

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

const messages: DisplayMessage[] = [
  { id: "1", role: "user", content: "Go" },
  { id: "2", role: "tool", toolName: "read_file", toolInput: { path: "a.ts" }, content: "ok" },
  { id: "3", role: "assistant", content: "Finished reading" },
  {
    id: "4", role: "assistant", content: "",
    plan: { goal: "Ship it", createdAt: "2026-01-01T00:00:00.000Z", currentStep: 1, steps: [{ id: 1, title: "First step", description: "", status: "in_progress" }] },
  },
];

async function withFrame(element: ReturnType<typeof h>, check: (frame: () => string) => Promise<void>) {
  const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 40, fd: 1, isTTY: true, write: () => true }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
  try {
    ink.render(element);
    await check(() => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput));
  } finally {
    ink.unmount();
    stdoutSpy.mockRestore();
  }
}

const renderApp = (keybindings: Keybindings, check: (frame: () => string) => Promise<void>) => {
  const state = { messages, toolCalls: [], subagentStates: [], loadedPlugins: [], mcpServers: [], mcpPromptCommands: [], skillCommands: [], agentCommands: [], tokenUsage: { inputTokens: 0, outputTokens: 0 }, error: null, mcpAuthWarning: null, mcpStartupWarnings: [] } as unknown as ReturnType<typeof useAgent>;
  vi.mocked(useAgent).mockReturnValue(state);
  return withFrame(h(App, { config, keybindings }), check);
};

const renderPrompt = (keybindings: Keybindings, check: (frame: () => string) => Promise<void>) =>
  withFrame(h(InputPrompt, { value: "first\nsecond", onChange: () => {}, onSubmit: () => {}, keybindings }), check);

describe("hints for unbound shortcuts", () => {
  it("shows the tool and plan detail hints with their default keys", async () => {
    await renderApp(DEFAULT_KEYBINDINGS, async frame => {
      await vi.waitFor(() => expect(frame()).toContain("Finished reading"));
      expect(frame()).toContain("(⌃K ⌃E to expand tools)");
      expect(frame()).toContain("⌃G full plan");
    });
  });

  it("omits the tool and plan detail hints when their actions are unbound", async () => {
    await renderApp({ ...DEFAULT_KEYBINDINGS, toggleToolDetail: [], togglePlanDetail: [] }, async frame => {
      await vi.waitFor(() => expect(frame()).toContain("Finished reading"));
      expect(frame()).toContain("First step");
      expect(frame()).not.toContain("to expand tools");
      expect(frame()).not.toContain("full plan");
    });
  });

  it("drops the newline key from the multi-line prompt footer when newline is unbound", async () => {
    await renderPrompt(DEFAULT_KEYBINDINGS, async frame => {
      await vi.waitFor(() => expect(frame()).toContain("send"));
      expect(frame()).toMatch(/send · \S.* newline/);
    });
    await renderPrompt({ ...DEFAULT_KEYBINDINGS, newline: [] }, async frame => {
      await vi.waitFor(() => expect(frame()).toContain("send"));
      expect(frame()).toContain("↑↓ move");
      expect(frame()).not.toContain("newline");
    });
  });
});
