import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import render from "../ink/render.js";
import MessageList, { type DisplayMessage } from "../components/message-list.js";

async function renderText(messages: DisplayMessage[]): Promise<string> {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 40;
  stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof stdout.write;
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode;
  stdin.resume = (() => stdin) as typeof stdin.resume;
  stdin.pause = (() => stdin) as typeof stdin.pause;
  stdin.read = (() => null) as typeof stdin.read;
  const instance = render(h(MessageList, { messages, columns: 120, toolDetailKey: "ctrl+o" }), {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 80));
    await instance.waitUntilRenderFlush();
    return chunks.join("").replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  } finally {
    instance.unmount();
  }
}

// Long system messages are rendered as Markdown; plainText opts a message out.
const listing = [
  "notes*draft*2024 · Fix the ```build``` script · 0 messages",
  "3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f · Investigate flaky tests in the CI pipeline · 0 messages",
  "archive_0_session · An ordinary session title that is long enough · 0 messages",
].join("\n");

describe("system message plain text", () => {
  it("renders a plainText message verbatim even when it is long and looks like Markdown", async () => {
    const text = await renderText([{ id: "s1", role: "system", content: listing, plainText: true }]);
    expect(text).toContain("notes*draft*2024 · Fix the ```build``` script · 0 messages");
  });

  it("still renders other long system messages as Markdown", async () => {
    const text = await renderText([{ id: "s1", role: "system", content: listing }]);
    expect(text).toContain("notesdraft2024 · Fix the build script");
  });
});

it("aligns every row when a saved reply starts with display math", async () => {
  const content = String.raw`\[\boxed{K^T}\]`;
  const text = await renderText([{ id: "a1", role: "assistant", content }]);
  expect(text.replaceAll("\r", "")).toContain("  ┌────┐\n  │ Kᵀ │\n  └────┘");
});
