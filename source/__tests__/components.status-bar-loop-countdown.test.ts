import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import StatusBar, { LOOP_STATUS_REFRESH_MS } from "../components/status-bar.js";
import { getLoopStatus, loopCommand, stopActiveLoop } from "../commands/loop.js";
import type { CommandContext } from "../commands/types.js";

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

const props: Props = {
  model: "mock", provider: "test", effort: "low", messageCount: 0,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  hint: "A normal hint",
  // The same line app.tsx builds.
  loopStatus: () => {
    const ls = getLoopStatus();
    return ls ? `⟳ Loop: "${ls.prompt}" every ${ls.interval} (tick #${ls.tickCount}) · next in ${ls.nextIn}` : undefined;
  },
};

const handleSubmit = vi.fn();
const context = { handleSubmit } as unknown as CommandContext;

async function mount() {
  const stdout = makeStdout();
  const instance = render(h(StatusBar, props), { stdout, stdin: makeStdin(), patchConsole: false, exitOnCtrlC: false });
  const flush = async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    await instance.waitUntilRenderFlush();
  };
  await flush();
  return {
    instance, flush,
    /** Frames painted so far; reading them resets the count. */
    takeFrames: () => stdout.chunks.splice(0).map(stripAnsi).filter((chunk) => /[a-z0-9]/i.test(chunk)),
    rerender: async () => {
      instance.rerender(h(StatusBar, { ...props }));
      await flush();
    },
  };
}

/** The loop line of a frame, or "none". */
const loopLine = (frame: string | undefined): string => frame?.match(/⟳ Loop: .*/)?.[0].trimEnd() ?? "none";

describe("StatusBar loop countdown", () => {
  beforeEach(() => {
    handleSubmit.mockClear();
    // Fake only the clock and intervals (the loop's own and the footer's), so ink's scheduling stays real.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-12-08T10:00:00.000Z"));
  });

  afterEach(() => {
    stopActiveLoop();
    vi.useRealTimers();
  });

  it("shows the time until the next tick and redraws it only once per refresh interval", async () => {
    await loopCommand.execute("5m check status", context);
    const ui = await mount();
    try {
      expect(loopLine(ui.takeFrames().at(-1))).toBe('⟳ Loop: "check status" every 5m (tick #0) · next in 5m 0s');

      vi.advanceTimersByTime(LOOP_STATUS_REFRESH_MS - 1);
      await ui.flush();
      expect(ui.takeFrames()).toEqual([]);

      vi.advanceTimersByTime(1);
      await ui.flush();
      const frames = ui.takeFrames();
      expect(frames).toHaveLength(1);
      expect(loopLine(frames[0])).toBe('⟳ Loop: "check status" every 5m (tick #0) · next in 4m 55s');

      vi.advanceTimersByTime(103_000);
      await ui.flush();
      expect(loopLine(ui.takeFrames().at(-1))).toBe('⟳ Loop: "check status" every 5m (tick #0) · next in 3m 12s');
    } finally {
      ui.instance.unmount();
    }
  });

  it("restarts the countdown after a tick", async () => {
    await loopCommand.execute("30s run tests", context);
    const ui = await mount();
    try {
      vi.advanceTimersByTime(25_000);
      await ui.flush();
      expect(loopLine(ui.takeFrames().at(-1))).toBe('⟳ Loop: "run tests" every 30s (tick #0) · next in 5s');

      vi.advanceTimersByTime(5_000);
      await ui.flush();
      expect(handleSubmit).toHaveBeenCalledTimes(1);
      expect(loopLine(ui.takeFrames().at(-1))).toBe('⟳ Loop: "run tests" every 30s (tick #1) · next in 30s');
    } finally {
      ui.instance.unmount();
    }
  });

  it("runs no refresh timer without a loop and starts one when a loop appears", async () => {
    const ui = await mount();
    try {
      expect(loopLine(ui.takeFrames().at(-1))).toBe("none");
      expect(vi.getTimerCount()).toBe(0);

      await loopCommand.execute("5m check status", context);
      await ui.rerender();
      expect(loopLine(ui.takeFrames().at(-1))).toContain("next in 5m 0s");
      // The loop's interval and the footer refresh.
      expect(vi.getTimerCount()).toBe(2);
    } finally {
      ui.instance.unmount();
    }
  });

  it("clears the refresh timer when the loop stops", async () => {
    await loopCommand.execute("5m check status", context);
    const ui = await mount();
    try {
      expect(vi.getTimerCount()).toBe(2);
      stopActiveLoop();
      await ui.rerender();
      expect(loopLine(ui.takeFrames().at(-1))).toBe("none");
      expect(vi.getTimerCount()).toBe(0);

      vi.advanceTimersByTime(10 * LOOP_STATUS_REFRESH_MS);
      await ui.flush();
      expect(ui.takeFrames()).toEqual([]);
    } finally {
      ui.instance.unmount();
    }
  });

  it("drops the line at the next refresh when the loop stops without a parent render", async () => {
    await loopCommand.execute("5m check status", context);
    const ui = await mount();
    try {
      ui.takeFrames();
      stopActiveLoop();
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(LOOP_STATUS_REFRESH_MS);
      await ui.flush();
      expect(loopLine(ui.takeFrames().at(-1))).toBe("none");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      ui.instance.unmount();
    }
  });

  it("clears the refresh timer on unmount and leaves the loop running", async () => {
    await loopCommand.execute("5m check status", context);
    const ui = await mount();
    expect(vi.getTimerCount()).toBe(2);
    ui.instance.unmount();
    expect(vi.getTimerCount()).toBe(1);
    expect(getLoopStatus()).toMatchObject({ prompt: "check status" });
  });
});
