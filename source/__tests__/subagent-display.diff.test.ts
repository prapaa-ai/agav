import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import render from "../ink/render.js";
import SubagentDisplay from "../components/subagent-display.js";
import type { SubagentProgress } from "../agent/subagent-types.js";

async function renderDetail(progress: SubagentProgress): Promise<string> {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 60;
  stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof stdout.write;
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode;
  stdin.resume = (() => stdin) as typeof stdin.resume;
  stdin.pause = (() => stdin) as typeof stdin.pause;
  stdin.read = (() => null) as typeof stdin.read;
  const instance = render(h(SubagentDisplay, { progress, mode: "detail" }), {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 80));
    await instance.waitUntilRenderFlush();
    const stripAnsi = (s: string) => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    return chunks.map(stripAnsi).join("");
  } finally {
    instance.unmount();
  }
}

describe("subagent inspector diffs", () => {
  it("renders edit diffs with line numbers like the transcript", async () => {
    const frame = await renderDetail({
      id: "s1",
      title: "Edit",
      task: "edit file",
      status: "done",
      toolCalls: [{
        toolName: "edit_file",
        status: "done",
        input: { path: "a.ts" },
        diffLines: [
          { type: "context", lineNo: 1, text: "const a = 1;" },
          { type: "add", lineNo: 2, text: "added line" },
        ],
      }],
      thinkingText: "",
      streamingText: "",
      startedAt: Date.now(),
      totalToolCalls: 1,
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    });
    expect(frame).toMatch(/2 \+ added line/);
  });
});
