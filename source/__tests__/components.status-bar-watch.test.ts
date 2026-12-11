import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import StatusBar, { LOOP_STATUS_REFRESH_MS } from "../components/status-bar.js";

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
  hint: "A normal hint",
};

async function mount(props: Props) {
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
    frames: () => stdout.chunks.splice(0).map(stripAnsi).filter((chunk) => /[a-z0-9]/i.test(chunk)),
  };
}

describe("StatusBar watch line", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the watch line under the footer and refreshes it on the shared interval", async () => {
    let line: string | undefined = "👁 Watching source → npm test · last run ✓ 0s ago";
    const ui = await mount({ ...baseProps, watchStatus: () => line });
    try {
      expect(ui.frames().at(-1)).toContain("👁 Watching source → npm test · last run ✓ 0s ago");

      line = "👁 Watching source → npm test · last run ✓ 5s ago";
      vi.advanceTimersByTime(LOOP_STATUS_REFRESH_MS);
      await ui.flush();
      expect(ui.frames().at(-1)).toContain("last run ✓ 5s ago");
    } finally {
      ui.instance.unmount();
    }
  });

  it("draws nothing extra and keeps no timer while idle", async () => {
    const ui = await mount({ ...baseProps, watchStatus: () => undefined });
    try {
      expect(ui.frames().join("")).not.toContain("Watching");
      vi.advanceTimersByTime(LOOP_STATUS_REFRESH_MS * 3);
      await ui.flush();
      expect(ui.frames()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      ui.instance.unmount();
    }
  });
});
