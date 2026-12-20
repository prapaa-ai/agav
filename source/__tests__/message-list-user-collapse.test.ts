import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, it, expect } from "vitest";

import render from "../ink/render.js";
import MessageList from "../components/message-list.js";
import type { DisplayMessage } from "../components/message-list.js";

const ROWS = 40;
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

const longPrompt = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");

describe("collapsing long user prompts", () => {
  it("shows a 'more lines' toggle and hides the tail of a long prompt until clicked", async () => {
    const stdout = makeStdout();
    const stdin = makeStdin();
    const messages: DisplayMessage[] = [{ id: "u1", role: "user", content: longPrompt }];

    const instance = render(
      h(MessageList, { messages, toolDetailKey: "ctrl+o", columns: COLS }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    await settle(instance);

    const collapsed = stdout.chunks.join("");
    expect(collapsed).toContain("line 12");
    expect(collapsed).not.toContain("line 13");
    expect(collapsed).toContain("18 more lines");

    // Row 0 is the margin above the band, row 1 the band's top padding, rows 2..13 the first 12 lines, row 14 the toggle.
    const at = `0;${4 + 1};${14 + 1}`;
    stdin.emit("data", Buffer.from(`\x1b[<${at}M`));
    stdin.emit("data", Buffer.from(`\x1b[<${at}m`));
    await settle(instance);

    expect(stdout.chunks.join("")).toContain("line 30");
    expect(stdout.chunks.join("")).toContain("show less");

    instance.unmount();
  }, 15000);

  it("does not collapse a 13-row prompt, but collapses a 14-row prompt with 2 hidden lines", async () => {
    const thirteen = Array.from({ length: 13 }, (_, i) => `row ${i + 1}`).join("\n");
    const fourteen = Array.from({ length: 14 }, (_, i) => `row ${i + 1}`).join("\n");

    const renderPrompt = async (content: string) => {
      const stdout = makeStdout();
      const stdin = makeStdin();
      const messages: DisplayMessage[] = [{ id: "u1", role: "user", content }];
      const instance = render(
        h(MessageList, { messages, toolDetailKey: "ctrl+o", columns: COLS }),
        { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
      );
      await settle(instance);
      const painted = stdout.chunks.join("");
      instance.unmount();
      return painted;
    };

    const boundary = await renderPrompt(thirteen);
    expect(boundary).toContain("row 13");
    expect(boundary).not.toContain("more lines");

    const over = await renderPrompt(fourteen);
    expect(over).not.toContain("row 13");
    expect(over).toContain("2 more lines");
  }, 15000);

  it("leaves a short prompt unchanged, with no toggle row", async () => {
    const stdout = makeStdout();
    const stdin = makeStdin();
    const messages: DisplayMessage[] = [{ id: "u1", role: "user", content: "line 1\nline 2" }];

    const instance = render(
      h(MessageList, { messages, toolDetailKey: "ctrl+o", columns: COLS }),
      { stdout, stdin, patchConsole: false, exitOnCtrlC: false },
    );
    await settle(instance);

    const painted = stdout.chunks.join("");
    expect(painted).toContain("line 2");
    expect(painted).not.toContain("more lines");

    instance.unmount();
  });
});
