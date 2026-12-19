import { PassThrough } from "node:stream";
import { createElement, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import StreamingResponse from "../components/streaming-response.js";
import { Lexer } from "marked";
import render from "../ink/render.js";

async function expectResponse(props: Partial<ComponentProps<typeof StreamingResponse>>, expected: string) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const instance = render(createElement(StreamingResponse, {
    text: "", thinkingText: "x".repeat(1234), isLoading: true, ...props,
  }), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false });
  try {
    await vi.waitFor(() => {
      expect(output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")).toContain(expected);
    });
  } finally {
    instance.unmount();
  }
}

it.each([
  [{ thinkingShortcut: "Ctrl+T" }, "Thinking (1,234 chars) · Ctrl+T to show"],
  [{ thinkingShortcut: "Ctrl+G", showThinking: true }, "Thinking (1,234 chars) · Ctrl+G to hide"],
  [{ thinkingShortcut: "" }, "Thinking (1,234 chars)..."],
  [{ thinkingShortcut: "Ctrl+T", isPaused: true }, "Paused (1234 chars)..."],
  [{ thinkingShortcut: "Ctrl+T", thinkingText: "" }, "Thinking..."],
])("renders the thinking state for %j", async (props, expected) => {
  await expectResponse(props, expected);
});

it("re-renders only the growing end of a long streamed reply", async () => {
  const blocks = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of the reply, with **bold** text and enough words to fill the line.\n\n- point ${i}\n\n`);
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const element = (text: string) => createElement(StreamingResponse, { text, thinkingText: "", isLoading: true });
  const instance = render(element(""), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false });
  const lexed = vi.spyOn(Lexer, "lex");
  try {
    let text = "";
    for (const block of blocks) {
      text += block;
      lexed.mockClear();
      instance.rerender(element(text));
      await instance.waitUntilRenderFlush();
    }
    expect(text.length).toBeGreaterThan(3000);
    const lastUpdate = lexed.mock.calls.reduce((sum, [source]) => sum + source.length, 0);
    expect(lastUpdate).toBeGreaterThan(0);
    expect(lastUpdate).toBeLessThan(text.length / 4);
    await vi.waitFor(() => {
      expect(output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")).toContain("• point 39");
    });
  } finally {
    lexed.mockRestore();
    instance.unmount();
  }
});
