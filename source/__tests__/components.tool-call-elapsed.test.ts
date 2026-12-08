import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import ToolCallDisplay, { type ToolCallInfo } from "../components/tool-call-display.js";

const COLS = 100;
const ROWS = 20;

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

const stripAnsi = (s: string): string => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

/** Text of the most recent frame that carried visible output. */
const lastFrame = (chunks: string[]): string => {
  const painted = chunks.filter((chunk) => /[a-z0-9]/i.test(stripAnsi(chunk)));
  return stripAnsi(painted.at(-1) ?? "");
};

/** Elapsed label as shown, e.g. "(4.5s)", or "hidden" when the timer is not rendered. */
const elapsedLabel = (frame: string): string => frame.match(/\(\d+\.\d+s\)/)?.[0] ?? "hidden";

const flush = async (instance: { waitUntilRenderFlush: () => Promise<void> }) => {
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  await instance.waitUntilRenderFlush();
};

const T0 = Date.parse("2026-12-06T10:00:00.000Z");

const call = (overrides: Partial<ToolCallInfo> = {}): ToolCallInfo => ({
  toolName: "test_echo",
  input: {},
  status: "running",
  startedAt: T0,
  ...overrides,
});

const mount = async (element: ReturnType<typeof h>) => {
  const stdout = makeStdout();
  const instance = render(element, {
    stdout,
    stdin: makeStdin(),
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await flush(instance);
  return { stdout, instance };
};

describe("ToolCallDisplay elapsed time", () => {
  beforeEach(() => {
    // Fake only the clock and the timer the component uses, so ink's own scheduling stays real.
    // Time moves only through vi.advanceTimersByTime, which keeps Date.now and the interval in step.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("hides the timer under 3 seconds and shows it once the threshold is reached", async () => {
    const { stdout, instance } = await mount(h(ToolCallDisplay, { toolCall: call() }));
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("hidden");

    vi.advanceTimersByTime(2000);
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("hidden");

    vi.advanceTimersByTime(1000);
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("(3.0s)");

    instance.unmount();
  });

  it("freezes at the moment the confirmation appears, not at the last one-second tick", async () => {
    // Already running for 3.5s at mount; ticks then land at whole seconds from mount.
    const started = T0 - 3500;
    const { stdout, instance } = await mount(h(ToolCallDisplay, { toolCall: call({ startedAt: started }) }));

    vi.advanceTimersByTime(1700);
    instance.rerender(h(ToolCallDisplay, { toolCall: call({ startedAt: started }), paused: true }));
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("(5.2s)");

    vi.advanceTimersByTime(10300);
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("(5.2s)");

    instance.unmount();
  });

  it("excludes the paused interval once the confirmation is resolved", async () => {
    const started = T0 - 3500;
    const { stdout, instance } = await mount(h(ToolCallDisplay, { toolCall: call({ startedAt: started }) }));

    // Pause at elapsed 5.2s, stay paused for 10s, then resume.
    vi.advanceTimersByTime(1700);
    instance.rerender(h(ToolCallDisplay, { toolCall: call({ startedAt: started }), paused: true }));
    await flush(instance);
    vi.advanceTimersByTime(10000);
    instance.rerender(h(ToolCallDisplay, { toolCall: call({ startedAt: started }), paused: false }));
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("(5.2s)");

    vi.advanceTimersByTime(1000);
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("(6.2s)");

    instance.unmount();
  });

  it("does not carry a previous call's paused time into a later call in the same slot", async () => {
    const first = T0 - 3500;
    const { stdout, instance } = await mount(h(ToolCallDisplay, { toolCall: call({ startedAt: first }) }));

    // First call pauses for 10s, then completes.
    vi.advanceTimersByTime(1000);
    instance.rerender(h(ToolCallDisplay, { toolCall: call({ startedAt: first }), paused: true }));
    await flush(instance);
    vi.advanceTimersByTime(10000);
    instance.rerender(h(ToolCallDisplay, { toolCall: call({ startedAt: first, status: "done" }) }));
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("hidden");

    // A new call reuses the same instance and has run for 4s with no pause.
    const second = T0 + 11000;
    vi.advanceTimersByTime(4000);
    instance.rerender(h(ToolCallDisplay, { toolCall: call({ startedAt: second }) }));
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("(4.0s)");

    instance.unmount();
  });

  it("removes the timer when the call finishes", async () => {
    const started = T0 - 5000;
    const { stdout, instance } = await mount(h(ToolCallDisplay, { toolCall: call({ startedAt: started }) }));
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("(5.0s)");

    instance.rerender(h(ToolCallDisplay, { toolCall: call({ startedAt: started, status: "done" }) }));
    await flush(instance);
    expect(elapsedLabel(lastFrame(stdout.chunks))).toBe("hidden");

    instance.unmount();
  });
});
