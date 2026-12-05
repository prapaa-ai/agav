import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, it, expect, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

// Prefix history recall (#1190): with single-line text in the composer, Up and
// Down cycle only through entries that start with that text, newest first.
vi.mock("../config/prompt-history.js", () => ({
  loadPromptHistory: async () => ["run tests", "hello world", "run lint", "/model", "run the full suite"],
  savePromptHistory: async () => {},
}));

const ROWS = 20;
const COLS = 80;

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

const settle = async (instance: { waitUntilRenderFlush: () => Promise<void> }) => {
  for (let i = 0; i < 4; i++) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    // eslint-disable-next-line no-await-in-loop
    await instance.waitUntilRenderFlush();
  }
};

let currentValue = "";

const COMMANDS = [
  { name: "status", description: "" },
  { name: "model", description: "" },
];

const Host = () => {
  const [value, setValue] = useState("");
  currentValue = value;
  return h(InputPrompt, {
    value,
    onChange: setValue,
    onSubmit: () => {},
    commands: COMMANDS,
    keybindings: DEFAULT_KEYBINDINGS,
  });
};

const mount = async () => {
  const stdout = makeStdout();
  const stdin = makeStdin();
  const instance = render(h(Host), {
    stdout,
    stdin,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await settle(instance);
  return { instance, stdout, stdin };
};

const UP = Buffer.from("\x1b[A");
const DOWN = Buffer.from("\x1b[B");

const press = async (
  instance: { waitUntilRenderFlush: () => Promise<void> },
  stdin: NodeJS.ReadStream,
  key: Buffer,
  times = 1,
) => {
  for (let i = 0; i < times; i++) {
    stdin.emit("data", key);
    // eslint-disable-next-line no-await-in-loop
    await settle(instance);
  }
};

const type = async (
  instance: { waitUntilRenderFlush: () => Promise<void> },
  stdin: NodeJS.ReadStream,
  text: string,
) => {
  for (const ch of text) {
    stdin.emit("data", Buffer.from(ch));
    // eslint-disable-next-line no-await-in-loop
    await settle(instance);
  }
};

describe("InputPrompt prefix history recall", () => {
  it("Up cycles only through entries that start with the typed text, newest first", async () => {
    const { instance, stdin } = await mount();

    await type(instance, stdin, "run");
    expect(currentValue).toBe("run");

    // The newest matching entry first.
    await press(instance, stdin, UP);
    expect(currentValue).toBe("run the full suite");

    // Then the older matches, never the non-matching entries in between.
    await press(instance, stdin, UP);
    expect(currentValue).toBe("run lint");

    // The oldest match clamps instead of skipping to an unrelated entry.
    await press(instance, stdin, UP);
    expect(currentValue).toBe("run tests");

    // Down walks back through the matches.
    await press(instance, stdin, DOWN);
    expect(currentValue).toBe("run lint");

    // Down past the newest match restores the typed text.
    await press(instance, stdin, DOWN, 2);
    expect(currentValue).toBe("run");

    instance.unmount();
  });

  it("Up with text that matches nothing keeps the text unchanged", async () => {
    const { instance, stdin } = await mount();

    await type(instance, stdin, "zzz");
    await press(instance, stdin, UP, 3);
    expect(currentValue).toBe("zzz");

    instance.unmount();
  });

  it("history navigation with an empty composer works exactly as before", async () => {
    const { instance, stdin } = await mount();

    await press(instance, stdin, UP);
    expect(currentValue).toBe("run the full suite");

    await press(instance, stdin, UP);
    expect(currentValue).toBe("/model");

    await press(instance, stdin, UP);
    expect(currentValue).toBe("run lint");

    await press(instance, stdin, DOWN, 3);
    expect(currentValue).toBe("");

    instance.unmount();
  });
});
