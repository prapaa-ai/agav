import { EventEmitter } from "node:events";
import { createElement as h, Profiler, useEffect, useState, type ReactElement } from "react";
import { describe, it, expect, vi } from "vitest";
import render from "../ink/render.js";
import Box from "../ink/components/Box.js";
import Spinner from "../ink/components/Spinner.js";

// Spinner replaced the `ink-spinner` dependency, which imported `Text` from the
// npm `ink` package and so dragged a second reconciler into the bundle. These
// cover the two things the dependency was doing for us.

const makeStdout = () => {
  const emitter = new EventEmitter() as unknown as NodeJS.WriteStream & {
    chunks: string[];
  };
  emitter.chunks = [];
  emitter.isTTY = true;
  emitter.columns = 40;
  emitter.rows = 10;
  emitter.write = ((data: string) => {
    emitter.chunks.push(data);
    return true;
  }) as NodeJS.WriteStream["write"];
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

const BRAILLE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

const mount = (element: ReactElement = h(Spinner)) => {
  const stdout = makeStdout();
  const instance = render(element, {
    stdout,
    stdin: makeStdin(),
    patchConsole: false,
    exitOnCtrlC: false,
  });
  return { instance, stdout };
};

const painted = (chunks: string[]) => chunks.join("");

describe("Spinner", () => {
  it("paints a spinner frame", async () => {
    const { instance, stdout } = mount();
    await instance.waitUntilRenderFlush();
    expect(painted(stdout.chunks)).toMatch(BRAILLE);
    instance.unmount();
  });

  it("advances to a different frame over time", async () => {
    const { instance, stdout } = mount();
    await instance.waitUntilRenderFlush();
    const first = painted(stdout.chunks).match(BRAILLE)?.[0];

    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    await instance.waitUntilRenderFlush();

    const frames = new Set(
      [...painted(stdout.chunks).matchAll(new RegExp(BRAILLE, "g"))].map(
        (m) => m[0],
      ),
    );
    expect(first).toBeDefined();
    expect(frames.size).toBeGreaterThan(1);
    instance.unmount();
  });

  it("stops its timer on unmount", async () => {
    const { instance, stdout } = mount();
    await instance.waitUntilRenderFlush();
    instance.unmount();

    const after = stdout.chunks.length;
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    // A leaked interval would keep committing frames after teardown.
    expect(stdout.chunks.length).toBe(after);
  });

  // Several spinners appear at different moments (one per running tool call
  // or subagent). Each used to start its own interval, out of phase with the
  // others, so the tree re-rendered once per spinner per frame.
  function Staggered() {
    const [count, setCount] = useState(1);
    useEffect(() => {
      const second = setTimeout(() => setCount(2), 25);
      const third = setTimeout(() => setCount(3), 50);
      return () => {
        clearTimeout(second);
        clearTimeout(third);
      };
    }, []);
    return h(Box, null, ...Array.from({ length: count }, (_, i) => h(Spinner, { key: i })));
  }

  it("drives every mounted spinner from one shared timer", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const { instance } = mount(h(Staggered));
    try {
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      await instance.waitUntilRenderFlush();
      // 80 ms is the spinner frame interval.
      const spinnerTimers = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 80);
      expect(spinnerTimers).toHaveLength(1);
    } finally {
      instance.unmount();
      setIntervalSpy.mockRestore();
    }
  });

  it("advances staggered spinners together in one update per frame", async () => {
    let commits = 0;
    const { instance } = mount(
      h(Profiler, { id: "spinners", onRender: () => { commits++; } }, h(Staggered)),
    );
    try {
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      await instance.waitUntilRenderFlush();

      const before = commits;
      await new Promise((resolve) => {
        setTimeout(resolve, 800);
      });
      // 800 ms is 10 frames. Three independent timers commit about 30 times.
      expect(commits - before).toBeGreaterThanOrEqual(5);
      expect(commits - before).toBeLessThanOrEqual(15);
    } finally {
      instance.unmount();
    }
  });
});
