import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import render from "../ink/render.js";
import ToolDetailPanel from "../components/tool-detail-panel.js";
import type { DisplayMessage } from "../components/message-list.js";

function diffMessage(count: number): DisplayMessage {
  const diffLines = Array.from({ length: count }, (_, i) => ({
    type: "add" as const,
    lineNo: i + 1,
    text: `line ${i + 1}`,
  }));
  return {
    id: "edit-1",
    role: "tool",
    content: "Edited big.ts",
    toolName: "file_edit",
    toolInput: { file_path: "big.ts" },
    diffLines,
  };
}

async function renderPanel(tools: DisplayMessage[], focusedId: string | null) {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = 200;
  stdout.rows = 24;
  stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof stdout.write;
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode;
  stdin.resume = (() => stdin) as typeof stdin.resume;
  stdin.pause = (() => stdin) as typeof stdin.pause;
  stdin.read = (() => null) as typeof stdin.read;
  const instance = render(h(ToolDetailPanel, { tools, focusedId, closeKey: "ctrl+k ctrl+e" }), {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 80));
    await instance.waitUntilRenderFlush();
    const stripAnsi = (s: string) => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    const frame = chunks.map(stripAnsi).filter((s) => s.includes("Tool Output Details")).at(-1) ?? "";
    return frame;
  } finally {
    instance.unmount();
  }
}

function toolMessage(id: string, lineCount: number): DisplayMessage {
  return {
    id,
    role: "tool",
    content: Array.from({ length: lineCount }, (_, i) => `${id} line ${i + 1}`).join("\n"),
    toolName: "shell",
    toolInput: { command: `echo ${id}` },
  };
}

describe("tool detail panel focused on one tool result", () => {
  it("shows an older tool's full output when it is focused", async () => {
    const tools = [toolMessage("old", 35), ...Array.from({ length: 5 }, (_, i) => toolMessage(`recent-${i}`, 1))];
    const frame = await renderPanel(tools, "old");
    expect(frame).toContain("old line 35");
    expect(frame).not.toContain("recent-0");
  });

  it("shows the full output beyond the former 500-line limit", async () => {
    const frame = await renderPanel([toolMessage("huge", 501)], "huge");
    expect(frame).toContain("huge line 501");
    expect(frame).not.toContain("more lines");
  });

  it("shows the full diff beyond the former 500-line limit", async () => {
    const frame = await renderPanel([diffMessage(501)], "edit-1");
    expect(frame).toContain("line 501");
    expect(frame).not.toContain("more lines");
  });
});

describe("expansion control on previewed tool results", () => {
  it("offers the omitted lines of a truncated preview", async () => {
    const frame = await renderPanel([toolMessage("long", 150)], null);
    expect(frame).toContain("long line 30");
    expect(frame).not.toContain("long line 31");
    expect(frame).toContain("Show 120 more lines");
  });

  it("uses the singular for one omitted line", async () => {
    const frame = await renderPanel([toolMessage("long", 31)], null);
    expect(frame).toMatch(/Show 1 more line(?!s)/);
  });

  it("shows no control on short, diff or focused results", async () => {
    const recent = await renderPanel([toolMessage("short", 30), diffMessage(60)], null);
    expect(recent).toContain("short line 30");
    expect(recent).toContain("line 60");
    expect(recent).not.toMatch(/Show \d+ more/);

    const focused = await renderPanel([toolMessage("long", 150)], "long");
    expect(focused).toContain("long line 150");
    expect(focused).not.toMatch(/Show \d+ more/);
  });
});
