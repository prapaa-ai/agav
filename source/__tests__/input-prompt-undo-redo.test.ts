import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt, { type CommandInfo } from "../components/input-prompt.js";
import {
  DEFAULT_KEYBINDINGS,
  PROMPT_ACTIONS,
  formatKeybindings,
  type Keybindings,
} from "../config/keybindings.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

vi.mock("../config/prompt-history.js", () => ({
  loadPromptHistory: async () => [],
  savePromptHistory: async () => {},
}));

beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

const UNDO = "\x1b[45;6u"; // Kitty protocol ctrl+shift+- (ctrl+_)
const LEGACY_UNDO = "\x1f"; // legacy terminal ctrl+_
const CTRL_MINUS = "\x1b[45;5u"; // Kitty protocol ctrl+-
const REDO = "\x1b[121;5u"; // Kitty protocol ctrl+y
const LEGACY_REDO = "\x19"; // legacy terminal ctrl+y
const CTRL_U = "\x15";
const CTRL_W = "\x17";
const BACKSPACE = "\x7f";
const LEFT = "\x1b[D";
const UP = "\x1b[A";
const TAB = "\t";
const ENTER = "\r";

interface MountOptions {
  keybindings?: Keybindings;
  commands?: CommandInfo[];
  resumeUserMessages?: string[];
  onRemoveAttachment?: (id?: number) => void;
  onClearAttachments?: () => void;
  onSyncAttachments?: (ids: number[]) => void;
}

async function settle(instance: { waitUntilRenderFlush: () => Promise<void> }) {
  for (let i = 0; i < 4; i++) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
    // eslint-disable-next-line no-await-in-loop
    await instance.waitUntilRenderFlush();
  }
}

async function mount(options: MountOptions = {}) {
  const state = { text: "" };
  const submitted: string[] = [];
  let insertFn: ((label: string) => void) | null = null;

  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => stdin,
    resume: () => stdin,
    pause: () => stdin,
    read: () => null,
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as NodeJS.ReadStream;

  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 80,
    rows: 24,
    write: () => true,
  }) as unknown as NodeJS.WriteStream;

  const Host = () => {
    const [value, setValue] = useState("");
    state.text = value;
    return h(InputPrompt, {
      value,
      onChange: setValue,
      onSubmit: (prompt: string) => {
        submitted.push(prompt);
        setValue("");
      },
      onRegisterInsert: (fn: (label: string) => void) => {
        insertFn = fn;
      },
      onRemoveAttachment: options.onRemoveAttachment,
      onClearAttachments: options.onClearAttachments,
      onSyncAttachments: options.onSyncAttachments,
      commands: options.commands,
      resumeUserMessages: options.resumeUserMessages,
      keybindings: options.keybindings ?? DEFAULT_KEYBINDINGS,
    });
  };

  const instance = render(h(Host), {
    stdin,
    stdout,
    patchConsole: false,
    exitOnCtrlC: false,
  });

  await settle(instance);

  const type = async (text: string) => {
    for (const ch of text) {
      stdin.emit("data", Buffer.from(ch));
    }
    await settle(instance);
  };

  const press = async (seq: string, times = 1) => {
    for (let i = 0; i < times; i++) {
      stdin.emit("data", Buffer.from(seq));
      // eslint-disable-next-line no-await-in-loop
      await settle(instance);
    }
  };

  const paste = async (label: string) => {
    insertFn?.(label);
    await settle(instance);
  };

  return { state, submitted, instance, type, press, paste };
}

