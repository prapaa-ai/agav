import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLoopStatus, loopCommand, stopActiveLoop } from "../commands/loop.js";
import type { CommandContext } from "../commands/types.js";

describe("/loop intervals", () => {
  const handleSubmit = vi.fn();
  const context = { handleSubmit } as unknown as CommandContext;

  beforeEach(() => {
    handleSubmit.mockClear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopActiveLoop();
    vi.useRealTimers();
  });

  it.each(["25d", "2147484s"])("rejects %s without scheduling a timer", async (interval) => {
    const result = await loopCommand.execute(`${interval} summarize progress`, context);

    expect(result).toEqual({
      type: "message",
      text: expect.stringContaining("2,147,483,647 ms"),
    });
    expect(getLoopStatus()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the current loop running when a replacement interval is too long", async () => {
    await loopCommand.execute("5m check status", context);

    await loopCommand.execute("25d summarize progress", context);

    expect(getLoopStatus()).toMatchObject({ prompt: "check status", interval: "5m" });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5 * 60_000);
    expect(handleSubmit).toHaveBeenCalledExactlyOnceWith(
      "check status",
      expect.objectContaining({ source: "loop" }),
    );
  });

  it("accepts the largest supported whole-second interval", async () => {
    await loopCommand.execute("2147483s check status", context);

    vi.advanceTimersByTime(2_147_483_000 - 1);
    expect(handleSubmit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(handleSubmit).toHaveBeenCalledTimes(1);
  });

  it("preserves line breaks and spacing in the prompt after an interval", async () => {
    await loopCommand.execute("5m check:\n- [ ] tests\n    indented  item", context);

    expect(getLoopStatus()).toMatchObject({ prompt: "check:\n- [ ] tests\n    indented  item", interval: "5m" });
    vi.advanceTimersByTime(5 * 60_000);
    expect(handleSubmit).toHaveBeenCalledExactlyOnceWith(
      "check:\n- [ ] tests\n    indented  item",
      expect.objectContaining({ source: "loop" }),
    );
  });

  it("uses ten minutes when the command contains only a prompt", async () => {
    await loopCommand.execute("check status", context);

    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(handleSubmit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(handleSubmit).toHaveBeenCalledTimes(1);
  });

  it("uses ten minutes when the leading token is not a recognized interval", async () => {
    await loopCommand.execute("0.5s check", context);

    expect(getLoopStatus()).toMatchObject({ prompt: "0.5s check", interval: "10m" });
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(handleSubmit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(handleSubmit).toHaveBeenCalledExactlyOnceWith(
      "0.5s check",
      expect.objectContaining({ source: "loop" }),
    );
  });

  it.each(["0s", "0m", "0h", "0d", "0", "00s", "00m"])(
    "rejects zero interval %s without scheduling a timer",
    async (interval) => {
      const result = await loopCommand.execute(`${interval} summarize progress`, context);

      expect(result).toEqual({
        type: "message",
        text: "Loop interval must be greater than 0 (e.g. 30s, 5m, 1h).",
      });
      expect(getLoopStatus()).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      expect(handleSubmit).not.toHaveBeenCalled();
    },
  );

  it.each(["0s", "0m"])(
    "keeps the current loop running when replacement interval is %s",
    async (interval) => {
      await loopCommand.execute("5m check status", context);

      const result = await loopCommand.execute(`${interval} new prompt`, context);

      expect(result).toEqual({
        type: "message",
        text: "Loop interval must be greater than 0 (e.g. 30s, 5m, 1h).",
      });
      expect(getLoopStatus()).toMatchObject({ prompt: "check status", interval: "5m" });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(5 * 60_000);
      expect(handleSubmit).toHaveBeenCalledExactlyOnceWith(
        "check status",
        expect.objectContaining({ source: "loop" }),
      );
    },
  );

  it.each([
    ["30s", 30_000, "30s"],
    ["5m", 5 * 60_000, "5m"],
    ["1h", 3_600_000, "1h"],
    ["1d", 86_400_000, "24h"],
  ])(
    "schedules valid interval %s and replaces any active loop",
    async (interval, expectedMs, expectedLabel) => {
      await loopCommand.execute("10m old prompt", context);

      const result = await loopCommand.execute(`${interval} check status`, context);

      expect(result).toEqual({
        type: "message",
        text: `Loop started: "check status" every ${expectedLabel}. Use /loop stop to cancel.`,
      });
      expect(getLoopStatus()).toMatchObject({ prompt: "check status", interval: expectedLabel });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(expectedMs - 1);
      expect(handleSubmit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(handleSubmit).toHaveBeenCalledExactlyOnceWith(
        "check status",
        expect.objectContaining({ source: "loop" }),
      );
    },
  );
});

describe("/loop status", () => {
  const handleSubmit = vi.fn();
  const context = { handleSubmit } as unknown as CommandContext;
  const statusText = async () => {
    const result = await loopCommand.execute("", context);
    return result.type === "message" ? result.text : "";
  };

  beforeEach(() => {
    handleSubmit.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T10:00:00.000Z"));
  });

  afterEach(() => {
    stopActiveLoop();
    vi.useRealTimers();
  });

  it("counts down to the first tick from the moment the loop starts", async () => {
    await loopCommand.execute("5m check status", context);
    expect(getLoopStatus()).toMatchObject({ tickCount: 0, nextIn: "5m 0s" });

    vi.advanceTimersByTime(108_000);
    expect(getLoopStatus()).toMatchObject({ tickCount: 0, nextIn: "3m 12s" });

    vi.advanceTimersByTime(191_000);
    expect(getLoopStatus()).toMatchObject({ tickCount: 0, nextIn: "1s" });
  });

  it("restarts the countdown after each tick", async () => {
    await loopCommand.execute("5m check status", context);

    vi.advanceTimersByTime(5 * 60_000);
    expect(handleSubmit).toHaveBeenCalledTimes(1);
    expect(getLoopStatus()).toMatchObject({ tickCount: 1, nextIn: "5m 0s" });

    vi.advanceTimersByTime(7 * 60_000 + 30_000);
    expect(handleSubmit).toHaveBeenCalledTimes(2);
    expect(getLoopStatus()).toMatchObject({ tickCount: 2, nextIn: "2m 30s" });
  });

  it("shows whole seconds under a minute and hours for long intervals", async () => {
    await loopCommand.execute("30s run tests", context);
    vi.advanceTimersByTime(10_400);
    expect(getLoopStatus()).toMatchObject({ nextIn: "20s" });

    await loopCommand.execute("2h summarize progress", context);
    vi.advanceTimersByTime(45 * 60_000);
    expect(getLoopStatus()).toMatchObject({ tickCount: 0, nextIn: "1h 15m" });
  });

  it("starts a fresh countdown when a loop is replaced", async () => {
    await loopCommand.execute("5m check status", context);
    vi.advanceTimersByTime(4 * 60_000);

    await loopCommand.execute("10m summarize progress", context);
    expect(getLoopStatus()).toMatchObject({ prompt: "summarize progress", nextIn: "10m 0s" });
  });

  it("advances the countdown without submitting or numbering skipped ticks", async () => {
    let pending = true;
    await loopCommand.execute("30s check", { ...context, isLoopPending: () => pending });
    vi.advanceTimersByTime(65_000);
    expect(handleSubmit).not.toHaveBeenCalled();
    expect(getLoopStatus()).toMatchObject({ tickCount: 0, skippedCount: 2, nextIn: "25s" });
    expect(await statusText()).toContain("Ticks: 0 · Skipped: 2");
    pending = false;
    vi.advanceTimersByTime(25_000);
    expect(handleSubmit).toHaveBeenCalledExactlyOnceWith("check", { source: "loop", detail: "tick #1 · every 30s" });
    expect(getLoopStatus()).toMatchObject({ tickCount: 1, skippedCount: 2 });
  });

  it("reports a readable running time and the time until the next tick", async () => {
    await loopCommand.execute("5m check status", context);
    expect(await statusText()).toBe(
      'Loop active: "check status" every 5m\n  Ticks: 0 · Running for: 0s · Next in: 5m 0s',
    );

    vi.advanceTimersByTime(42_000);
    expect(await statusText()).toContain("Ticks: 0 · Running for: 42s · Next in: 4m 18s");

    // 4523s is 15 full intervals plus 23s.
    vi.advanceTimersByTime(4_481_000);
    expect(await statusText()).toBe(
      'Loop active: "check status" every 5m\n  Ticks: 15 · Running for: 1h 15m · Next in: 4m 37s',
    );
  });
});
