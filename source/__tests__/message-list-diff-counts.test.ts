import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import chalk from "chalk";
import { afterEach, describe, expect, it } from "vitest";
import render from "../ink/render.js";
import MessageList, { type DisplayMessage } from "../components/message-list.js";
import { loadTheme } from "../config/theme.js";
import type { DiffLine } from "../utils/diff.js";

async function renderRaw(messages: DisplayMessage[]): Promise<string> {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 80;
  stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof stdout.write;
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode;
  stdin.resume = (() => stdin) as typeof stdin.resume;
  stdin.pause = (() => stdin) as typeof stdin.pause;
  stdin.read = (() => null) as typeof stdin.read;
  const instance = render(h(MessageList, { messages, columns: 100, toolDetailKey: "ctrl+o" }), {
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

const editResult = (diffLines: DiffLine[], extra: Partial<DisplayMessage> = {}): DisplayMessage => ({
  id: "t1",
  role: "tool",
  content: "notes.txt",
  toolName: "edit_file",
  toolInput: { path: "notes.txt" },
  diffLines,
  ...extra,
});

const lines = (type: DiffLine["type"], count: number, from = 1): DiffLine[] =>
  Array.from({ length: count }, (_, i) => ({ type, lineNo: from + i, text: `${type} ${from + i}` }));

describe("edit result line counts", () => {
  const chalkLevel = chalk.level;

  afterEach(() => {
    chalk.level = chalkLevel;
    loadTheme({});
  });

  it("shows added and removed counts next to the label", async () => {
    const raw = await renderRaw([editResult([
      { type: "context", lineNo: 1, text: "keep" },
      ...lines("remove", 1, 2),
      ...lines("add", 3, 2),
    ])]);
    expect(rows(raw)).toContain("  └─ Edit File +3 −1 notes.txt notes.txt");
  });

  it("counts the whole diff when the preview is cut off", async () => {
    const raw = await renderRaw([editResult([...lines("remove", 30), ...lines("add", 55)])]);
    const frame = rows(raw);
    expect(frame).toContain("  └─ Edit File +55 −30 notes.txt notes.txt");
    // The preview itself is unchanged: 40 lines, then the remainder.
    expect(frame).toContain("     ... 45 more lines · ctrl+o to view all");
    expect(frame.filter((row) => /^\s*\d+ [+-] /.test(row))).toHaveLength(40);
  });

  it("omits a side that is zero", async () => {
    const added = rows(await renderRaw([editResult(lines("add", 2))]));
    expect(added).toContain("  └─ Edit File +2 notes.txt notes.txt");

    const removed = rows(await renderRaw([editResult(lines("remove", 4))]));
    expect(removed).toContain("  └─ Edit File −4 notes.txt notes.txt");

    const neither = rows(await renderRaw([editResult(lines("context", 2))]));
    expect(neither).toContain("  └─ Edit File notes.txt notes.txt");
  });

  it("keeps the MCP server next to the label", async () => {
    const raw = await renderRaw([editResult([...lines("remove", 1), ...lines("add", 1)], {
      toolName: "files__patch",
      toolInput: undefined,
    })]);
    expect(rows(raw)).toContain("  └─ Patch (MCP: files) +1 −1 notes.txt");
  });

  it("colors the counts like diff lines in the active theme", async () => {
    // chalk paints nothing without a detected colour terminal under vitest.
    chalk.level = 3;
    loadTheme({ diffAddBg: "#010203", diffAddFg: "#0a0b0c", diffRemoveBg: "#040506", diffRemoveFg: "#0d0e0f" });
    const raw = await renderRaw([editResult([...lines("remove", 7), ...lines("add", 9)])]);
    const painted = raw.split("\n");
    const label = painted.find((row) => stripAnsi(row).includes("└─ Edit File")) ?? "";
    const addStyle = "\x1b[48;2;1;2;3m\x1b[38;2;10;11;12m";
    const removeStyle = "\x1b[48;2;4;5;6m\x1b[38;2;13;14;15m";
    expect(label).toContain(`${addStyle}+9\x1b[39m\x1b[49m`);
    expect(label).toContain(`${removeStyle}−7\x1b[39m\x1b[49m`);
    // Same paint as the diff rows below it.
    expect(painted.find((row) => stripAnsi(row).includes("+ add 1"))).toContain(addStyle);
    expect(painted.find((row) => stripAnsi(row).includes("- remove 1"))).toContain(removeStyle);
  });
});
