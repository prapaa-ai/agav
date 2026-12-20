import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import render from "../ink/render.js";
import MessageList, { type DisplayMessage } from "../components/message-list.js";

async function renderRaw(
  messages: DisplayMessage[],
  extra: Partial<Parameters<typeof MessageList>[0]> = {},
): Promise<string> {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 80;
  stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof stdout.write;
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode;
  stdin.resume = (() => stdin) as typeof stdin.resume;
  stdin.pause = (() => stdin) as typeof stdin.pause;
  stdin.read = (() => null) as typeof stdin.read;
  const instance = render(h(MessageList, { messages, columns: 120, toolDetailKey: "ctrl+o", ...extra }), {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 80));
    await instance.waitUntilRenderFlush();
    return chunks.join("");
  } finally {
    instance.unmount();
  }
}

const stripAnsi = (s: string) => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
const rows = (raw: string) => stripAnsi(raw).split("\n").map((row) => row.trimEnd());

describe("MessageList finished tool duration", () => {
  it("shows duration for slow tool calls (>= 3s) in the same format as the live timer", async () => {
    const raw = await renderRaw([
      {
        id: "t-slow-1",
        role: "tool",
        content: "all tests passed",
        toolName: "run_command",
        toolInput: { command: "npm test" },
        toolDurationMs: 112_000,
      },
      {
        id: "t-slow-2",
        role: "tool",
        content: "line 1\nline 2",
        toolName: "fetch_url",
        toolInput: { url: "https://example.com" },
        toolDurationMs: 3_000,
      },
    ]);

    const lines = rows(raw);
    expect(lines).toContain("  └─ Shell npm test (1m 52s)");
    expect(lines).toContain("  └─ Fetch URL https://example.com (2 lines) (3.0s)");
  });

  it("omits duration for fast tool calls (< 3s) and saved entries without a duration", async () => {
    const raw = await renderRaw([
      {
        id: "t-fast",
        role: "tool",
        content: "ok",
        toolName: "run_command",
        toolInput: { command: "echo hi" },
        toolDurationMs: 2_999,
      },
      {
        id: "t-saved",
        role: "tool",
        content: "ok",
        toolName: "run_command",
        toolInput: { command: "pwd" },
      },
    ]);

    const lines = rows(raw);
    expect(lines).toContain("  └─ Shell echo hi");
    expect(lines).toContain("  └─ Shell pwd");
  });

  it("shows duration on diff and image tool headers and includes it in transcript search", async () => {
    let matchCount = 0;
    const raw = await renderRaw([
      {
        id: "t-diff",
        role: "tool",
        content: "notes.txt",
        toolName: "edit_file",
        toolInput: { path: "notes.txt" },
        diffLines: [{ type: "remove", lineNo: 1, text: "a" }, { type: "add", lineNo: 1, text: "b" }],
        toolDurationMs: 4_500,
      },
      {
        id: "t-image",
        role: "tool",
        content: "chart.png",
        toolName: "image",
        toolDurationMs: 5_200,
      },
    ], {
      highlight: { query: "(4.5s)", occurrence: 0 },
      onMatchLayout: ({ count }) => { matchCount = count; },
    });

    const lines = rows(raw);
    expect(lines).toContain("  └─ Edit File +1 −1 notes.txt notes.txt (4.5s)");
    expect(lines).toContain("  └─ Image chart.png (5.2s)");
    expect(matchCount).toBe(1);
  });
});
