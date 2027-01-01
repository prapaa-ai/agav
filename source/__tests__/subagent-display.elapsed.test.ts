import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { Box, Text } from "../ink/index.js";
import SubagentDisplay, { formatSubagentElapsed } from "../components/subagent-display.js";
import { makeAgentProgressTracker } from "../agent/subagent-progress.js";
import type { AgentEvent } from "../agent/loop.js";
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

async function renderText(element: ReturnType<typeof h>, columns = 120): Promise<string> {
  const stdout = new EventEmitter() as NodeJS.WriteStream & { chunks: string[] };
  stdout.chunks = [];
  stdout.isTTY = true;
  stdout.columns = columns;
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
    expect(withUsage).toContain("✗ Explore · claude-sonnet-4-5 (12m 34s · 3 tools · 1.2k ↑ 300 ↓ 400 ⇢) — provider timed out");

    const beforeResponse = await renderText(h(SubagentDisplay, {
      progress: progress({
        status: "error",
        error: "network error",
        totalToolCalls: 0,
        startedAt: NOW - 5_000,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      }),
    }));
    expect(beforeResponse).toContain("✗ Explore (5s) — network error");
    expect(beforeResponse).not.toContain("↑");
    expect(beforeResponse).not.toContain("· )");
  });

  it("retains cache-only usage on failed rows without changing running or done rows", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const cacheOnly = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 400 };
    const failed = await renderText(h(SubagentDisplay, {
      progress: progress({
        status: "error",
        model: "claude-sonnet-4-5",
        error: "provider timed out",
        tokenUsage: cacheOnly,
      }),
    }));
    expect(failed).toContain("✗ Explore · claude-sonnet-4-5 (12m 34s · 3 tools · 400 ⇢) — provider timed out");
    expect(failed.match(/400 ⇢/g)).toHaveLength(1);
    expect(failed).not.toContain("0 ↑");
    expect(failed).not.toContain("0 ↓");

    const running = await renderText(h(SubagentDisplay, { progress: progress({ tokenUsage: cacheOnly }) }));
    expect(running).toContain("Explore (12m 34s · 3 tools)");
    expect(running).not.toContain("400 ⇢");

    const done = await renderText(h(SubagentDisplay, { progress: progress({ status: "done", tokenUsage: cacheOnly }) }));
    expect(done).toContain("Explore (3 tools, 12m 34s)");
    expect(done).not.toContain("400 ⇢");
  });

  it("renders partial metadata combinations without dangling separators", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const modelOnly = await renderText(h(SubagentDisplay, {
      progress: progress({
        status: "error",
        model: "claude-sonnet-4-5",
        error: "rate limited",
        totalToolCalls: 1,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      }),
    }));
    expect(modelOnly).toContain("✗ Explore · claude-sonnet-4-5 (12m 34s · 1 tool) — rate limited");
    expect(modelOnly).not.toContain("· )");
    expect(modelOnly).not.toContain("↑");

    const usageOnly = await renderText(h(SubagentDisplay, {
      progress: progress({
        status: "error",
        error: "aborted",
        totalToolCalls: 1,
        tokenUsage: { inputTokens: 500, outputTokens: 120, cacheReadTokens: 0 },
      }),
    }));
    expect(usageOnly).toContain("✗ Explore (12m 34s · 1 tool · 500 ↑ 120 ↓) — aborted");
    expect(usageOnly).not.toContain("Explore ·");

    const inputOnly = await renderText(h(SubagentDisplay, {
      progress: progress({
        status: "error",
        model: "claude-sonnet-4-5",
        error: "stream interrupted",
        totalToolCalls: 0,
        startedAt: NOW - 5_000,
        tokenUsage: { inputTokens: 250, outputTokens: 0, cacheReadTokens: 0 },
      }),
    }));
    expect(inputOnly).toContain("✗ Explore · claude-sonnet-4-5 (5s · 250 ↑ 0 ↓) — stream interrupted");
  });

  it("preserves reported usage across the real progress tracker usage -> error transition", async () => {
    vi.useFakeTimers({ now: NOW });
    let state: SubagentProgress[] = [];
    const onEvent = makeAgentProgressTracker("sa-1", "Explore", "inspect", (updater) => {
      state = updater(state);
    });

    onEvent({ type: "usage", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400 } as AgentEvent);
    onEvent({ type: "error", error: new Error("provider timed out") } as AgentEvent);

    const immediate = structuredClone(state.find((entry) => entry.id === "sa-1")!);
    expect(immediate.status).toBe("error");
    expect(immediate.tokenUsage).toEqual({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400 });

    vi.advanceTimersByTime(500);
    const afterTick = structuredClone(state.find((entry) => entry.id === "sa-1")!);
    expect(afterTick.tokenUsage).toEqual({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400 });

    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const renderedImmediate = await renderText(h(SubagentDisplay, { progress: immediate }));
    expect(renderedImmediate).toContain("✗ Explore");
    expect(renderedImmediate).toContain("1.2k ↑ 300 ↓ 400 ⇢");
    expect(renderedImmediate).toContain("— provider timed out");

    const renderedAfterTick = await renderText(h(SubagentDisplay, { progress: afterTick }));
    expect(renderedAfterTick).toContain("1.2k ↑ 300 ↓ 400 ⇢");
  });

  it("wraps failed rows cleanly at 80 and 60 columns inside the app.tsx wrapper", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const longProgress = progress({
      status: "error",
      title: "Explore repository structure",
      model: "claude-sonnet-4-5-20250929-thinking-extended",
      error: "upstream provider timed out while reading src/very/long/module/path.ts",
      tokenUsage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400 },
    });
    for (const width of [80, 60]) {
      const wrapped = await renderText(
        h(
          Box,
          { flexDirection: "column" },
          h(
            Box,
            { alignSelf: "flex-start", maxWidth: "100%" },
            h(Box, { flexShrink: 0 }, h(Text, { color: "cyan" }, "▸ ")),
            h(SubagentDisplay, { progress: longProgress, mode: "compact", index: 0, active: true }),
          ),
        ),
        width,
      );
      const lines = wrapped.split(/\r?\n/);
      const unwrapped = lines.map((line, idx) => (idx === 0 ? line : line.slice(2))).join("");
      const compact = unwrapped.replace(/\s+/g, "");
      expect(unwrapped).toContain("▸   [1] ✗ Explore repository structure");
      expect(compact).toContain("1.2k↑300↓400⇢");
      expect(compact).toContain("claude-sonnet-4-5-20250929-thinking-extended");
      expect(compact).toContain("upstreamprovidertimedoutwhilereadingsrc/very/long/module/path.ts");
      for (const line of lines) {
        expect(line.length).toBeLessThanOrEqual(width);
      }
    }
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
