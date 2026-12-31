import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import SubagentDisplay, { formatSubagentElapsed } from "../components/subagent-display.js";
import type { SubagentProgress } from "../agent/subagent-types.js";

const NOW = 1_800_000_000_000;

function progress(overrides: Partial<SubagentProgress>): SubagentProgress {
  return {
    id: "sub-1",
    title: "Explore",
    task: "look around",
    status: "running",
    toolCalls: [],
    thinkingText: "",
    streamingText: "",
    startedAt: NOW - 754_000,
    totalToolCalls: 3,
    tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    ...overrides,
  };
}

async function renderText(element: ReturnType<typeof h>): Promise<string> {
  const stdout = new EventEmitter() as NodeJS.WriteStream & { chunks: string[] };
  stdout.chunks = [];
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 30;
  stdout.write = ((text: string) => {
    stdout.chunks.push(text);
    return true;
  }) as NodeJS.WriteStream["write"];
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as NodeJS.ReadStream["setRawMode"];
  stdin.resume = (() => stdin) as NodeJS.ReadStream["resume"];
  stdin.pause = (() => stdin) as NodeJS.ReadStream["pause"];
  stdin.read = (() => null) as NodeJS.ReadStream["read"];
  const instance = render(element, { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  try {
    await instance.waitUntilRenderFlush();
    return stdout.chunks.join("").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  } finally {
    instance.unmount();
  }
}

describe("formatSubagentElapsed", () => {
  it("keeps whole seconds under a minute", () => {
    expect(formatSubagentElapsed(0)).toBe("0s");
    expect(formatSubagentElapsed(42_400)).toBe("42s");
  });

  it("uses the footer's turn timer format from a minute on", () => {
    expect(formatSubagentElapsed(59_600)).toBe("1m 0s");
    expect(formatSubagentElapsed(754_000)).toBe("12m 34s");
    expect(formatSubagentElapsed(3_900_000)).toBe("1h 5m");
  });
});

describe("SubagentDisplay elapsed time", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats the elapsed time in running and completed rows", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const running = await renderText(h(SubagentDisplay, { progress: progress({}) }));
    expect(running).toContain("(12m 34s · 3 tools)");
    expect(running).not.toContain("754s");

    const done = await renderText(h(SubagentDisplay, { progress: progress({ status: "done" }) }));
    expect(done).toContain("(3 tools, 12m 34s)");
    expect(done).not.toContain("754s");
  });

  it("shows the elapsed time and tool count of a failed subagent next to its error", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const failed = await renderText(h(SubagentDisplay, { progress: progress({ status: "error", error: "provider timed out" }) }));
    expect(failed).toContain("Explore (12m 34s · 3 tools) — provider timed out");

    const noTools = await renderText(h(SubagentDisplay, { progress: progress({ status: "error", error: "boom", totalToolCalls: 0, startedAt: NOW - 5_000 }) }));
    expect(noTools).toContain("Explore (5s) — boom");
  });

  it("shows model and token usage on failed subagent rows when reported", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const withUsage = await renderText(h(SubagentDisplay, {
      progress: progress({
        status: "error",
        model: "claude-sonnet-4-5",
        error: "provider timed out",
        tokenUsage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400 },
      }),
    }));
    expect(withUsage).toContain("Explore · claude-sonnet-4-5 (12m 34s · 3 tools · 1.2k ↑ 300 ↓ 400 ⇢) — provider timed out");

    const beforeResponse = await renderText(h(SubagentDisplay, {
      progress: progress({
        status: "error",
        error: "network error",
        totalToolCalls: 0,
        startedAt: NOW - 5_000,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      }),
    }));
    expect(beforeResponse).toContain("Explore (5s) — network error");
    expect(beforeResponse).not.toContain("↑");
    expect(beforeResponse).not.toContain("· )");
  });

  it("formats the elapsed time in the inspector header", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const detail = await renderText(h(SubagentDisplay, { progress: progress({ status: "done" }), mode: "detail" }));
    expect(detail).toContain("Explore (12m 34s)");
    expect(detail).not.toContain("754s");
  });

  it("stops counting once a subagent has finished or failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW + 10 * 60_000 });
    const done = await renderText(h(SubagentDisplay, { progress: progress({ status: "done", endedAt: NOW }) }));
    expect(done).toContain("(3 tools, 12m 34s)");
    const failed = await renderText(h(SubagentDisplay, { progress: progress({ status: "error", error: "boom", endedAt: NOW }) }));
    expect(failed).toContain("Explore (12m 34s · 3 tools) — boom");
  });
});
