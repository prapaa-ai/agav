import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, it, expect } from "vitest";

import render from "../ink/render.js";
import MessageList, { TOOL_DETAIL_RECENT_COUNT } from "../components/message-list.js";
import type { DisplayMessage } from "../components/message-list.js";

// Covers the MessageList side of the "open a tool result in the detail panel"
// wiring: clicking a tool result row must call onOpenToolDetail with that
// result's id. (The app.tsx side — handleOpenToolDetail and the toggle
// shortcut clearing focusedToolId — is not exercised here.)

const ROWS = 20;
const COLS = 60;

type FakeStdout = NodeJS.WriteStream & { chunks: string[] };

const makeStdout = (): FakeStdout => {
  const emitter = new EventEmitter() as unknown as FakeStdout;
  emitter.chunks = [];
  emitter.isTTY = true;
  emitter.columns = COLS;
  emitter.rows = ROWS;
  emitter.write = ((data: string) => {
    emitter.chunks.push(data);
    return true;
  }) as FakeStdout["write"];
  return emitter;
};

const makeStdin = (): NodeJS.ReadStream => {
  const emitter = new EventEmitter() as unknown as NodeJS.ReadStream;
  emitter.isTTY = true;
  emitter.setRawMode = (() => emitter) as NodeJS.ReadStream["setRawMode"];
  emitter.resume = (() => emitter) as NodeJS.ReadStream["resume"];
  emitter.pause = (() => emitter) as NodeJS.ReadStream["pause"];
  emitter.read = (() => null) as NodeJS.ReadStream["read"];
  return emitter;
};

const settle = async (instance: { waitUntilRenderFlush: () => Promise<void> }) => {
  for (let i = 0; i < 4; i++) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
    // eslint-disable-next-line no-await-in-loop
    await instance.waitUntilRenderFlush();
  }
};

const clickAt = async (
  instance: { waitUntilRenderFlush: () => Promise<void> },
  stdin: NodeJS.ReadStream,
  column: number,
  row: number,
) => {
  const at = `0;${column + 1};${row + 1}`;
  stdin.emit("data", Buffer.from(`\x1b[<${at}M`));
  stdin.emit("data", Buffer.from(`\x1b[<${at}m`));
  await settle(instance);
};

describe("clicking a tool result row in the transcript", () => {
  it("enables pointer-motion tracking while clickable tool rows are present", async () => {
    const stdout = makeStdout();
    const stdin = makeStdin();
    const instance = render(
      h(MessageList, {
        messages: [{ id: "tool-1", role: "tool", content: "hello", toolName: "shell" }],
        toolDetailKey: "ctrl+o",
        columns: COLS,
        onOpenToolDetail: () => {},
      }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    await settle(instance);

    expect(stdout.chunks.join("")).toContain("\x1b[?1003h");
    instance.unmount();
  });

  it("shows a click hint for older diffs outside the recent-results shortcut", async () => {
    const stdout = makeStdout();
    const stdin = makeStdin();
    const messages: DisplayMessage[] = Array.from({ length: TOOL_DETAIL_RECENT_COUNT + 1 }, (_, index) => ({
      id: `edit-${index}`,
      role: "tool",
      content: `Edited file-${index}.ts`,
      toolName: "file_edit",
      toolInput: { file_path: `file-${index}.ts` },
      diffLines: Array.from({ length: 41 }, (__, line) => ({ type: "add" as const, lineNo: line + 1, text: `line ${line + 1}` })),
    }));
    const instance = render(
      h(MessageList, { messages, toolDetailKey: "ctrl+o", columns: COLS, onOpenToolDetail: () => {} }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    await settle(instance);

    expect(stdout.chunks.join("")).toContain("click to view all");
    expect(stdout.chunks.join("")).toContain("ctrl+o to view all");
    instance.unmount();
  });

  it("calls onOpenToolDetail with that tool result's id", async () => {
    const stdout = makeStdout();
    const stdin = makeStdin();
    const opened: string[] = [];

    const messages: DisplayMessage[] = [
      { id: "tool-1", role: "tool", content: "hello", toolName: "shell", toolInput: { command: "echo hello" } },
    ];

    const instance = render(
      h(MessageList, {
        messages,
        toolDetailKey: "ctrl+o",
        columns: COLS,
        onOpenToolDetail: (id: string) => { opened.push(id); },
      }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    await settle(instance);

    // Row 0 is the "✓ Shell output" header line, which is the clickable target.
    await clickAt(instance, stdin, 2, 0);

    expect(opened).toEqual(["tool-1"]);
    instance.unmount();
  }, 15000);
});
