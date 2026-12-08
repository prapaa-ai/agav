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

async function renderPanel(tools: DisplayMessage[]) {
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
  const instance = render(h(ToolDetailPanel, { tools, closeKey: "ctrl+k ctrl+e" }), {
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

describe("tool detail panel renders the full edit diff", () => {
  it("shows lines past the transcript's 40-line preview with no truncation", async () => {
    const frame = await renderPanel([diffMessage(60)]);
    expect(frame).toContain("line 60");
    expect(frame).not.toContain("more lines");
  });
});
