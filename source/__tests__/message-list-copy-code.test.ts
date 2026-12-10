import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, it, expect } from "vitest";

import render from "../ink/render.js";
import MessageList from "../components/message-list.js";
import type { DisplayMessage } from "../components/message-list.js";
import { renderMarkdown } from "../components/markdown-text.js";
import { completeFencedBlocks } from "../commands/copy.js";
import { locateCodeBlockRows } from "../utils/code-block-rows.js";

const ROWS = 30;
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

const locate = (text: string, width = 58) => locateCodeBlockRows(text, renderMarkdown(text), width);

describe("locateCodeBlockRows", () => {
  it("finds the first row of each complete fenced block", () => {
    const text = "Intro\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\nBetween\n\n```sh\nnpm test\n```\n";
    const rows = locate(text);
    const lines = renderMarkdown(text).split("\n");
    expect(rows.map((r) => r.index)).toEqual([1, 2]);
    expect(lines[rows[0].row]).toContain("const a = 1;");
    expect(lines[rows[1].row]).toContain("npm test");
  });

  it("numbers blocks the way /copy code does, skipping unclosed and indented code", () => {
    const text = "    indented\n\n```\nfirst\n```\n\n~~~\nsecond\n~~~\n\n```\nunclosed\n";
    expect(completeFencedBlocks(text)).toEqual(["first", "second"]);
    const rows = locate(text);
    const lines = renderMarkdown(text).split("\n");
    expect(rows.map((r) => r.index)).toEqual([1, 2]);
    expect(lines[rows[0].row]).toContain("first");
    expect(lines[rows[1].row]).toContain("second");
  });

  it("does not let a fenced block claim an indented block with the same text", () => {
    const text = "    same\n\ntext\n\n```\nsame\n```\n";
    const rows = locate(text);
    const lines = renderMarkdown(text).split("\n");
    expect(rows).toHaveLength(1);
    expect(rows[0].row).toBe(lines.lastIndexOf(lines.filter((l) => l.trim() === "same").at(-1)!));
  });

  it("counts wrapped rows of earlier lines", () => {
    const long = "word ".repeat(40).trim();
    const text = `${long}\n\n\`\`\`\ncode\n\`\`\`\n`;
    const [block] = locate(text, 30);
    const wide = locate(text, 200)[0];
    expect(block.row).toBeGreaterThan(wide.row);
  });

  it("returns nothing without a complete fence", () => {
    expect(locate("plain text\n\n```\nunclosed\n")).toEqual([]);
  });
});

describe("copy control on fenced code blocks", () => {
  const content = "Run this:\n\n```sh\nnpm   install\n  indented && echo \"$HOME\"\n```\n\nThen:\n\n```\nnpm test\n```\n";

  const mount = async (messages: DisplayMessage[], onCopyCode: ((text: string) => void) | undefined) => {
    const stdout = makeStdout();
    const stdin = makeStdin();
    const instance = render(
      h(MessageList, { messages, toolDetailKey: "ctrl+o", columns: COLS, onCopyCode }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    await settle(instance);
    return { instance, stdin, stdout };
  };

  /** Click the right edge of every row, collecting what each click copied. */
  const clickRightEdge = async (ctx: Awaited<ReturnType<typeof mount>>, copied: string[]) => {
    const byRow: Record<number, string[]> = {};
    for (let row = 0; row < 14; row++) {
      const before = copied.length;
      // eslint-disable-next-line no-await-in-loop
      await clickAt(ctx.instance, ctx.stdin, COLS - 2, row);
      if (copied.length > before) byRow[row] = copied.slice(before);
    }
    return byRow;
  };

  it("copies the raw text of the clicked block", async () => {
    const copied: string[] = [];
    const ctx = await mount([{ id: "a1", role: "assistant", content }], (text) => copied.push(text));
    const byRow = await clickRightEdge(ctx, copied);
    ctx.instance.unmount();

    expect(Object.values(byRow)).toEqual([
      ['npm   install\n  indented && echo "$HOME"'],
      ["npm test"],
    ]);
    expect(copied).toEqual(completeFencedBlocks(content));
  });

  it("shows no control when no copy handler is given", async () => {
    const ctx = await mount([{ id: "a1", role: "assistant", content }], undefined);
    const frames = ctx.stdout.chunks.join("");
    ctx.instance.unmount();
    expect(frames).not.toContain("copy");
  });

  it("shows the control on assistant replies only", async () => {
    const copied: string[] = [];
    const ctx = await mount([{ id: "s1", role: "system", content: "```\nx\n```" }], (text) => copied.push(text));
    const byRow = await clickRightEdge(ctx, copied);
    ctx.instance.unmount();
    expect(byRow).toEqual({});
  });
});

describe("locateCodeBlockRows anchoring", () => {
  const rowsOf = (text: string, width = 58) => {
    const lines = renderMarkdown(text).split("\n");
    return { lines, rows: locateCodeBlockRows(text, renderMarkdown(text), width) };
  };

  it("does not attach the control to prose that ends with the block's first line", () => {
    const text = "First, run npm install\n\n```sh\nnpm install\n```\n\nThen start it.\n\n```sh\nnpm start\n```\n";
    const { lines, rows } = rowsOf(text);
    expect(rows).toHaveLength(2);
    expect(lines[rows[0].row].trim()).toBe("npm install");
    expect(lines[rows[0].row]).not.toContain("First");
    expect(lines[rows[1].row].trim()).toBe("npm start");
  });

  it("places a block whose first line also appears inside an earlier block", () => {
    const text = "```\nfoo()\nbar()\n```\n\n```\nbar()\n```\n";
    const { lines, rows } = rowsOf(text);
    expect(rows).toHaveLength(2);
    expect(lines[rows[0].row].trim()).toBe("foo()");
    expect(rows[1].row).toBe(lines.lastIndexOf(lines.filter((l) => l.trim() === "bar()").at(-1)!));
  });

  it("matches blocks with a blank line inside", () => {
    const { lines, rows } = rowsOf("```\na\n\nb\n```\n\n```\nc\n```\n");
    expect(rows).toHaveLength(2);
    expect(lines[rows[1].row].trim()).toBe("c");
  });

  it("is not fooled by prose ending in a closing brace", () => {
    const { lines, rows } = rowsOf("Ends like this: }\n\n```js\nf({a}\n}\n```\n");
    expect(rows).toHaveLength(1);
    expect(lines[rows[0].row].trim()).toBe("f({a}");
  });
});
