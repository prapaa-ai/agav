import { EventEmitter } from "node:events";
import { createElement as h, Profiler } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import StatusBar from "../components/status-bar.js";
import Box from "../ink/components/Box.js";
import Spinner from "../ink/components/Spinner.js";

type FakeStdout = NodeJS.WriteStream & { chunks: string[] };
type Props = Parameters<typeof StatusBar>[0];

const makeStdout = (): FakeStdout => {
  const emitter = new EventEmitter() as unknown as FakeStdout;
  emitter.chunks = [];
  emitter.isTTY = true;
  emitter.columns = 100;
  emitter.rows = 24;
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

const stripAnsi = (s: string): string => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

const baseProps: Props = {
  model: "mock", provider: "test", effort: "low", messageCount: 0,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
};

const wait = (ms: number) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/** Counts the footer's React commits over `windowMs`, after it settles. */
async function commitsOver(props: Partial<Props>, windowMs: number, withSpinner = false): Promise<number> {
  let commits = 0;
  const instance = render(
    h(Profiler, { id: "status-bar", onRender: () => { commits++; } }, h(Box, null, h(StatusBar, { ...baseProps, ...props }), withSpinner ? h(Spinner) : null)),
    { stdout: makeStdout(), stdin: makeStdin(), patchConsole: false, exitOnCtrlC: false },
  );
  try {
    await wait(50);
    await instance.waitUntilRenderFlush();
    const before = commits;
    await wait(windowMs);
    return commits - before;
  } finally {
    instance.unmount();
  }
}

describe("StatusBar elapsed timer", () => {
  it("updates on each frame while it shows milliseconds", async () => {
    const commits = await commitsOver({ isLoading: true, turnStartTime: Date.now() }, 500);
    expect(commits).toBeGreaterThanOrEqual(3);
  });

  it("updates once per tenth while it shows tenths of a second", async () => {
    const commits = await commitsOver({ isLoading: true, turnStartTime: Date.now() - 5000 }, 500);
    // 5 tenths change in 500 ms; the 80 ms clock fires about 6 times.
    expect(commits).toBeGreaterThanOrEqual(3);
    expect(commits).toBeLessThanOrEqual(6);
  });

  it.each([
    [5_000, /⏱ 5\.\ds/],
    [61_000, /⏱ 1m 1s/],
    [3_601_000, /⏱ 1h 0m/],
  ])("still shows the elapsed time after %i ms", async (ago, expected) => {
    const stdout = makeStdout();
    const instance = render(
      h(StatusBar, { ...baseProps, isLoading: true, turnStartTime: Date.now() - ago }),
      { stdout, stdin: makeStdin(), patchConsole: false, exitOnCtrlC: false },
    );
    try {
      await wait(250);
      await instance.waitUntilRenderFlush();
      expect(stripAnsi(stdout.chunks.join(""))).toMatch(expected);
    } finally {
      instance.unmount();
    }
  });

  it("ticks once per second after the first minute", async () => {
    const commits = await commitsOver({ isLoading: true, turnStartTime: Date.now() - 61_000 }, 2100);
    // Every 100 ms this would be about 21 commits; whole seconds change 2 or 3 times.
    expect(commits).toBeGreaterThanOrEqual(1);
    expect(commits).toBeLessThanOrEqual(3);
  });

  it("advances with a running spinner in one update per frame", async () => {
    const commits = await commitsOver({ isLoading: true, turnStartTime: Date.now() }, 800, true);
    // 10 spinner frames. A separate 100 ms footer timer adds about 8 more commits.
    expect(commits).toBeGreaterThanOrEqual(5);
    expect(commits).toBeLessThanOrEqual(12);
  });

  it("leaves the shared 80 ms clock after the first minute", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      await commitsOver({ isLoading: true, turnStartTime: Date.now() - 61_000 }, 100);
      expect(setIntervalSpy.mock.calls.filter(([, delay]) => delay === 80)).toHaveLength(0);
      setIntervalSpy.mockClear();
      await commitsOver({ isLoading: true, turnStartTime: Date.now() }, 100);
      expect(setIntervalSpy.mock.calls.filter(([, delay]) => delay === 80)).toHaveLength(1);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("does not tick when the session is idle", async () => {
    const commits = await commitsOver({ isLoading: false, turnStartTime: null }, 300);
    expect(commits).toBe(0);
  });

  it("does not tick when the turn ended but its start time was not cleared", async () => {
    const commits = await commitsOver({ isLoading: false, turnStartTime: Date.now(), lastTurnDurationMs: 1200 }, 300);
    expect(commits).toBe(0);
  });
});
