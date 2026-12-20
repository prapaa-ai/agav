import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { useAgent } from "../hooks/use-agent.js";
import { DEFAULT_KEYBINDINGS, GLOBAL_ACTIONS, KeybindingResolver, formatKeybindings, type Keybindings } from "../config/keybindings.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";
import type { AgavConfig } from "../config/config.js";
import type { DisplayMessage } from "../components/message-list.js";
import type { KeybindingAction } from "../config/keybindings.js";

// Repro for prapaa-ai/agav#1327 "Search the conversation transcript".
//
// Agav runs in the alternate screen, so transcript text that scrolled out of
// view is unreachable by the terminal's own find. The expected behaviour is a
// `findInTranscript` keybinding action (ctrl+f by default, configurable, listed
// in the keybindings overview) that opens a search bar: typing jumps to the
// first match and highlights it, Enter / ↓ step to the next match, Shift+Enter /
// ↑ to the previous one, with a "N of M" count, and Escape closes the bar and
// returns to the scroll position the user came from. The search covers the
// visible message text case-insensitively, including collapsed prompts and
// tool previews.

vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));

// Pin how keys are written so the overview assertion reads the same on every
// platform and terminal.
beforeAll(() => setKeyLabelStyle({ platform: "pc", glyphs: false }));
afterAll(() => setKeyLabelStyle());

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

const NO_KEY = {
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
  return: false, escape: false, ctrl: false, shift: false,
  tab: false, backspace: false, delete: false, meta: false, super: false,
};

// The scroll shortcuts are rebound to single bytes so the test can drive the
// document without sending the multi-modifier default strokes. Ctrl+T is
// toggleThinking by default, so that action is unbound to free the stroke.
const keybindings = { ...DEFAULT_KEYBINDINGS, scrollTop: ["ctrl+t"], scrollBottom: ["ctrl+n"], toggleThinking: [] };

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

/** A transcript long enough that the early matches sit well above the viewport. */
function transcript(): DisplayMessage[] {
  const messages: DisplayMessage[] = [];
  const filler = (index: number) => [
    { id: `u${index}`, role: "user", content: `question ${index} about the build setup` },
    { id: `a${index}`, role: "assistant", content: `answer ${index}: the build setup is fine` },
  ] as DisplayMessage[];
  messages.push({ id: "head", role: "user", content: "HEAD-MARKER first prompt" });
  // A prompt long enough to collapse behind "… N more lines". Only its first
  // rows are visible message text; the hidden rows are not.
  const lines = Array.from({ length: 20 }, (_, line) => `detail line ${line} of the long prompt`);
  lines[1] = "the first needle alpha is in a collapsed prompt";
  lines[17] = "the needle hidden is past the collapse";
  messages.push({ id: "u-long", role: "user", content: lines.join("\n") });
  messages.push({ id: "a-long", role: "assistant", content: "answer 3: acknowledged the long prompt" });
  for (let index = 0; index < 30; index++) {
    if (index === 3) {
      continue;
    } else if (index === 14) {
      messages.push({ id: "u14", role: "user", content: "question 14 about the build setup" });
      messages.push({ id: "a14", role: "assistant", content: "answer 14: the second NEEDLE beta is here" });
    } else if (index === 22) {
      messages.push({ id: "u22", role: "user", content: "question 22 about the build setup" });
      messages.push({ id: "t22", role: "tool", toolName: "read_file", toolInput: { path: "needle-gamma.ts" }, content: "export const gamma = 3;" });
      messages.push({ id: "a22", role: "assistant", content: "answer 22: read the file" });
    } else if (index === 29) {
      messages.push({ id: "u29", role: "user", content: "question 29 about the build setup" });
      messages.push({ id: "a29", role: "assistant", content: "TAIL-MARKER the newest answer" });
    } else {
      messages.push(...filler(index));
    }
  }
  return messages;
}

