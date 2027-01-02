import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import chalk from "chalk";
import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { DisplayMessage } from "../components/message-list.js";
import type { AgavConfig } from "../config/config.js";

type AgentState = { messages: DisplayMessage[] };

const boundary = vi.hoisted(() => ({
  initial: { messages: [] } as AgentState,
  append: undefined as undefined | ((message: DisplayMessage) => void),
}));

vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../components/input-prompt.js", () => ({ default: () => null }));
vi.mock("../hooks/use-agent.js", () => ({ useAgent: () => {
  const [state, setState] = useState<AgentState>(() => boundary.initial);
  boundary.append = (message) => setState(prev => ({ ...prev, messages: [...prev.messages, message] }));
  return {
    ...state, streamingText: "", thinkingText: "", isLoading: false,
    toolCalls: [], error: undefined, mcpAuthWarning: undefined, mcpStartupWarnings: [],
    pendingConfirmation: undefined, pendingContextWindowRequest: undefined,
    resolveContextWindowRequest: () => {}, requestConfirmation: () => {},
    tokenUsage: { inputTokens: 0, outputTokens: 0 }, loadedPlugins: [], mcpServers: [],
    getMCPAuthenticationRequired: () => false, getMCPServerStatuses: () => ({}),
    authenticateMCPServer: async () => {}, logoutMCPServer: async () => {}, reconnectMCPServer: async () => {},
    mcpPromptCommands: [], skillCommands: [], agentCommands: [], mcpResourceCount: 0, mcpPromptCount: 0,
    subagentStates: [], activePlan: null, refreshPlan: () => {},
    submit: async () => {}, submitToAgent: async () => {}, refreshAgentCommands: () => {},
    addDisplayMessage: boundary.append, cancel: () => {}, detachSession: () => {}, canDetach: false,
    isWorkerAttached: false, steer: async () => {}, cancelSubagent: () => {}, clearMessages: () => {},
    confirmTool: () => {}, getEffectivePermissionMode: () => "ask", effectivePermissionMode: "ask",
    setSessionPermissionMode: () => {}, conversation: { getMessages: () => [] }, toolRegistry: { list: () => [], getSchemas: () => [] },
    saveNow: async () => {}, saveDraft: async () => {}, refreshDisplay: () => {}, addTokenUsage: () => {},
    getUsageAttribution: () => undefined, addUsageAttribution: () => {}, loadSession: async () => {},
    activateSession: async () => {}, renameSession: async () => {}, sessionId: undefined, sessionName: undefined,
    turnStartTime: undefined, lastTurnDurationMs: undefined, outputTokensPerSecond: undefined,
    isGenerationPaused: false, togglePause: () => {}, interveneWhilePaused: () => {}, iterationsBudget: 0,
  };
} }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

async function mount(messages: DisplayMessage[]) {
  boundary.initial = { messages };
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 40, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const keybindings = { ...DEFAULT_KEYBINDINGS, scrollTop: ["ctrl+t"], toggleThinking: [] };
  const instance = render(h(App, { config, keybindings }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    await instance.waitUntilRenderFlush();
  };
  const frame = () => stripAnsi(chunks.filter(text => /[a-z]/i.test(stripAnsi(text))).at(-1) ?? "");
  const key = async (text: string) => { stdin.emit("data", Buffer.from(text)); await settle(); };
  const locate = (label: string) => {
    const lines = frame().split("\n");
    const row = lines.findIndex(line => line.includes(label));
    expect(row, `visible position of ${label}`).toBeGreaterThanOrEqual(0);
    return `${stringWidth(lines[row]!.slice(0, lines[row]!.indexOf(label))) + 1};${row + 1}`;
  };
  const click = async (label: string) => {
    const at = locate(label);
    await key(`\x1b[<0;${at}M\x1b[<0;${at}m`);
  };
  const hover = async (label: string) => key(`\x1b[<35;${locate(label)}M`);
  await settle();
  return { instance, chunks, frame, key, click, hover };
}

function toolMessages(): DisplayMessage[] {
  return Array.from({ length: 20 }, (_, index) => {
    const number = index + 1;
    const tail = number === 1 ? "OLD-TAIL-ONLY" : `TOOL-${number}-TAIL`;
    return {
      id: `tool-${number}`,
      role: "tool",
      content: [`tool ${number} first line`, tail].join("\n"),
      toolName: "file_read",
      toolDisplayName: `Tool ${number}`,
      toolInput: { path: `file-${number}.txt` },
    };
  });
}

describe("tool detail panel in App", () => {
  it("opens recent results with the keyboard shortcut", async () => {
    const ui = await mount(toolMessages());
    try {
      await ui.key("\x0b"); await ui.key("\x05");
      expect(ui.frame()).toContain("TOOL-20-TAIL");
      expect(ui.frame()).not.toContain("OLD-TAIL-ONLY");
    } finally { ui.instance.unmount(); }
  });

  it("opens a clicked older result, scrolls the panel into view, then restores recent results with the shortcut", async () => {
    const ui = await mount(toolMessages());
    try {
      await ui.key("\x14"); // test binding for scrollTop
      expect(ui.frame()).toContain("Tool 1");
      expect(ui.chunks.join("")).toContain("\x1b[?1003h");

      await ui.click("Tool 1");
      await vi.waitFor(() => expect(ui.frame()).toContain("Tool Output Details"));
      expect(ui.frame()).toContain("OLD-TAIL-ONLY");
      expect(ui.frame()).not.toContain("TOOL-12-TAIL");

      // The first toggle closes the focused panel; the next opens the recent-results view.
      await ui.key("\x0b"); await ui.key("\x05");
      expect(ui.frame()).not.toContain("OLD-TAIL-ONLY");
      await ui.key("\x0b"); await ui.key("\x05");
      await vi.waitFor(() => expect(ui.frame()).toContain("TOOL-20-TAIL"));
      expect(ui.frame()).not.toContain("OLD-TAIL-ONLY");
    } finally {
      ui.instance.unmount();
    }
  });

  it("expands the clicked one of two shell results from the recent view and closes with the shortcut", async () => {
    const shell = (id: string, count: number): DisplayMessage => ({
      id, role: "tool", toolName: "run_command", toolInput: { command: "make" },
      content: Array.from({ length: count }, (_, index) => `${id} line ${index + 1}.`).join("\n"),
    });
    const previousLevel = chalk.level;
    chalk.level = 1;
    const ui = await mount([shell("first", 42), shell("second", 35)]);
    try {
      await ui.key("\x0b"); await ui.key("\x05");
      expect(ui.frame()).toContain("Show 5 more lines");
      for (let i = 0; i < 40 && !ui.frame().includes("Show 12 more lines"); i++) await ui.key("\x1b[1;5A");

      const beforeHover = ui.chunks.length;
      await ui.hover("Show 12 more lines");
      expect(ui.chunks.slice(beforeHover).join("")).toMatch(/\x1b\[7m[^\n]*Show 12 more lines/);

      await ui.click("Show 12 more lines");
      expect(ui.frame()).toContain("first line 42.");
      expect(ui.frame()).not.toContain("second line 30.");
      expect(ui.frame()).not.toMatch(/Show \d+ more/);

      await ui.key("\x0b"); await ui.key("\x05");
      expect(ui.frame()).not.toContain("first line 42.");
      expect(ui.frame()).not.toContain("Tool Output Details");
    } finally {
      ui.instance.unmount();
      chalk.level = previousLevel;
    }
  }, 15000);
});
