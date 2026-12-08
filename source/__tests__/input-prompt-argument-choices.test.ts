import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, it, expect, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

// A command that declares `argumentChoices` gets them offered in the dropdown
// once its name is complete. Choosing one fills it in and waits; text that is
// not the first argument is left exactly as typed.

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

// The latest painted frame, ANSI-stripped (same approach as the argument-hint test).
const frame = (stdout: FakeStdout): string => {
  for (let i = stdout.chunks.length - 1; i >= 0; i--) {
    const painted = stdout.chunks[i]!.replace(ANSI, "");
    if (painted.includes("❯")) return painted;
  }
  return stdout.chunks.join("").replace(ANSI, "");
};

/** The dropdown rows under the composer line, trimmed. */
const dropdown = (stdout: FakeStdout): string[] => {
  const rows = frame(stdout).split("\n").map((row) => row.trim());
  return rows.slice(rows.findIndex((row) => row.startsWith("❯")) + 1).filter(Boolean);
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

const COMMANDS = [
  { name: "effort", description: "Change effort", argumentHint: "[level]", argumentChoices: ["minimal", "low", "medium", "high", "max"] },
  { name: "steer", description: "Guide the agent", argumentHint: "<directive>", argumentChoices: ["list", "remove", "clear"] },
  { name: "name", description: "Name the session", argumentHint: "<title>" },
];

const AGENTS = [
  { name: "alpha", description: "First agent" },
  { name: "beta", description: "Second agent" },
];

let currentValue = "";
const submitted: string[] = [];

const Host = ({ initial }: { initial: string }) => {
  const [value, setValue] = useState(initial);
  currentValue = value;
  return h(InputPrompt, {
    value,
    onChange: setValue,
    onSubmit: (v: string) => submitted.push(v),
    commands: COMMANDS,
    agentNames: AGENTS,
    keybindings: DEFAULT_KEYBINDINGS,
  });
};

const mount = async (initial = "") => {
  submitted.length = 0;
  currentValue = "";
  const stdout = makeStdout();
  const stdin = makeStdin();
  const instance = render(h(Host, { initial }), {
    stdout,
    stdin,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await settle(instance);
  return { instance, stdin, stdout };
};

type Mounted = Awaited<ReturnType<typeof mount>>;

const type = async ({ instance, stdin }: Mounted, text: string) => {
  for (const ch of text) {
    stdin.emit("data", Buffer.from(ch));
    // eslint-disable-next-line no-await-in-loop
    await settle(instance);
  }
};

const press = async ({ instance, stdin }: Mounted, key: string) => {
  stdin.emit("data", Buffer.from(key));
  await settle(instance);
};

// SGR mouse press and release on one cell; columns and rows are 1-based on the wire.
const clickAt = async ({ instance, stdin }: Mounted, column: number, row: number) => {
  const at = `0;${column + 1};${row + 1}`;
  stdin.emit("data", Buffer.from(`\x1b[<${at}M`));
  stdin.emit("data", Buffer.from(`\x1b[<${at}m`));
  await settle(instance);
};

const TAB = "\t";
const ENTER = "\r";
const DOWN = "\x1b[B";

describe("InputPrompt argument choices", () => {
  it("lists the declared choices once the command name is complete and filters them while typing", async () => {
    const ui = await mount();
    try {
      await type(ui, "/effort ");
      expect(dropdown(ui.stdout)).toEqual(["minimal", "low", "medium", "high", "max"]);
      await type(ui, "m");
      expect(dropdown(ui.stdout)).toEqual(["minimal", "medium", "max"]);
      await type(ui, "e");
      expect(dropdown(ui.stdout)).toEqual(["medium"]);
      await type(ui, "x");
      expect(dropdown(ui.stdout)).toEqual([]);
    } finally { ui.instance.unmount(); }
  });

  it("completes the matching choice on Tab without running the command", async () => {
    const ui = await mount();
    try {
      await type(ui, "/effort h");
      await press(ui, TAB);
      expect(currentValue).toBe("/effort high ");
      expect(submitted).toEqual([]);
    } finally { ui.instance.unmount(); }
  });

  it("completes the matching choice on Enter, and only the next Enter runs the command", async () => {
    const ui = await mount();
    try {
      await type(ui, "/effort h");
      await press(ui, ENTER);
      expect(currentValue).toBe("/effort high ");
      expect(submitted).toEqual([]);
      await press(ui, ENTER);
      expect(submitted).toEqual(["/effort high "]);
    } finally { ui.instance.unmount(); }
  });

  it("completes the clicked choice without running the command", async () => {
    const ui = await mount("/effort ");
    try {
      // Row 0 is the composer, so row 2 is the second choice.
      await clickAt(ui, 5, 2);
      expect(currentValue).toBe("/effort low ");
      expect(submitted).toEqual([]);
    } finally { ui.instance.unmount(); }
  });

  it("completes the choice picked with the arrow keys on Enter", async () => {
    const ui = await mount();
    try {
      await type(ui, "/effort ");
      await press(ui, DOWN);
      await press(ui, ENTER);
      expect(currentValue).toBe("/effort low ");
      expect(submitted).toEqual([]);
    } finally { ui.instance.unmount(); }
  });

  it("still runs a bare `/command ` and a fully typed choice on Enter", async () => {
    const ui = await mount();
    try {
      await type(ui, "/effort ");
      await press(ui, ENTER);
      expect(submitted).toEqual(["/effort "]);
    } finally { ui.instance.unmount(); }

    const exact = await mount();
    try {
      await type(exact, "/effort high");
      await press(exact, ENTER);
      expect(submitted).toEqual(["/effort high"]);
    } finally { exact.instance.unmount(); }
  });

  it.each([
    "/steer be concise",
    "/steer clear the cache first",
    "/steer please li",
  ])("never alters free-form text: %s", async (line) => {
    const ui = await mount();
    try {
      await type(ui, line);
      expect(dropdown(ui.stdout)).toEqual([]);
      await press(ui, TAB);
      expect(currentValue).toBe(line);
      await press(ui, ENTER);
      expect(submitted).toEqual([line]);
    } finally { ui.instance.unmount(); }
  });

  it("does not complete from rows that are older than the typed text", async () => {
    const ui = await mount();
    try {
      await type(ui, "/steer re");
      // Both keys land before the dropdown re-renders.
      ui.stdin.emit("data", Buffer.from("v"));
      ui.stdin.emit("data", Buffer.from(ENTER));
      await settle(ui.instance);
      expect(submitted).toEqual(["/steer rev"]);
    } finally { ui.instance.unmount(); }
  });

  it("keeps the argument hint and offers nothing for a command without choices", async () => {
    const ui = await mount();
    try {
      await type(ui, "/name ");
      expect(frame(ui.stdout)).toContain("<title>");
      expect(dropdown(ui.stdout)).toEqual([]);
      await press(ui, TAB);
      expect(currentValue).toBe("/name ");
      await type(ui, "li");
      await press(ui, ENTER);
      expect(submitted).toEqual(["/name li"]);
    } finally { ui.instance.unmount(); }
  });

  it("keeps the argument hint beside the choices", async () => {
    const ui = await mount();
    try {
      await type(ui, "/steer ");
      expect(frame(ui.stdout)).toContain("<directive>");
      expect(dropdown(ui.stdout)).toEqual(["list", "remove", "clear"]);
    } finally { ui.instance.unmount(); }
  });

  it("still completes /agent names on Tab and Enter", async () => {
    const ui = await mount();
    try {
      await type(ui, "/agent b");
      await press(ui, TAB);
      expect(currentValue).toBe("/agent beta ");
    } finally { ui.instance.unmount(); }

    const bare = await mount();
    try {
      await type(bare, "/agent ");
      expect(dropdown(bare.stdout)).toEqual(["alpha  First agent", "beta  Second agent"]);
      await press(bare, ENTER);
      expect(currentValue).toBe("/agent alpha ");
      expect(submitted).toEqual([]);
    } finally { bare.instance.unmount(); }
  });
});