const agentState = {
  messages: transcript(), streamingText: "", thinkingText: "", isLoading: false,
  toolCalls: [], error: undefined, mcpAuthWarning: undefined, mcpStartupWarnings: [],
  pendingConfirmation: undefined, pendingContextWindowRequest: undefined,
  resolveContextWindowRequest: () => {}, requestConfirmation: () => {},
  tokenUsage: { inputTokens: 0, outputTokens: 0 }, loadedPlugins: [], mcpServers: [],
  getMCPAuthenticationRequired: () => false, getMCPServerStatuses: () => ({}),
  authenticateMCPServer: async () => {}, logoutMCPServer: async () => {}, reconnectMCPServer: async () => {},
  mcpPromptCommands: [], skillCommands: [], agentCommands: [], mcpResourceCount: 0, mcpPromptCount: 0,
  subagentStates: [], activePlan: null, refreshPlan: () => {},
  submit: vi.fn(), submitToAgent: vi.fn(), refreshAgentCommands: () => {},
  addDisplayMessage: vi.fn(), cancel: () => {}, detachSession: () => {}, canDetach: false,
  isWorkerAttached: false, steer: async () => {}, cancelSubagent: () => {}, clearMessages: () => {},
  confirmTool: () => {}, getEffectivePermissionMode: () => "ask", effectivePermissionMode: "ask",
  setSessionPermissionMode: () => {}, conversation: { getMessages: () => [] }, toolRegistry: { list: () => [], getSchemas: () => [] },
  saveNow: async () => {}, saveDraft: async () => {}, refreshDisplay: () => {}, addTokenUsage: () => {},
  getUsageAttribution: () => undefined, addUsageAttribution: () => {}, loadSession: async () => {},
  activateSession: async () => {}, renameSession: async () => {}, sessionId: undefined, sessionName: undefined,
  turnStartTime: undefined, lastTurnDurationMs: undefined, outputTokensPerSecond: undefined,
  isGenerationPaused: false, togglePause: () => {}, interveneWhilePaused: async () => true, iterationsBudget: 0,
} as unknown as ReturnType<typeof useAgent>;

