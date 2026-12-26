import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import Ink from "../ink/ink.js";
import App from "../app.js";
import InputPrompt, { type CommandInfo } from "../components/input-prompt.js";
import {
  DEFAULT_KEYBINDINGS,
  PROMPT_ACTIONS,
  formatKeybindings,
  type Keybindings,
} from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";
import { stripAnsi } from "../utils/wrap-text.js";
import { resetAttachmentCounter, type Attachment } from "../utils/attachments.js";
import { clearAttachmentRegistry, registerAttachment, unregisterAttachment, wasEvicted } from "../utils/attachment-registry.js";

vi.mock("../config/prompt-history.js", () => ({
  loadPromptHistory: async () => [],
  savePromptHistory: async () => {},
}));

// The App-level tests below exercise the onSyncAttachments wiring in app.tsx, so
// everything the full App would normally load at startup is stubbed out.
const appBoundary = vi.hoisted(() => ({
  submit: vi.fn(),
  largePaste: undefined as ((text: string) => void) | undefined,
}));
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../hooks/use-paste-handler.js", () => ({
  useClipboardImageDetector: (
    _onImage: unknown,
    _enabled: unknown,
    onLargePaste?: (text: string) => void,
  ) => {
    appBoundary.largePaste = onLargePaste;
  },
}));
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({
  refreshStableContext: async () => "",
  refreshVolatileContext: async () => ({ context: "" }),
  formatTurnContext: () => "",
}));
vi.mock("../agent/planner.js", () => ({
  shouldAutoPlan: () => false,
  savePlan: vi.fn(async () => {}),
  loadPlan: async () => null,
  clearPlan: vi.fn(async () => {}),
  isPlanActive: () => false,
  setPlanScope: vi.fn(),
  adoptPlanScope: vi.fn(),
  prunePlans: async () => {},
  formatPlanForPrompt: () => "",
  ensurePlanFile: async () => {},
}));
vi.mock("../hooks/use-agent.js", () => ({
  useAgent: () => ({
    messages: [],
    isLoading: false,
    toolCalls: [],
    subagentStates: [],
    loadedPlugins: [],
    mcpServers: [],
    mcpPromptCommands: [],
    skillCommands: [],
    agentCommands: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0 },
    pendingConfirmation: null,
    conversation: { getMessages: () => [] },
    submit: appBoundary.submit,
    cancel: vi.fn(),
  }),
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
    expect(overview.find((line) => /^\s+undo\s/.test(line))).toContain("⌃_, ⌃⇧-");
    expect(overview.find((line) => /^\s+redo\s/.test(line))).toContain("⌃⇧_, ⌃Y");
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

const appConfig: AgavConfig = {
  provider: "anthropic",
  model: "mock",
  effort: "low",
  maxTokens: 1000,
  maxIterations: 2,
  errorRetries: 1,
  permissionMode: "ask",
};

const stubAttachment = (id: number): Attachment => ({
  id,
  kind: "paste",
  summary: "stub",
  source: { type: "text", text: "" },
  contentBlock: { type: "text", text: "" },
  createdAt: 0,
  label: `<<Pasted #${id} · stub>>`,
});

/** Mount the full App so `onSyncAttachments` runs against the real attachment registry. */
async function mountApp() {
  const stdout = Object.assign(new EventEmitter(), {
    columns: 200,
    rows: 24,
    fd: 1,
    isTTY: true,
    write: () => true,
  }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: vi.fn(),
    resume: vi.fn(),
    pause: vi.fn(),
    read: () => null,
  }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
  ink.render(h(App, { config: appConfig, keybindings: DEFAULT_KEYBINDINGS }));
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 20));
      // eslint-disable-next-line no-await-in-loop
      await ink.waitUntilRenderFlush();
    }
  };
  await settle();
  const frame = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput);
  const tileIds = () => [...frame().matchAll(/<<Pasted #(\d+) ·/g)].map((match) => Number(match[1]));
  // The footer shows `Error: <text>` for a single notice and `Error · /notices: <text>` once several have stacked up.
  const notice = () => frame().split("\n").map((row) => row.trim()).find((row) => /^Error( · \/notices)?: Attachment #/.test(row)) ?? null;
  return {
    tileIds,
    notice,
    paste: async (text: string) => {
      appBoundary.largePaste!(text);
      await settle();
    },
    press: async (seq: string) => {
      stdin.emit("data", Buffer.from(seq));
      await settle();
    },
    close: () => {
      ink.unmount();
      stdoutSpy.mockRestore();
    },
  };
}

describe("App attachment resync on undo and redo", () => {
  beforeEach(() => {
    appBoundary.submit.mockReset().mockResolvedValue(true);
    appBoundary.largePaste = undefined;
    clearAttachmentRegistry();
    resetAttachmentCounter();
  });

  it("restores resolvable attachments silently, so Enter sends their content again", async () => {
    const app = await mountApp();
    try {
      await app.paste("payload one\nline2\nline3\nline4\nline5");
      const [id] = app.tileIds();
      expect(id).toBeGreaterThan(0);
      expect(app.notice()).toBeNull();

      await app.press(UNDO);
      expect(app.tileIds()).toEqual([]);
      expect(app.notice()).toBeNull();

      await app.press(REDO);
      expect(app.tileIds()).toEqual([id]);
      expect(app.notice()).toBeNull();

      await app.press(ENTER);
      await vi.waitFor(() => expect(appBoundary.submit).toHaveBeenCalledTimes(1));
      const [, blocks] = appBoundary.submit.mock.calls[0]!;
      expect(blocks).toEqual([{ type: "text", text: "payload one\nline2\nline3\nline4\nline5" }]);
    } finally {
      app.close();
    }
  });

  it("names evicted and missing attachments whose tiles come back as text only", async () => {
    const app = await mountApp();
    try {
      await app.paste("payload one\nline2\nline3\nline4\nline5");
      await app.paste("payload two\nline2\nline3\nline4\nline5");
      const [evictedId, missingId] = app.tileIds();
      expect(app.tileIds()).toHaveLength(2);
      expect(evictedId).toBeGreaterThan(0);
      expect(missingId).toBe(evictedId! + 1);

      // A long session evicts the oldest records once the registry cap is hit...
      for (let i = 0; evictedId !== undefined && !wasEvicted(evictedId) && i < 1000; i++) registerAttachment(stubAttachment(1_000_000 + i));
      expect(wasEvicted(evictedId!)).toBe(true);
      // ...while a tile expanded back to text is simply forgotten.
      unregisterAttachment(missingId!);

      await app.press(UNDO);
      expect(app.tileIds()).toEqual([evictedId]);
      expect(app.notice()).toBe(
        `Error: Attachment #${evictedId} is no longer available. Its tile was restored as text only; paste the content again to attach it.`,
      );

      // A second distinct notice makes the footer prefix the latest one with the /notices hint.
      await app.press(REDO);
      expect(app.tileIds()).toEqual([evictedId, missingId]);
      expect(app.notice()).toBe(
        `Error · /notices: Attachment #${evictedId} is no longer available. Attachment #${missingId} could not be found. Their tiles were restored as text only; paste the content again to attach it.`,
      );
    } finally {
      app.close();
    }
  });
});
