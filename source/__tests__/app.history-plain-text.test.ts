import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { DisplayMessage } from "../components/message-list.js";
import type { AgavConfig } from "../config/config.js";
import type { SessionRecord } from "../config/history.js";

// /history list output is rendered by App's system-message area, which switches
// to Markdown for long, Markdown-looking text. Session titles are user data, so a
// title with ``` used to turn the whole listing into Markdown and strip the `*`s
// from a legacy ID like `notes*draft*2024`, which then no longer matched /resume.

const boundary = vi.hoisted(() => ({
  submit: undefined as undefined | ((text: string) => Promise<void>),
  sessions: [] as SessionRecord[],
}));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../components/input-prompt.js", () => ({ default: (props: { onSubmit: (text: string) => Promise<void> }) => {
  boundary.submit = props.onSubmit;
  return null;
} }));
vi.mock("../config/history.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/history.js")>(),
  listSessions: vi.fn(async () => boundary.sessions),
}));
vi.mock("../hooks/use-agent.js", () => ({ useAgent: vi.fn(() => {
  const [messages] = useState<DisplayMessage[]>([]);
  return {
    messages, streamingText: "", isLoading: false, subagentStates: [], activePlan: null,
    thinkingText: "", toolCalls: [], loadedPlugins: [], mcpServers: [],
    mcpPromptCommands: [], skillCommands: [], agentCommands: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0 }, conversation: {},
    addDisplayMessage: () => {}, refreshPlan: () => {}, cancel: () => {}, cancelSubagent: () => {},
    steer: async () => {},
  };
}) }));

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
async function mount() {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 120, rows: 40, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const instance = render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 80));
    await instance.waitUntilRenderFlush();
  };
  const frame = () => stripAnsi(chunks.filter(text => /[a-z]/i.test(stripAnsi(text))).at(-1) ?? "");
  const submit = async (text: string) => { await boundary.submit!(text); await settle(); };
  await settle();
  return { instance, frame, submit };
}

const session = (id: string, title: string): SessionRecord => ({
  id, title, createdAt: "2026-11-17T00:00:00Z", model: "mock", provider: "anthropic", messages: [],
});

const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
beforeEach(() => {
  Object.defineProperty(process.stdout, "rows", { configurable: true, value: 40 });
  boundary.submit = undefined;
  boundary.sessions = [
    session("notes*draft*2024", "Fix the ```build``` script"),
    session("3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f", "Investigate flaky tests in the CI pipeline"),
    session("archive_0_session", "An ordinary session title that is long enough"),
  ];
});
afterEach(() => {
  if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
  else Reflect.deleteProperty(process.stdout, "rows");
});

describe("/history list rendering", () => {
  it("shows full IDs and titles exactly as stored, even when a title would make the listing Markdown", async () => {
    const ui = await mount();
    try {
      await ui.submit("/history list --full-ids");
      const frame = ui.frame();
      expect(frame).toContain("notes*draft*2024 · Fix the ```build``` script · 0 messages");
      expect(frame).toContain("3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f · Investigate flaky tests in the CI pipeline · 0 messages");
      expect(frame).toContain("archive_0_session · An ordinary session title that is long enough · 0 messages");
    } finally { ui.instance.unmount(); }
  });
});