async function mount(messages: DisplayMessage[] = transcript(), keybindingOverrides: Partial<Keybindings> = {}) {
  vi.mocked(useAgent).mockReturnValue({ ...agentState, messages } as unknown as ReturnType<typeof useAgent>);
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 40, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const instance = render(h(App, { config, keybindings: { ...keybindings, ...keybindingOverrides } }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    await instance.waitUntilRenderFlush();
  };
  /** The newest painted frame, escape sequences included. */
  const raw = () => chunks.filter(text => /[a-z]/i.test(stripAnsi(text))).at(-1) ?? "";
  /** The newest painted frame as plain rows joined with newlines. */
  const frame = () => stripAnsi(raw());
  /** The single row containing `text`, escape sequences included. */
  const rowWith = (text: string) => raw().split("\n").find(line => line.includes(text)) ?? "";
  const key = async (text: string) => { stdin.emit("data", Buffer.from(text)); await settle(); };
  const click = async (column: number, row: number) => {
    for (const packet of [`\x1b[<0;${column};${row}M`, `\x1b[<0;${column};${row}m`]) {
      stdin.emit("data", Buffer.from(packet));
    }
    await settle();
  };
  const count = () => frame().match(/\b(\d+) of (\d+)\b/)?.[0];
  await settle();
  return { instance, frame, rowWith, key, click, count };
}

describe("findInTranscript keybinding", () => {
  it("is a global action bound to ctrl+f by default and listed in the keybindings overview", () => {
    // `as unknown`: the action does not exist yet, which is the first failure.
    const action = "findInTranscript" as unknown as KeybindingAction;
    expect(DEFAULT_KEYBINDINGS[action]).toEqual(["ctrl+f"]);
    expect(GLOBAL_ACTIONS).toContain(action);

    const resolver = new KeybindingResolver(DEFAULT_KEYBINDINGS, GLOBAL_ACTIONS);
    expect(resolver.feed("f", { ...NO_KEY, ctrl: true })).toMatchObject({ action, pending: false });

    const overview = formatKeybindings(DEFAULT_KEYBINDINGS).split("\n");
    expect(overview.find((line) => /^\s+findInTranscript\s/.test(line))).toContain("Ctrl+F");
  });
});

describe("jump to bottom control", () => {
  it("shows the configured shortcut when scrolled up and clears on click or scrollBottom", async () => {
    const ui = await mount();
    try {
      expect(ui.frame()).not.toContain("Jump to bottom");

      await ui.key("\x14"); // scrollTop (test binding)
      const scrolledUp = ui.frame();
      expect(scrolledUp).toContain("HEAD-MARKER");
      expect(scrolledUp).toContain("↓ Jump to bottom · Ctrl+N");
      const markerRow = scrolledUp.split("\n").findIndex(line => line.includes("↓ Jump to bottom"));
      expect(markerRow).toBeGreaterThanOrEqual(0);

      await ui.click(10, markerRow + 1);
      expect(ui.frame()).not.toContain("Jump to bottom");
      expect(ui.frame()).toContain("TAIL-MARKER");

      await ui.key("\x14"); // scrollTop again
      expect(ui.frame()).toContain("↓ Jump to bottom · Ctrl+N");
      await ui.key("\x0e"); // scrollBottom (test binding)
      expect(ui.frame()).not.toContain("Jump to bottom");
      expect(ui.frame()).toContain("TAIL-MARKER");
    } finally {
      ui.instance.unmount();
    }
  });

  it("omits the shortcut when scrollBottom is unbound", async () => {
    const ui = await mount(transcript(), { scrollBottom: [] });
    try {
      await ui.key("\x14"); // scrollTop still bound in the test config
      const frame = ui.frame();
      expect(frame).toContain("↓ Jump to bottom");
      expect(frame).not.toContain("Ctrl+N");
      expect(frame).not.toMatch(/Jump to bottom ·/);
    } finally {
      ui.instance.unmount();
    }
  });
});

describe("find in transcript", () => {
  it("opens on ctrl+f, jumps to the first off-screen match, steps through matches and restores the view on Escape", async () => {
    const ui = await mount();
    try {
      // Parked on the newest message; the first match is far above the viewport.
      expect(ui.frame()).toContain("TAIL-MARKER");
      expect(ui.frame()).not.toContain("needle alpha");

      // How the first match is painted as ordinary transcript text.
      await ui.key("\x14"); // scrollTop (test binding)
      expect(ui.frame()).toContain("HEAD-MARKER");
      const plainRow = ui.rowWith("needle alpha");
      expect(plainRow).not.toBe("");
      await ui.key("\x0e"); // scrollBottom (test binding)
      expect(ui.frame()).toContain("TAIL-MARKER");
      expect(ui.frame()).not.toContain("needle alpha");

      await ui.key("\x06"); // ctrl+f
      await ui.key("needle");
      expect(ui.count()).toBe("1 of 3");
      expect(ui.frame()).toContain("needle alpha");
      expect(ui.frame()).not.toContain("TAIL-MARKER");
      // The current match is highlighted: the same visible text, painted differently.
      const litRow = ui.rowWith("needle alpha");
      expect(stripAnsi(litRow).trimEnd()).toBe(stripAnsi(plainRow).trimEnd());
      expect(litRow).not.toBe(plainRow);

      await ui.key("\r"); // Enter → next
      expect(ui.count()).toBe("2 of 3");
      expect(ui.frame()).toContain("NEEDLE beta"); // case-insensitive

      await ui.key("\x1b[B"); // ↓ → next, found in a tool preview
      expect(ui.count()).toBe("3 of 3");
      expect(ui.frame()).toContain("needle-gamma.ts");

      await ui.key("\x1b[A"); // ↑ → previous
      expect(ui.count()).toBe("2 of 3");

      await ui.key("\x1b[13;2u"); // Shift+Enter → previous
      expect(ui.count()).toBe("1 of 3");
      expect(ui.frame()).toContain("needle alpha");

      await ui.key("\x1b"); // Escape closes the bar and returns to where the user was
      expect(ui.count()).toBeUndefined();
      expect(ui.frame()).toContain("TAIL-MARKER");
      expect(ui.frame()).not.toContain("needle alpha");
      expect(ui.rowWith("needle alpha")).toBe("");
      // The query belonged to the search bar, not the composer.
      expect(ui.frame()).toContain("Type a message...");
    } finally {
      ui.instance.unmount();
    }
  });

  it("counts matching rows once when a row has multiple occurrences so stepping visibly moves the highlight", async () => {
    const messages: DisplayMessage[] = [
      { id: "u1", role: "user", content: "find needle one and needle two on row one" },
      { id: "a1", role: "assistant", content: "find needle three on row two" },
    ];
    const ui = await mount(messages);
    try {
      const plainRow1 = ui.rowWith("needle one");
      const plainRow2 = ui.rowWith("needle three");
      expect(plainRow1).not.toBe("");
      expect(plainRow2).not.toBe("");

      await ui.key("\x06"); // ctrl+f
      await ui.key("needle");
      expect(ui.count()).toBe("1 of 2");
      expect(ui.rowWith("needle one")).not.toBe(plainRow1);
      expect(ui.rowWith("needle three")).toBe(plainRow2);

      await ui.key("\r"); // Enter → next row
      expect(ui.count()).toBe("2 of 2");
      expect(ui.rowWith("needle one")).toBe(plainRow1);
      expect(ui.rowWith("needle three")).not.toBe(plainRow2);

      await ui.key("\x1b[13;2u"); // Shift+Enter → previous row
      expect(ui.count()).toBe("1 of 2");
      expect(ui.rowWith("needle one")).not.toBe(plainRow1);
      expect(ui.rowWith("needle three")).toBe(plainRow2);
    } finally {
      ui.instance.unmount();
    }
  });
});
