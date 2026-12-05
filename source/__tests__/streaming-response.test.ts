import { PassThrough } from "node:stream";
import { createElement, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import StreamingResponse from "../components/streaming-response.js";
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
  [{ thinkingShortcut: "Ctrl+T", thinkingText: "" }, "Thinking · Ctrl+T to show"],
])("renders the thinking state for %j", async (props, expected) => {
  await expectResponse(props, expected);
});
