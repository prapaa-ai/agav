import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, it, expect, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

// The slash-command dropdown lists commands whose names start with the typed
// text first, then commands that contain it elsewhere in the name, so `/hist`
// also offers `/search-history` and `/lock` offers `/agent-lock`.

vi.mock("../config/prompt-history.js", () => ({
  loadPromptHistory: async () => [],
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

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

const frame = (stdout: FakeStdout): string => {
  for (let i = stdout.chunks.length - 1; i >= 0; i--) {
    const painted = stdout.chunks[i]!.replace(ANSI, "");
    if (painted.includes("❯")) return painted;
  }
  return stdout.chunks.join("").replace(ANSI, "");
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

const COMMANDS: Array<{ name: string; description: string; argumentHint?: string; autoSubmit?: boolean }> = [
  { name: "search-history", description: "Search prompt history" },
  { name: "history", description: "Show prompt history" },
  { name: "agent-lock", description: "Lock the agent", argumentHint: "<agent>" },
  { name: "help", description: "Show help" },
  { name: "exit", description: "Exit", autoSubmit: true },
];

let currentValue = "";
const submitted: string[] = [];

const Host = () => {
  const [value, setValue] = useState("");
  currentValue = value;
  return h(InputPrompt, {
    value,
    onChange: setValue,
    onSubmit: (v: string) => submitted.push(v),
    commands: COMMANDS,
    keybindings: DEFAULT_KEYBINDINGS,
  });
};

const mount = async () => {
  submitted.length = 0;
  currentValue = "";
  const stdout = makeStdout();
  const stdin = makeStdin();
  const instance = render(h(Host), {
    stdout,
    stdin,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await settle(instance);
  return { instance, stdin, stdout };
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

const press = async (
  instance: { waitUntilRenderFlush: () => Promise<void> },
  stdin: NodeJS.ReadStream,
  key: Buffer,
) => {
  stdin.emit("data", key);
  await settle(instance);
};

const TAB = Buffer.from("\t");
const DOWN = Buffer.from("\x1b[B");

describe("InputPrompt slash-command substring matches", () => {
  it("lists a command containing the typed text below the prefix match", async () => {
    const { instance, stdin, stdout } = await mount();
    stdout.chunks.length = 0;
    await type(instance, stdin, "/hist");
    const painted = frame(stdout);
    expect(painted).toContain("/history");
    expect(painted).toContain("/search-history");
    expect(painted.indexOf("/history")).toBeLessThan(painted.indexOf("/search-history"));
    instance.unmount();
  });

  it("keeps Tab on the prefix match when one exists", async () => {
    const { instance, stdin } = await mount();
    await type(instance, stdin, "/hist");
    await press(instance, stdin, TAB);
    expect(currentValue).toBe("/history ");
    expect(submitted).toEqual([]);
    instance.unmount();
  });

  it("selects the substring match with the arrow keys", async () => {
    const { instance, stdin } = await mount();
    await type(instance, stdin, "/hist");
    await press(instance, stdin, DOWN);
    await press(instance, stdin, TAB);
    expect(currentValue).toBe("/search-history ");
    instance.unmount();
  });

  it("completes a command that only contains the typed text", async () => {
    const { instance, stdin } = await mount();
    await type(instance, stdin, "/lock");
    await press(instance, stdin, TAB);
    expect(currentValue).toBe("/agent-lock ");
    instance.unmount();
  });

  it("does not list commands that do not contain the typed text", async () => {
    const { instance, stdin, stdout } = await mount();
    stdout.chunks.length = 0;
    await type(instance, stdin, "/lock");
    const painted = frame(stdout);
    expect(painted).not.toContain("/history");
    expect(painted).not.toContain("/help");
    instance.unmount();
  });

  it("completes, rather than runs, a run-on-completion command that only contains the typed text", async () => {
    const { instance, stdin } = await mount();
    await type(instance, stdin, "/xit");
    await press(instance, stdin, Buffer.from("\r"));
    expect(submitted).toEqual([]);
    expect(currentValue).toBe("/exit ");
    instance.unmount();
  });

  it("completes, rather than runs, a substring-only run-on-completion match on Tab", async () => {
    const { instance, stdin } = await mount();
    await type(instance, stdin, "/xit");
    await press(instance, stdin, Buffer.from("\t"));
    expect(submitted).toEqual([]);
    expect(currentValue).toBe("/exit ");
    instance.unmount();
  });

  it("still runs a run-on-completion prefix match on Enter", async () => {
    const { instance, stdin } = await mount();
    await type(instance, stdin, "/exi");
    await press(instance, stdin, Buffer.from("\r"));
    expect(submitted).toEqual(["/exit"]);
    instance.unmount();
  });
});
