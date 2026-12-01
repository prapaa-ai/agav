import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, it, expect, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

// Seed prompt history with a multiline entry. The bug: once Up-arrow recalls a
// multiline entry, Down no longer moves forward through history, so the
// composer draft could not be restored with the normal shortcut.
vi.mock("../config/prompt-history.js", () => ({
  loadPromptHistory: async () => ["hello world", "line one\nline two", "/model"],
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

describe("InputPrompt history navigation past multiline entries", () => {
  it("Down walks forward past a recalled multiline entry back to the draft", async () => {
    const { instance, stdin } = await mount();

    await type(instance, stdin, "draft");
    expect(currentValue).toBe("draft");

    // Up recalls "/model", then the multiline "line one\nline two".
    await press(instance, stdin, UP, 2);
    expect(currentValue).toBe("line one\nline two");

    // Down must move past the multiline entry to "/model", then restore the draft.
    await press(instance, stdin, DOWN);
    expect(currentValue).toBe("/model");

    await press(instance, stdin, DOWN);
    expect(currentValue).toBe("draft");

    instance.unmount();
  });

  it("Up moves the caret inside a recalled multiline entry before leaving it", async () => {
    const { instance, stdin } = await mount();

    await type(instance, stdin, "draft");
    await press(instance, stdin, UP, 2);
    expect(currentValue).toBe("line one\nline two");

    // Caret starts at the end of "line two"; Up moves it to the end of "line one".
    await press(instance, stdin, UP);
    expect(currentValue).toBe("line one\nline two");

    await type(instance, stdin, "X");
    expect(currentValue).toBe("line oneX\nline two");

    instance.unmount();
  });
});