describe("InputPrompt undo and redo", () => {
  it("registers undo and redo defaults in keybindings, PROMPT_ACTIONS, and keybindings overview", () => {
    const bindings = DEFAULT_KEYBINDINGS as Record<string, string[]>;
    expect(bindings.undo).toEqual(["ctrl+_", "ctrl+shift+-"]);
    expect(bindings.redo).toEqual(["ctrl+shift+_", "ctrl+y"]);
    expect(PROMPT_ACTIONS).toContain("undo");
    expect(PROMPT_ACTIONS).toContain("redo");

    const overview = formatKeybindings(DEFAULT_KEYBINDINGS).split("\n");
    expect(overview).toContain("undo: ⌃_, ⌃⇧-");
    expect(overview).toContain("redo: ⌃⇧_, ⌃Y");
  });

  it("handles real legacy and Kitty terminal sequences for undo and redo", async () => {
    const { state, instance, type, press } = await mount();
    try {
      await type("hello");
      await press(CTRL_MINUS);
      expect(state.text).toBe("hello");

      await press(LEGACY_UNDO);
      expect(state.text).toBe("");

      await press(LEGACY_REDO);
      expect(state.text).toBe("hello");

      await press(UNDO);
      expect(state.text).toBe("");

      await press(REDO);
      expect(state.text).toBe("hello");
    } finally {
      instance.unmount();
    }
  });

  it("groups consecutive typing into a single undo step and supports redo", async () => {
    const { state, instance, type, press } = await mount();
    try {
      await type("hello");
      expect(state.text).toBe("hello");

      await press(UNDO);
      expect(state.text).toBe("");

      await press(REDO);
      expect(state.text).toBe("hello");
    } finally {
      instance.unmount();
    }
  });

  it("restores both text and caret position on undo", async () => {
    const { state, instance, type, press } = await mount();
    try {
      await type("hello world");
      await press(LEFT, 6);
      await press(CTRL_W);
      expect(state.text).toBe(" world");

      await press(UNDO);
      expect(state.text).toBe("hello world");

      await type("!");
      expect(state.text).toBe("hello! world");
    } finally {
      instance.unmount();
    }
  });

  it("restores both text and caret position on redo", async () => {
    const { state, instance, type, press } = await mount();
    try {
      await type("hello world");
      await press(LEFT, 6);
      await press(CTRL_W);
      expect(state.text).toBe(" world");

      await press(UNDO);
      expect(state.text).toBe("hello world");

      await press(REDO);
      expect(state.text).toBe(" world");

      await type("!");
      expect(state.text).toBe("! world");
    } finally {
      instance.unmount();
    }
  });

  it("treats Ctrl+U clear as a separate undo step", async () => {
    const { state, instance, type, press } = await mount();
    try {
      await type("draft");
      await press(CTRL_U);
      expect(state.text).toBe("");

      await press(UNDO);
      expect(state.text).toBe("draft");

      await press(UNDO);
      expect(state.text).toBe("");

      await press(REDO);
      expect(state.text).toBe("draft");
    } finally {
      instance.unmount();
    }
  });

  it("treats pastes as a separate undo step", async () => {
    const { state, instance, type, press, paste } = await mount();
    try {
      await type("hi ");
      await paste("pasted");
      expect(state.text).toBe("hi pasted ");

      await press(UNDO);
      expect(state.text).toBe("hi ");

      await press(UNDO);
      expect(state.text).toBe("");

      await press(REDO);
      expect(state.text).toBe("hi ");

      await press(REDO);
      expect(state.text).toBe("hi pasted ");
    } finally {
      instance.unmount();
    }
  });

  it("treats completions as a separate undo step", async () => {
    const { state, instance, type, press } = await mount({
      commands: [{ name: "help", description: "Show help" }],
    });
    try {
      await type("/he");
      await press(TAB);
      expect(state.text).toBe("/help ");

      await press(UNDO);
      expect(state.text).toBe("/he");

      await press(UNDO);
      expect(state.text).toBe("");
    } finally {
      instance.unmount();
    }
  });

  it("treats history recalls as a separate undo step", async () => {
    const { state, instance, type, press } = await mount({
      resumeUserMessages: ["draft previous prompt"],
    });
    try {
      await type("draft");
      await press(UP);
      expect(state.text).toBe("draft previous prompt");

      await press(UNDO);
      expect(state.text).toBe("draft");

      await press(UNDO);
      expect(state.text).toBe("");
    } finally {
      instance.unmount();
    }
  });

  it("resets edit history when a prompt is submitted", async () => {
    const { state, submitted, instance, type, press } = await mount();
    try {
      await type("first prompt");
      await press(ENTER);
      expect(submitted).toEqual(["first prompt"]);
      expect(state.text).toBe("");

      await press(UNDO);
      expect(state.text).toBe("");

      await type("second");
      await press(UNDO);
      expect(state.text).toBe("");

      await press(UNDO);
      expect(state.text).toBe("");
    } finally {
      instance.unmount();
    }
  });

  it("supports rebinding undo and redo actions", async () => {
    const customBindings = {
      ...DEFAULT_KEYBINDINGS,
      undo: ["ctrl+o"],
      redo: ["ctrl+e"],
    } as Keybindings;

    const { state, instance, type, press } = await mount({
      keybindings: customBindings,
    });
    try {
      await type("abc");
      await press(CTRL_U);
      expect(state.text).toBe("");

      await press(UNDO);
      expect(state.text).toBe("");
      await press(LEGACY_UNDO);
      expect(state.text).toBe("");

      await press("\x0f");
      expect(state.text).toBe("abc");

      await press(REDO);
      expect(state.text).toBe("abc");

      await press("\x05");
      expect(state.text).toBe("");
    } finally {
      instance.unmount();
    }
  });

  it("resyncs pending attachments across undo and redo of paste tiles", async () => {
    let pendingIds: number[] = [];
    const syncCalls: number[][] = [];
    const { state, instance, press, paste } = await mount({
      onRemoveAttachment: (id?: number) => {
        pendingIds = id !== undefined ? pendingIds.filter((item) => item !== id) : pendingIds.slice(0, -1);
      },
      onClearAttachments: () => {
        pendingIds = [];
      },
      onSyncAttachments: (ids: number[]) => {
        syncCalls.push(ids);
        pendingIds = ids;
      },
    });
    const pasteTile = async (id: number) => {
      pendingIds = [...pendingIds, id];
      await paste(`<<Pasted #${id} · 3k chars, 201 lines>>`);
    };

    try {
      // 1. Paste a block, then undo -> tile and attachment are both removed; redo restores both.
      await pasteTile(1);
      expect(state.text).toBe("<<Pasted #1 · 3k chars, 201 lines>> ");
      expect(pendingIds).toEqual([1]);

      await press(UNDO);
      expect(state.text).toBe("");
      expect(pendingIds).toEqual([]);

      await press(REDO);
      expect(state.text).toBe("<<Pasted #1 · 3k chars, 201 lines>> ");
      expect(pendingIds).toEqual([1]);

      // 2. Paste, clear with Ctrl+U, then undo -> restores tile and attachment.
      await press(CTRL_U);
      expect(state.text).toBe("");
      expect(pendingIds).toEqual([]);

      await press(UNDO);
      expect(state.text).toBe("<<Pasted #1 · 3k chars, 201 lines>> ");
      expect(pendingIds).toEqual([1]);

      // 3. Backspace over the tile, then undo -> restores tile and attachment.
      await press(BACKSPACE);
      expect(state.text).toBe("");
      expect(pendingIds).toEqual([]);

      await press(UNDO);
      expect(state.text).toBe("<<Pasted #1 · 3k chars, 201 lines>> ");
      expect(pendingIds).toEqual([1]);
      expect(syncCalls).toEqual([[], [1], [1], [1]]);
    } finally {
      instance.unmount();
    }
  });
});
