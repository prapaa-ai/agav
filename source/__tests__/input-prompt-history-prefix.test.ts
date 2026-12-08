import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, it, expect, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

vi.mock("../config/prompt-history.js", () => ({
  loadPromptHistory: async () => [
    "npm test",
    "git status",
    "npm run build",
    "git commit -m 'a\nb'",
    "ls",
  ],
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

const Host = ({ initial = "" }: { initial?: string }) => {
  const [value, setValue] = useState(initial);
  currentValue = value;
  return h(InputPrompt, {
    value,
    onChange: setValue,
    onSubmit: () => {},
    keybindings: DEFAULT_KEYBINDINGS,
  });
};

const mount = async (initial = "") => {
  const stdout = makeStdout();
  const stdin = makeStdin();
  const instance = render(h(Host, { initial }), {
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

describe("InputPrompt prefix-filtered history navigation", () => {
  it("cycles newest-first through matching entries and restores the typed text on Down", async () => {
    const { instance, stdin } = await mount();
    try {
      await type(instance, stdin, "npm");
      expect(currentValue).toBe("npm");

      await press(instance, stdin, UP);
      expect(currentValue).toBe("npm run build");

      await press(instance, stdin, UP);
      expect(currentValue).toBe("npm test");

      // Further Up stays on the oldest match.
      await press(instance, stdin, UP);
      expect(currentValue).toBe("npm test");

      await press(instance, stdin, DOWN);
      expect(currentValue).toBe("npm run build");

      // Down past the newest match restores the original typed prefix.
      await press(instance, stdin, DOWN);
      expect(currentValue).toBe("npm");
    } finally {
      instance.unmount();
    }
  });

  it("keeps the typed text unchanged when no history entry matches the prefix", async () => {
    const { instance, stdin } = await mount();
    try {
      await type(instance, stdin, "cargo");
      await press(instance, stdin, UP);
      expect(currentValue).toBe("cargo");

      await press(instance, stdin, DOWN);
      expect(currentValue).toBe("cargo");
    } finally {
      instance.unmount();
    }
  });

  it("keeps full-history navigation when the composer is empty", async () => {
    const { instance, stdin } = await mount();
    try {
      await press(instance, stdin, UP);
      expect(currentValue).toBe("ls");

      await press(instance, stdin, UP);
      expect(currentValue).toBe("git commit -m 'a\nb'");

      await press(instance, stdin, DOWN);
      expect(currentValue).toBe("ls");

      await press(instance, stdin, DOWN);
      expect(currentValue).toBe("");
    } finally {
      instance.unmount();
    }
  });

  it("keeps the original prefix active when stepping past a recalled multiline match", async () => {
    const { instance, stdin } = await mount();
    try {
      await type(instance, stdin, "git");
      await press(instance, stdin, UP);
      expect(currentValue).toBe("git commit -m 'a\nb'");

      // First Up moves caret to line 1; second Up steps to the older "git" match.
      await press(instance, stdin, UP, 2);
      expect(currentValue).toBe("git status");

      await press(instance, stdin, DOWN);
      expect(currentValue).toBe("git commit -m 'a\nb'");

      await press(instance, stdin, DOWN);
      expect(currentValue).toBe("git");
    } finally {
      instance.unmount();
    }
  });

  it("resets history browsing when a recalled entry is edited", async () => {
    const { instance, stdin } = await mount();
    try {
      await type(instance, stdin, "npm");
      await press(instance, stdin, UP);
      expect(currentValue).toBe("npm run build");

      await type(instance, stdin, " --watch");
      expect(currentValue).toBe("npm run build --watch");

      // Edited text becomes the new prefix; no match leaves it unchanged.
      await press(instance, stdin, UP);
      expect(currentValue).toBe("npm run build --watch");
    } finally {
      instance.unmount();
    }
  });

  it("does not trigger history recall from a literal multiline draft", async () => {
    const { instance, stdin } = await mount("npm\ntest");
    try {
      await press(instance, stdin, UP, 2);
      expect(currentValue).toBe("npm\ntest");
    } finally {
      instance.unmount();
    }
  });
});
