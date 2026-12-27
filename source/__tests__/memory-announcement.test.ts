import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import MessageList, { type DisplayMessage } from "../components/message-list.js";
import ToolCallDisplay from "../components/tool-call-display.js";
import SubagentDisplay from "../components/subagent-display.js";
import { memoryTool } from "../tools/memory.js";
import * as memoryConfig from "../config/memory.js";

function stripAnsi(s: string): string {
  return s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
}

async function renderFrame(element: ReturnType<typeof h>, columns = 120): Promise<string> {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = 40;
  stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof stdout.write;
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode;
  stdin.resume = (() => stdin) as typeof stdin.resume;
  stdin.pause = (() => stdin) as typeof stdin.pause;
  stdin.read = (() => null) as typeof stdin.read;
  const instance = render(element, { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  await new Promise((r) => setTimeout(r, 80));
  await instance.waitUntilRenderFlush();
  const output = stripAnsi(chunks.join(""));
  instance.unmount();
  return output;
}

const sampleInput = {
  name: "prefer-tabs",
  type: "feedback",
  description: "Use tabs for indentation",
  content: "SECRET_MEMORY_CONTENT",
};

describe("save_memory announcement", () => {
  it("renders Remembered summary and /forget hint in MessageList without leaking content", async () => {
    const messages: DisplayMessage[] = [{
      id: "m1",
      role: "tool",
      toolName: "save_memory",
      toolInput: sampleInput,
      content: "Memory saved: prefer-tabs (prefer-tabs)",
    }];
    const frame = await renderFrame(h(MessageList, { messages, columns: 100, toolDetailKey: "ctrl+o" }));
    expect(frame).toContain("Remembered prefer-tabs (feedback): Use tabs for indentation");
    expect(frame).toContain("/forget prefer-tabs to remove");
    expect(frame).not.toContain("SECRET_MEMORY_CONTENT");
    expect(frame).not.toContain("(2 lines)");
  });

  it("shows error details when save_memory fails in MessageList", async () => {
    const messages: DisplayMessage[] = [{
      id: "m2",
      role: "tool",
      toolName: "save_memory",
      toolInput: sampleInput,
      content: "Failed to save memory: permission denied",
      isError: true,
    }];
    const frame = await renderFrame(h(MessageList, { messages, columns: 100, toolDetailKey: "ctrl+o" }));
    expect(frame).toContain("Memory prefer-tabs (feedback): Use tabs for indentation");
    expect(frame).toContain("Failed to save memory: permission denied");
    expect(frame).not.toContain("/forget prefer-tabs");
  });

  it("uses the same format in ToolCallDisplay and SubagentDisplay", async () => {
    const callFrame = await renderFrame(h(ToolCallDisplay, {
      toolCall: { toolName: "save_memory", toolCallId: "tc1", input: sampleInput, status: "done", result: "ok" },
    }));
    expect(callFrame).toContain("Remembered prefer-tabs (feedback): Use tabs for indentation");
    expect(callFrame).toContain("/forget prefer-tabs to remove");
    expect(callFrame).not.toContain("SECRET_MEMORY_CONTENT");

    const subFrame = await renderFrame(h(SubagentDisplay, {
      mode: "detail",
      progress: {
        id: "sa-1",
        title: "Worker",
        task: "Check conventions",
        status: "done",
        startedAt: 1000,
        endedAt: 2000,
        totalToolCalls: 1,
        streamingText: "",
        thinkingText: "",
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
        toolCalls: [{ toolName: "save_memory", toolCallId: "tc2", input: sampleInput, status: "done", result: "ok" }],
      },
    }));
    expect(subFrame).toContain("Remembered prefer-tabs (feedback): Use tabs for indentation");
    expect(subFrame).toContain("/forget prefer-tabs to remove");
    expect(subFrame).not.toContain("SECRET_MEMORY_CONTENT");
  });

  it("uses a present-tense label while a save_memory call is running", async () => {
    const callFrame = await renderFrame(h(ToolCallDisplay, {
      toolCall: { toolName: "save_memory", toolCallId: "tc-running", input: sampleInput, status: "running" },
    }));
    expect(callFrame).toContain("Remembering prefer-tabs (feedback): Use tabs for indentation");
    expect(callFrame).not.toContain("Remembered");
    expect(callFrame).not.toContain("/forget");

    const subFrame = await renderFrame(h(SubagentDisplay, {
      mode: "detail",
      progress: {
        id: "sa-running",
        title: "Worker",
        task: "Check conventions",
        status: "running",
        startedAt: 1000,
        totalToolCalls: 1,
        streamingText: "",
        thinkingText: "",
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
        toolCalls: [{ toolName: "save_memory", toolCallId: "tc-running", input: sampleInput, status: "running" }],
      },
    }));
    expect(subFrame).toContain("Remembering prefer-tabs (feedback): Use tabs for indentation");
    expect(subFrame).not.toContain("Remembered");
    expect(subFrame).not.toContain("/forget");
  });

  it("keeps the /forget hint out of model-visible memoryTool output", async () => {
    const spy = vi.spyOn(memoryConfig, "writeMemory").mockResolvedValue({ id: "prefer-tabs", updated: false });
    try {
      const res = await memoryTool.execute(sampleInput);
      expect(res.isError).toBe(false);
      expect(res.output).toBe("Memory saved: prefer-tabs (prefer-tabs)");
      expect(res.output).not.toContain("/forget");
    } finally { spy.mockRestore(); }
  });
});
