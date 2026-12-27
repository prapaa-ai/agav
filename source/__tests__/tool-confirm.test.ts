import { EventEmitter } from "node:events";
import { act, createElement as h } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../ink/termio/clipboard.js", () => ({
  writeClipboard: vi.fn(),
}));

import { writeClipboard } from "../ink/termio/clipboard.js";
import Ink from "../ink/ink.js";
import ToolConfirm from "../components/tool-confirm.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import stringWidth from "string-width";
import { resolveShellCwd } from "../utils/shell-cwd.js";

const writeClipboardMock = vi.mocked(writeClipboard);
const prefixWidth = stringWidth("Feedback for agent: ");

function findNodeWithHandler(node: any, handlerName: string): any {
  if (node && typeof node[handlerName] === "function") return node;
  for (const child of node?.childNodes ?? []) {
    const found = findNodeWithHandler(child, handlerName);
    if (found) return found;
  }
  return null;
}

async function mount(props: Partial<Parameters<typeof ToolConfirm>[0]> = {}, { columns = 80, rows = 24 } = {}) {
  const chunks: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows,
    write: (text: string) => { chunks.push(text); return true; },
  }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => stdin,
    resume: () => stdin,
    pause: () => stdin,
    read: () => null,
  }) as unknown as NodeJS.ReadStream;

  const onConfirm = vi.fn();
  const instance = new Ink({
    stdout,
    stdin,
    stderr: stdout,
    patchConsole: false,
    exitOnCtrlC: false,
    alternateScreen: false,
    maxFps: 30,
  });

  instance.render(
    h(ToolConfirm, {
      toolName: "write_file",
      input: { path: "test.txt", content: "data" },
      onConfirm,
      keybindings: DEFAULT_KEYBINDINGS,
      ...props,
    }),
  );

  await new Promise((resolve) => setTimeout(resolve, 30));
  await instance.waitUntilRenderFlush();

  const stripAnsi = (text: string) => text.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  const getFrame = () => {
    const frames = chunks.filter((chunk) => /[a-z0-9]/i.test(stripAnsi(chunk)));
    return stripAnsi(frames.at(-1) ?? "");
  };

  return { instance, stdin, stdout, onConfirm, getFrame };
}

describe("ToolConfirm shell commands", () => {
  const flush = async (instance: Ink) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    await instance.waitUntilRenderFlush();
  };

  const renderAfterInput = async (instance: Ink, sendInput: () => void) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await act(sendInput);
      await instance.waitUntilRenderFlush();
    } finally {
      vi.unstubAllGlobals();
    }
  };

  const clickRow = async (ui: Awaited<ReturnType<typeof mount>>, text: string) => {
    const row = ui.getFrame().split("\n").findIndex((line) => line.includes(text));
    expect(row).toBeGreaterThanOrEqual(0);
    await renderAfterInput(ui.instance, () => {
      ui.stdin.emit("data", `\x1b[<0;5;${row + 1}M\x1b[<0;5;${row + 1}m`);
    });
  };

  it.each(["run_command", "skill_shell_block"])("starts with the compact %s preview and expands on click", async (toolName) => {
    const first = `printf '%s' '${"x".repeat(90)}'`;
    const last = `printf '%s' '${process.cwd()}/test.txt'`;
    const ui = await mount({ toolName, input: { command: `${first}\n${last}` } }, { columns: 160 });
    try {
      const compact = ui.getFrame();
      expect(compact).toContain(`command: ${first.slice(0, 80)}...`);
      expect(compact.split(first.slice(0, 60))).toHaveLength(2);
      expect(compact).not.toContain(last);

      await clickRow(ui, "command:");
      expect(ui.getFrame()).toContain(first);
      expect(ui.getFrame()).toContain(last);
      expect(ui.getFrame()).not.toContain("...");

      await clickRow(ui, "command:");
      expect(ui.getFrame()).toBe(compact);
      expect(ui.onConfirm).not.toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });

  it("labels where a run_command starts, flagging a directory outside the workspace", async () => {
    const outside = await mount({ toolName: "run_command", input: { command: "npm test", cwd: ".." } });
    try {
      expect(outside.getFrame()).toContain(`in ${resolveShellCwd("..").dir} (outside workspace)`);
      expect(outside.onConfirm).not.toHaveBeenCalled();
    } finally { outside.instance.unmount(); }

    const inside = await mount({ toolName: "run_command", input: { command: "npm test", cwd: "source" } });
    try {
      const frame = inside.getFrame();
      expect(frame).toContain(`in ${resolveShellCwd("source").dir}`);
      expect(frame).not.toContain("outside workspace");
    } finally { inside.instance.unmount(); }
  });

  it.each(["run_command", "skill_shell_block"])("only hints when the %s compact preview is truncated", async (toolName) => {
    for (const command of ["npm test", "npm test\nnpm run build", "x".repeat(80)]) {
      const ui = await mount({ toolName, input: { command } });
      try {
        expect(ui.getFrame()).not.toContain("[E]xpand");
        await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "e"); });
        expect(ui.getFrame()).toContain("[E] Collapse");
        await clickRow(ui, "command:");
        expect(ui.getFrame()).not.toContain("[E]xpand");
        expect(ui.getFrame()).not.toContain("[E] Collapse");
        expect(ui.onConfirm).not.toHaveBeenCalled();
      } finally { ui.instance.unmount(); }
    }
    const ui = await mount({ toolName, input: { command: "x".repeat(81) } });
    try { expect(ui.getFrame()).toContain("[E]xpand"); }
    finally { ui.instance.unmount(); }
  });

  it.each(["run_command", "skill_shell_block"])("toggles %s preview with E without deciding, even with conflicting bindings", async (toolName) => {
    const command = `BEGIN_${"x".repeat(90)}_END`;
    const ui = await mount({ toolName, input: { command }, keybindings: { ...DEFAULT_KEYBINDINGS, detachSession: ["e"], submit: ["e"], cancel: ["e"] } }, { columns: 160 });
    try {
      expect(ui.getFrame()).toContain("[E]xpand");
      expect(ui.getFrame()).not.toContain("_END");
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "e"); });
      expect(ui.getFrame()).toContain(command);
      expect(ui.getFrame()).toContain("[E] Collapse");
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "E"); });
      expect(ui.getFrame()).not.toContain("_END");
      expect(ui.getFrame()).toContain("[E]xpand");
      expect(ui.onConfirm).not.toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });

  it("keeps E in feedback and submits the denial normally", async () => {
    const ui = await mount({ toolName: "run_command", input: { command: "echo hello" } });
    try {
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "d"); });
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "eE"); });
      expect(ui.getFrame()).toContain("eE");
      expect(ui.onConfirm).not.toHaveBeenCalled();
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "\r"); });
      expect(ui.onConfirm).toHaveBeenCalledExactlyOnceWith({ choice: "no", feedback: "eE" });
    } finally { ui.instance.unmount(); }
  });

  it("resets the scroll position on collapse and the preview for a new request", async () => {
    const input = { command: `START_${"x".repeat(400)}_END` };
    const ui = await mount({ toolName: "run_command", input }, { columns: 40, rows: 16 });
    try {
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "e"); });
      expect(ui.getFrame()).toContain("START_");
      await renderAfterInput(ui.instance, () => { for (let i = 0; i < 20; i++) ui.stdin.emit("data", "\x1b[B"); });
      expect(ui.getFrame()).toContain("_END");
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "e"); });
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "e"); });
      expect(ui.getFrame()).toContain("START_");
      expect(ui.getFrame()).not.toContain("_END");
      ui.instance.render(h(ToolConfirm, { toolName: "run_command", input: { ...input }, onConfirm: ui.onConfirm, keybindings: DEFAULT_KEYBINDINGS }));
      await flush(ui.instance);
      expect(ui.getFrame()).toContain("[E]xpand");
      expect(ui.getFrame()).not.toContain("_END");
      expect(ui.onConfirm).not.toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });

  it("shows the shortcut and scrollable command in a narrow terminal", async () => {
    const ui = await mount({ toolName: "run_command", input: { command: `START_${"x".repeat(150)}_END` } }, { columns: 18, rows: 16 });
    try {
      expect(ui.getFrame()).toContain("[E]xpand");
      await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", "e"); });
      expect(ui.getFrame()).toContain("[E] Collapse");
      expect(ui.getFrame()).toContain("START_");
      await renderAfterInput(ui.instance, () => { for (let i = 0; i < 20; i++) ui.stdin.emit("data", "\x1b[B"); });
      expect(ui.getFrame()).toContain("_END");
      expect(ui.onConfirm).not.toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });

  it("ignores modified, repeated and released E, and leaves other tools unchanged", async () => {
    const ui = await mount({ toolName: "run_command", input: { command: "x".repeat(81) }, keybindings: { ...DEFAULT_KEYBINDINGS, submit: ["e"] } });
    try {
      for (const key of ["\x1b[101;5u", "\x1b[101;1:2u", "\x1b[101;1:3u"]) {
        await renderAfterInput(ui.instance, () => { ui.stdin.emit("data", key); });
        expect(ui.getFrame()).toContain("[E]xpand");
        expect(ui.onConfirm).not.toHaveBeenCalled();
      }
    } finally { ui.instance.unmount(); }
    const other = await mount();
    try {
      await renderAfterInput(other.instance, () => { other.stdin.emit("data", "e"); });
      expect(other.getFrame()).not.toContain("[E]xpand");
      expect(other.onConfirm).not.toHaveBeenCalled();
      await renderAfterInput(other.instance, () => { other.stdin.emit("data", "y"); });
      expect(other.onConfirm).toHaveBeenCalledExactlyOnceWith("yes");
    } finally { other.instance.unmount(); }
  });

  it.each([
    { length: 175, presses: 1 },
    { length: 400, presses: 20 },
  ])("scrolls to the end of a wrapped command in $presses Down Arrow presses while keeping approval visible", async ({ length, presses }) => {
    const input = { command: `printf '%s' 'START_${"x".repeat(length)}_END'`, timeout_ms: 5000 };
    const ui = await mount({ toolName: "run_command", input }, { columns: 40, rows: 16 });
    const { instance, stdin, onConfirm, getFrame } = ui;
    try {
      expect(getFrame()).not.toContain("Scroll command");
      await clickRow(ui, "command:");
      expect(getFrame()).toContain("START_");
      expect(getFrame()).not.toContain("_END");
      expect(getFrame()).toContain("Scroll command");
      expect(getFrame()).toContain("timeout_ms: 5000");
      expect(getFrame()).toContain("[Y]es");

      await renderAfterInput(instance, () => {
        for (let i = 0; i < presses; i++) stdin.emit("data", "\x1b[B");
      });
      expect(getFrame()).toContain("_END'");
      expect(getFrame()).not.toContain("START_");
      expect(getFrame()).toContain("[Y]es");
      expect(onConfirm).not.toHaveBeenCalled();

      await renderAfterInput(instance, () => { stdin.emit("data", "y"); });
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith("yes");
    } finally { instance.unmount(); }
  });

  it("reflows on a width-only resize and scrolls with the mouse wheel", async () => {
    const input = { command: `printf '%s' 'START_${"x".repeat(196)}_END'` };
    const ui = await mount({ toolName: "run_command", input }, { columns: 80, rows: 16 });
    const { instance, stdin, stdout, onConfirm, getFrame } = ui;
    try {
      await clickRow(ui, "command:");
      expect(getFrame()).toContain("_END'");
      expect(getFrame()).not.toContain("Scroll command");

      stdout.columns = 35;
      stdout.emit("resize");
      await flush(instance);
      expect(getFrame()).toContain("Scroll command");
      expect(getFrame()).not.toContain("_END'");

      const commandRow = getFrame().split("\n").findIndex((line) => line.includes("START_"));
      stdin.emit("data", `\x1b[<65;5;${commandRow + 1}M`);
      await flush(instance);
      expect(getFrame()).toContain("_END'");
      expect(onConfirm).not.toHaveBeenCalled();
    } finally { instance.unmount(); }
  });

  it("displays terminal control bytes as text", async () => {
    const ui = await mount({ toolName: "run_command", input: { command: "printf '\x1b[2J\r\tend'" } });
    try {
      await clickRow(ui, "command:");
      expect(ui.getFrame()).toContain("printf '\\x1b[2J\\x0d\\x09end'");
    } finally { ui.instance.unmount(); }
  });
});

describe("ToolConfirm diff preview", () => {
  const renderAfterInput = async (instance: Ink, sendInput: () => void) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await act(sendInput);
      await instance.waitUntilRenderFlush();
    } finally {
      vi.unstubAllGlobals();
    }
  };
  const editInput = { path: "src/long.ts", old_string: "a", new_string: "b" };
  const diffOf = (count: number) => Array.from({ length: count }, (_, i) => ({ type: "add" as const, lineNo: i + 1, text: `LINE_${i + 1}_` }));

  it("counts changes outside the visible diff and excludes context and separators", async () => {
    const { instance, getFrame } = await mount({
      toolName: "edit_file", input: editInput,
      diffLines: [...diffOf(80), { type: "context", text: "same" }, { type: "separator", text: "" }, { type: "remove", text: "gone" }],
    });
    try {
      expect(getFrame()).toContain("Allow Edit File? +80 −1");
    } finally { instance.unmount(); }
  });

  it("keeps queue and server information ahead of counts on narrow terminals", async () => {
    const { instance, getFrame } = await mount({
      toolName: "edit_file", input: editInput, diffLines: diffOf(123),
      queuePosition: { position: 1, total: 3 }, mcpServerName: "repo",
    }, { columns: 40 });
    try {
      expect(getFrame()).toContain("Allow Edit File? (1 of 3) (MCP: repo)");
    } finally { instance.unmount(); }
  });

  it("shows a diff that fits in full, without a scroll hint", async () => {
    const { instance, getFrame } = await mount({ toolName: "edit_file", input: editInput, diffLines: diffOf(8) });
    try {
      expect(getFrame()).toContain("Allow Edit File? +8");
      expect(getFrame()).not.toContain("−0");
      for (let i = 1; i <= 8; i++) expect(getFrame()).toContain(`  ${i} + LINE_${i}_`);
      expect(getFrame()).not.toContain("Scroll diff");
      expect(getFrame()).not.toContain("more lines");
    } finally { instance.unmount(); }
  });

  it("scrolls a long diff with the arrow keys and keeps Y working", async () => {
    const { instance, stdin, onConfirm, getFrame } = await mount({ toolName: "edit_file", input: editInput, diffLines: diffOf(180) }, { columns: 80, rows: 24 });
    try {
      const frame = getFrame();
      expect(frame).toContain("  1 + LINE_1_");
      expect(frame).not.toContain("LINE_180_");
      expect(frame).not.toContain("more lines");
      const shown = Number(/↑↓: Scroll diff \((\d+) of 180 lines\)/.exec(frame)?.[1]);
      expect(shown).toBeGreaterThanOrEqual(3);
      expect(frame).toContain(`LINE_${shown}_`);
      expect(frame).not.toContain(`LINE_${shown + 1}_`);
      expect(frame).toContain("[Y]es");
      expect(frame.split("\n").length).toBeLessThanOrEqual(24);

      await renderAfterInput(instance, () => { stdin.emit("data", "\x1b[B"); });
      expect(getFrame()).not.toContain("LINE_1_");
      expect(getFrame()).toContain(`LINE_${shown + 1}_`);
      expect(getFrame()).toContain(`Scroll diff (${shown + 1} of 180 lines)`);

      await renderAfterInput(instance, () => { for (let i = 0; i < 200; i++) stdin.emit("data", "\x1b[B"); });
      expect(getFrame()).toContain("180 + LINE_180_");
      expect(getFrame()).toContain("Scroll diff (180 of 180 lines)");

      await renderAfterInput(instance, () => { stdin.emit("data", "\x1b[A"); });
      expect(getFrame()).not.toContain("LINE_180_");
      expect(onConfirm).not.toHaveBeenCalled();

      await renderAfterInput(instance, () => { stdin.emit("data", "y"); });
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith("yes");
    } finally { instance.unmount(); }
  });

  it("scrolls with the mouse wheel and keeps the region and shortcuts usable in a small terminal", async () => {
    const { instance, stdin, onConfirm, getFrame } = await mount({ toolName: "edit_file", input: editInput, diffLines: diffOf(60) }, { columns: 40, rows: 10 });
    try {
      expect(getFrame()).toContain("Scroll diff (3 of 60 lines)");
      expect(getFrame()).toContain("[Y]es");
      const row = getFrame().split("\n").findIndex((line) => line.includes("LINE_1_"));
      expect(row).toBeGreaterThanOrEqual(0);
      await renderAfterInput(instance, () => { stdin.emit("data", `\x1b[<65;5;${row + 1}M`); });
      expect(getFrame()).toContain("Scroll diff (6 of 60 lines)");
      expect(getFrame()).toContain("LINE_6_");
      expect(getFrame()).not.toContain("LINE_3_");

      await renderAfterInput(instance, () => { stdin.emit("data", "a"); });
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith("always");
    } finally { instance.unmount(); }
  });
});

describe("ToolConfirm UI", () => {
  beforeEach(() => {
    writeClipboardMock.mockClear();
  });

  it.each([false, true])("consumes configured detach prefixes and submit collisions (feedback=%s)", async feedback => {
    const { instance, stdin, onConfirm } = await mount({ detachAvailable: true,
      keybindings: { ...DEFAULT_KEYBINDINGS, detachSession: ["ctrl+u enter"], submit: ["enter"] } });
    try {
      if (feedback) {
        stdin.emit("data", "d");
        await new Promise(resolve => setTimeout(resolve, 30));
        stdin.emit("data", "keep feedback");
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      stdin.emit("data", "\x15");
      await new Promise(resolve => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(onConfirm).not.toHaveBeenCalled();
      if (feedback) {
        stdin.emit("data", "\r");
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(onConfirm).toHaveBeenCalledWith({ choice: "no", feedback: "keep feedback" });
      }
    } finally { instance.unmount(); }
  });

  it("approves on 'y'", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "y");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith("yes");
    } finally {
      instance.unmount();
    }
  });

  it("denies immediately on 'n' without entering feedback mode", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "n");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith("no");
    } finally {
      instance.unmount();
    }
  });

  it("approves always on 'a'", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "a");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith("always");
    } finally {
      instance.unmount();
    }
  });

  it("enters feedback mode on 'd', accepts text, and submits denial with feedback on Enter", async () => {
    const { instance, stdin, onConfirm, getFrame } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(getFrame()).toContain("Feedback for agent");

      stdin.emit("data", "use existing utilities");
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "use existing utilities",
      });
    } finally {
      instance.unmount();
    }
  });

  it("treats empty or whitespace-only feedback on Enter as plain 'no'", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "   ");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith("no");
    } finally {
      instance.unmount();
    }
  });

  it("cancels feedback mode on Escape without resolving, returning to main prompt", async () => {
    const { instance, stdin, onConfirm, getFrame } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(getFrame()).toContain("Feedback for agent");

      stdin.emit("data", "aborted feedback");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Press Escape to cancel feedback mode
      stdin.emit("data", "\x1b");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await instance.waitUntilRenderFlush();
      expect(onConfirm).not.toHaveBeenCalled();
      expect(getFrame()).not.toContain("Feedback for agent");

      // Now pressing 'y' should approve
      stdin.emit("data", "y");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onConfirm).toHaveBeenCalledWith("yes");
    } finally {
      instance.unmount();
    }
  });

  it("handles backspace key while typing feedback", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "abc");
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "\x7f"); // Backspace
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "ab",
      });
    } finally {
      instance.unmount();
    }
  });

  it("counts graphemes and warns only when feedback is truncated", async () => {
    const { instance, stdin, getFrame } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(getFrame()).toContain("0/500");
      const enter = async (data: string) => {
        stdin.emit("data", data);
        await instance.waitUntilRenderFlush();
      };
      await enter("👋🏽e\u0301");
      expect(getFrame()).toContain("2/500");
      await enter("a".repeat(498));
      expect(getFrame()).toContain("500/500");
      expect(getFrame()).not.toContain("Feedback limit reached");
      await enter("!");
      expect(getFrame()).toContain("Feedback limit reached");
      await enter("\x7f");
      expect(getFrame()).toContain("499/500");
      expect(getFrame()).not.toContain("Feedback limit reached");
      await enter("\x1b[200~xy\x1b[201~");
      expect(getFrame()).toContain("500/500");
      expect(getFrame()).toContain("Feedback limit reached");
    } finally {
      instance.unmount();
    }
  });

  it("supports navigating cursor with left/right arrows and inserting mid-text", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "ac");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x1b[D"); // Left arrow
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "b");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "abc",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports home and end keys for cursor navigation", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "world");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x1b[H"); // Home
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "hello ");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x1b[F"); // End
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "!");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "hello world!",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports forward delete key", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "axb");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x1b[D"); // Left arrow past 'b'
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x1b[D"); // Left arrow past 'x'
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x1b[3~"); // Forward Delete 'x'
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "ab",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports text selection with shift+left and replacing selection by typing", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "hello world");
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (let i = 0; i < 5; i++) {
        stdin.emit("data", "\x1b[1;2D"); // Shift+Left
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      stdin.emit("data", "there");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "hello there",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports deleting selection with backspace", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "delete this");
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (let i = 0; i < 4; i++) {
        stdin.emit("data", "\x1b[1;2D"); // Shift+Left over "this"
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      stdin.emit("data", "\x7f"); // Backspace
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "delete",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports deleteWordBackward (Ctrl+W)", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "foo bar baz");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x17"); // Ctrl+W
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "foo bar",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports clearInput (Ctrl+U)", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "mistake text");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x15"); // Ctrl+U
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "correct");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "correct",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports copying selection with Ctrl+C and cutting selection with Ctrl+X", async () => {
    const { instance, stdin, stdout, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "copy me");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Select all with Ctrl+A
      stdin.emit("data", "\x01");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Copy with Ctrl+C
      stdin.emit("data", "\x03");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(writeClipboardMock).toHaveBeenCalledWith(stdout, "copy me");

      // Cut with Ctrl+X
      stdin.emit("data", "\x18");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(writeClipboardMock).toHaveBeenLastCalledWith(stdout, "copy me");

      // Type replacement and submit
      stdin.emit("data", "new text");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "new text",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports bracketed paste, inserting at cursor", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "prefix ");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\x1b[200~pasted payload\x1b[201~");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "prefix pasted payload",
      });
    } finally {
      instance.unmount();
    }
  });

  it("supports bracketed paste replacing an active selection", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "hello world");
      await new Promise((resolve) => setTimeout(resolve, 30));

      for (let i = 0; i < 5; i++) {
        stdin.emit("data", "\x1b[1;2D"); // Shift+Left over "world"
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      stdin.emit("data", "\x1b[200~there\x1b[201~");
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "hello there",
      });
    } finally {
      instance.unmount();
    }
  });

  it("handles rapid typing and submission in the same tick without stale state", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      // Send 'd', text, and enter rapidly without waiting for render flush between them
      stdin.emit("data", "d");
      stdin.emit("data", "rapid message");
      stdin.emit("data", "\r");

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "rapid message",
      });
    } finally {
      instance.unmount();
    }
  });

  it("handles rapid cursor movement and editing before commit", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      stdin.emit("data", "ac");
      stdin.emit("data", "\x1b[D"); // Left arrow
      stdin.emit("data", "b");
      stdin.emit("data", "\r");

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "abc",
      });
    } finally {
      instance.unmount();
    }
  });

  it("enforces grapheme limit at 500 and allows replacement over selection when full", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));

      const hand = "👋🏽"; // 1 grapheme cluster (4 UTF-16 code units)
      // Type 500 composite graphemes
      stdin.emit("data", hand.repeat(500));
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Attempt to type a 501st grapheme — should be rejected
      stdin.emit("data", "!");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Select the last 3 hands using Shift+Left
      for (let i = 0; i < 3; i++) {
        stdin.emit("data", "\x1b[1;2D");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      // Replace selection with "🎉" (1 grapheme)
      stdin.emit("data", "🎉");
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: `${hand.repeat(497)}🎉`,
      });
    } finally {
      instance.unmount();
    }
  });

  it("handles pasting beyond remaining capacity in the middle of text", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "prefix suffix");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Move caret 6 positions left (to between "prefix " and "suffix")
      for (let i = 0; i < 6; i++) {
        stdin.emit("data", "\x1b[D");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      // Paste 600 characters; only 500 - 13 = 487 should fit
      stdin.emit("data", `\x1b[200~${"x".repeat(600)}\x1b[201~`);
      await new Promise((resolve) => setTimeout(resolve, 50));

      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: `prefix ${"x".repeat(487)}suffix`,
      });
    } finally {
      instance.unmount();
    }
  });

  it("handles composite emoji, grapheme clusters, and navigation/deletion", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Composite emoji (family + skin tone + acute e + single char)
      const family = "👨‍👩‍👧‍👦";
      const wavingHand = "👋🏽";
      const acuteE = "e\u0301";
      stdin.emit("data", `${family}${wavingHand}${acuteE}x`);
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Left arrow past 'x'
      stdin.emit("data", "\x1b[D");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Left arrow past acuteE
      stdin.emit("data", "\x1b[D");
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Backspace deletes wavingHand
      stdin.emit("data", "\x7f");
      await new Promise((resolve) => setTimeout(resolve, 30));

      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: `${family}${acuteE}x`,
      });
    } finally {
      instance.unmount();
    }
  });

  it("positions caret on single mouse click and inserts at click position", async () => {
    const { instance, stdin, stdout, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "hello world");
      await new Promise((resolve) => setTimeout(resolve, 30));
      await instance.waitUntilRenderFlush();

      const lineNode = findNodeWithHandler((instance as any).rootNode, "onMouseDown");
      expect(lineNode).toBeDefined();

      // Click at offset 6 (before "world")
      const clickX = (lineNode.internal_x ?? 0) + prefixWidth + 6;
      lineNode.onMouseDown({ x: clickX, y: 0, button: 0 });
      lineNode.onMouseUp({ x: clickX, y: 0, button: 0 });
      lineNode.onClick({ x: clickX, y: 0, button: 0 });

      // Single click must NOT copy to clipboard
      expect(writeClipboardMock).not.toHaveBeenCalled();

      // Insert at the new caret position
      stdin.emit("data", "brave ");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "hello brave world",
      });
    } finally {
      instance.unmount();
    }
  });

  it("selects text on mouse drag and copies on mouse-up", async () => {
    const { instance, stdin, stdout, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "alpha beta gamma");
      await new Promise((resolve) => setTimeout(resolve, 30));
      await instance.waitUntilRenderFlush();

      const lineNode = findNodeWithHandler((instance as any).rootNode, "onMouseDown");
      expect(lineNode).toBeDefined();

      // Drag across "beta" (offsets 6 to 10)
      const startX = (lineNode.internal_x ?? 0) + prefixWidth + 6;
      const endX = (lineNode.internal_x ?? 0) + prefixWidth + 10;
      lineNode.onMouseDown({ x: startX, y: 0, button: 0 });
      lineNode.onMouseMove({ x: endX, y: 0, button: 0 });
      lineNode.onMouseUp({ x: endX, y: 0, button: 0 });

      // Mouse-up on drag selection copies to clipboard
      expect(writeClipboardMock).toHaveBeenCalledWith(stdout, "beta");

      // Typing replaces the drag selection
      stdin.emit("data", "delta");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "alpha delta gamma",
      });
    } finally {
      instance.unmount();
    }
  });

  it("selects word on double-click and copies on mouse-up", async () => {
    const { instance, stdin, stdout, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "one two three");
      await new Promise((resolve) => setTimeout(resolve, 30));
      await instance.waitUntilRenderFlush();

      const lineNode = findNodeWithHandler((instance as any).rootNode, "onMouseDown");
      expect(lineNode).toBeDefined();

      // Double-click within "two" (offset 5)
      const clickX = (lineNode.internal_x ?? 0) + prefixWidth + 5;
      lineNode.onMouseDown({ x: clickX, y: 0, button: 0 });
      lineNode.onMouseDown({ x: clickX, y: 0, button: 0 });
      lineNode.onMouseUp({ x: clickX, y: 0, button: 0 });

      expect(writeClipboardMock).toHaveBeenCalledWith(stdout, "two");

      // Backspace deletes the double-clicked word selection
      stdin.emit("data", "\x7f");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "one  three",
      });
    } finally {
      instance.unmount();
    }
  });

  it("selects all text on triple-click and copies on mouse-up", async () => {
    const { instance, stdin, stdout, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "all of this");
      await new Promise((resolve) => setTimeout(resolve, 30));
      await instance.waitUntilRenderFlush();

      const lineNode = findNodeWithHandler((instance as any).rootNode, "onMouseDown");
      expect(lineNode).toBeDefined();

      // Triple-click selects the full buffer
      const clickX = (lineNode.internal_x ?? 0) + prefixWidth + 3;
      lineNode.onMouseDown({ x: clickX, y: 0, button: 0 });
      lineNode.onMouseDown({ x: clickX, y: 0, button: 0 });
      lineNode.onMouseDown({ x: clickX, y: 0, button: 0 });
      lineNode.onMouseUp({ x: clickX, y: 0, button: 0 });

      expect(writeClipboardMock).toHaveBeenCalledWith(stdout, "all of this");

      // Typing replaces entire text
      stdin.emit("data", "replacement");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "replacement",
      });
    } finally {
      instance.unmount();
    }
  });

  it("clears selection on single click without deleting text", async () => {
    const { instance, stdin, onConfirm } = await mount();
    try {
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "first second");
      await new Promise((resolve) => setTimeout(resolve, 30));
      await instance.waitUntilRenderFlush();

      const lineNode = findNodeWithHandler((instance as any).rootNode, "onMouseDown");
      expect(lineNode).toBeDefined();

      // Double-click on "first" (offset 2)
      const firstX = (lineNode.internal_x ?? 0) + prefixWidth + 2;
      lineNode.onMouseDown({ x: firstX, y: 0, button: 0 });
      lineNode.onMouseDown({ x: firstX, y: 0, button: 0 });
      lineNode.onMouseUp({ x: firstX, y: 0, button: 0 });

      // Wait past the multi-click threshold (400ms) so the subsequent click is a fresh single-click
      await new Promise((resolve) => setTimeout(resolve, 450));

      // Now single-click at the end of the text (offset 12)
      const endX = (lineNode.internal_x ?? 0) + prefixWidth + 12;
      lineNode.onMouseDown({ x: endX, y: 0, button: 0 });
      lineNode.onMouseUp({ x: endX, y: 0, button: 0 });
      lineNode.onClick({ x: endX, y: 0, button: 0 });

      // Type text: "first" must NOT be deleted because selection was cleared
      stdin.emit("data", " third");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.emit("data", "\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith({
        choice: "no",
        feedback: "first second third",
      });
    } finally {
      instance.unmount();
    }
  });

  it("does not show [D]eny with feedback or enter feedback mode for background-job prompts", async () => {
    // Construct a minimal input that satisfies parseBackgroundConfirmInput():
    // action must be a string, spec must have cwd (string), isolation (truthy),
    // and invocation (shell mode requires commandText string).
    const backgroundInput = {
      action: "start",
      spec: {
        invocation: { mode: "shell", commandText: "echo hi", interpreter: "cmd" },
        cwd: process.cwd(),
        isolation: { backend: "none", required: false },
        env: {},
        credentialRefs: [],
        ownershipScope: "unverified",
        limits: {},
        headless: false,
      },
    };
    const { instance, stdin, onConfirm, getFrame } = await mount({
      toolName: "run_background_job",
      input: backgroundInput,
    });
    try {
      const frame = getFrame();
      // The [D]eny with feedback option must not appear on background prompts
      expect(frame).not.toContain("[D]");
      expect(frame).not.toContain("Deny with feedback");

      // Pressing 'd' must not enter feedback mode
      stdin.emit("data", "d");
      await new Promise((resolve) => setTimeout(resolve, 50));
      await instance.waitUntilRenderFlush();
      expect(getFrame()).not.toContain("Feedback for agent");
      expect(onConfirm).not.toHaveBeenCalled();

      // 'n' must still resolve with "no"
      stdin.emit("data", "n");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onConfirm).toHaveBeenCalledWith("no");
    } finally {
      instance.unmount();
    }
  });
});

describe("ToolConfirm clickable controls", () => {
  const textOf = (node: any): string =>
    node?.nodeName === "#text" ? String(node.nodeValue ?? "") : (node?.childNodes ?? []).map(textOf).join("");
  const findControl = (node: any, label: string): any => {
    if (node && typeof node.onClick === "function" && textOf(node).includes(label)) return node;
    for (const child of node?.childNodes ?? []) {
      const found = findControl(child, label);
      if (found) return found;
    }
    return null;
  };
  const event = { x: 0, y: 0, button: 0, ctrl: false, alt: false, shift: false };
  const click = (control: any, at = { ...event, x: control.internal_x, y: control.internal_y }) => {
    control.onMouseDown(at);
    control.onClick(at);
  };
  const flush = async (instance: any) => { await new Promise((resolve) => setTimeout(resolve, 30)); await instance.waitUntilRenderFlush(); };

  it.each([["[Y]es", "yes"], ["[N]o", "no"], ["[A]lways", "always"]])("clicking %s answers %s", async (label, choice) => {
    const { instance, onConfirm } = await mount();
    try {
      click(findControl((instance as any).rootNode, label));
      expect(onConfirm).toHaveBeenCalledWith(choice);
    } finally { instance.unmount(); }
  });

  it("shows no Always control when explicit approval is required", async () => {
    const { instance, getFrame } = await mount({ explicitApprovalOnly: true });
    try {
      expect(getFrame()).not.toContain("[A]lways");
      expect(findControl((instance as any).rootNode, "[A]lways")).toBeNull();
    } finally { instance.unmount(); }
  });

  it("says on the Always control that it switches the session to auto-accept", async () => {
    const { instance, getFrame } = await mount();
    try {
      expect(getFrame()).toContain("[Y]es  [N]o  [D]eny with feedback  [A]lways (auto-accept this session)");
    } finally { instance.unmount(); }
  });

  it("labels Always as one call under an org floor, without changing what the key sends", async () => {
    const { instance, stdin, onConfirm, getFrame } = await mount({ alwaysApprovesOnce: true });
    try {
      expect(getFrame()).toContain("[A]lways (this call only: org policy)");
      expect(getFrame()).not.toContain("auto-accept this session");
      // The queue, not the prompt, downgrades the answer.
      stdin.emit("data", "a");
      await flush(instance);
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith("always");
    } finally { instance.unmount(); }
  });

  it("keeps Always hidden where a blanket approval cannot apply, whatever the org floor", async () => {
    const background = {
      action: "start",
      spec: {
        invocation: { mode: "shell", commandText: "echo hi", interpreter: "cmd" },
        cwd: process.cwd(), isolation: { backend: "none", required: false }, env: {}, credentialRefs: [],
        ownershipScope: "unverified", limits: {}, headless: false,
      },
    };
    for (const props of [{ explicitApprovalOnly: true, alwaysApprovesOnce: true }, { toolName: "run_background_job", input: background }]) {
      const { instance, getFrame } = await mount(props);
      try {
        expect(getFrame()).toContain("[Y]es");
        expect(getFrame()).not.toContain("[A]lways");
      } finally { instance.unmount(); }
    }
  });

  it("opens the feedback editor by click, then submits or cancels by click", async () => {
    const first = await mount();
    try {
      click(findControl((first.instance as any).rootNode, "[D]eny with feedback"));
      await flush(first.instance);
      expect(first.getFrame()).toContain("Feedback for agent");
      first.stdin.emit("data", "use the helper");
      await flush(first.instance);
      click(findControl((first.instance as any).rootNode, "Submit denial"));
      expect(first.onConfirm).toHaveBeenCalledWith({ choice: "no", feedback: "use the helper" });
    } finally { first.instance.unmount(); }

    const second = await mount();
    try {
      click(findControl((second.instance as any).rootNode, "[D]eny with feedback"));
      await flush(second.instance);
      click(findControl((second.instance as any).rootNode, "[Esc] Cancel"));
      await flush(second.instance);
      expect(second.getFrame()).toContain("[Y]es");
      expect(second.getFrame()).not.toContain("Feedback for agent");
      expect(second.onConfirm).not.toHaveBeenCalled();
    } finally { second.instance.unmount(); }
  });

  it("discards a press when its prompt is replaced before release", async () => {
    const { instance, onConfirm } = await mount();
    try {
      findControl((instance as any).rootNode, "[Y]es").onMouseDown(event);
      instance.render(h(ToolConfirm, { toolName: "write_file", input: { path: "next.txt", content: "x" }, onConfirm, keybindings: DEFAULT_KEYBINDINGS }));
      await flush(instance);
      const yes = findControl((instance as any).rootNode, "[Y]es");
      yes.onClick(event);
      expect(onConfirm).not.toHaveBeenCalled();

      click(yes);
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith("yes");
    } finally { instance.unmount(); }
  });

  it("blocks a rapid repeat at the same cell in the feedback editor, not a click elsewhere", async () => {
    const { instance, onConfirm, getFrame } = await mount();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      click(findControl((instance as any).rootNode, "[D]eny with feedback"), event);
      await flush(instance);
      click(findControl((instance as any).rootNode, "Submit denial"), event);
      expect(onConfirm).not.toHaveBeenCalled();
      expect(getFrame()).toContain("Feedback for agent");

      const cancel = findControl((instance as any).rootNode, "[Esc] Cancel");
      const elsewhere = { ...event, x: 1 };
      cancel.onMouseDown(elsewhere);
      cancel.onClick(elsewhere);
      await flush(instance);
      expect(getFrame()).not.toContain("Feedback for agent");
      expect(onConfirm).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); instance.unmount(); }
  });

  it("answers a background-job prompt by click", async () => {
    const input = {
      action: "start",
      spec: {
        invocation: { mode: "shell", commandText: "echo hi", interpreter: "cmd" },
        cwd: process.cwd(), isolation: { backend: "none", required: false }, env: {}, credentialRefs: [],
        ownershipScope: "unverified", limits: {}, headless: false,
      },
    };
    const { instance, onConfirm } = await mount({ toolName: "run_background_job", input });
    try {
      expect(findControl((instance as any).rootNode, "[D]eny with feedback")).toBeNull();
      click(findControl((instance as any).rootNode, "[N]o"));
      expect(onConfirm).toHaveBeenCalledWith("no");
    } finally { instance.unmount(); }
  });

  describe("through terminal mouse reports", () => {
    // SGR reports go through stdin, hit-testing and dispatch, as a terminal's would.
    const report = (code: number, at: { x: number; y: number }, final = "M") => `\x1b[<${code};${at.x + 1};${at.y + 1}${final}`;
    const press = (at: { x: number; y: number }) => report(0, at);
    const drag = (at: { x: number; y: number }) => report(32, at);
    const release = (at: { x: number; y: number }) => report(0, at, "m");
    const wheelDown = (at: { x: number; y: number }) => report(65, at);
    // a terminal cell inside the control, in screen rows (the frame may have scrolled)
    const cellOf = (instance: any, label: string, dx = 1, dy = 0) => {
      const node = findControl(instance.rootNode, label);
      return { x: node.internal_x + dx, y: node.internal_y + dy - instance.frameScrollOffset };
    };
    const send = async (instance: any, stdin: any, ...reports: string[]) => {
      for (const sequence of reports) stdin.emit("data", sequence);
      await flush(instance);
    };

    it.each([["[Y]es", "yes"], ["[N]o", "no"], ["[A]lways", "always"], ["[D]eny with feedback", undefined]])("accepts the first click on %s as soon as the prompt appears", async (label, choice) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const { instance, stdin, onConfirm, getFrame } = await mount();
      try {
        const at = cellOf(instance, label);
        await send(instance, stdin, press(at), release(at));
        if (choice) expect(onConfirm).toHaveBeenCalledExactlyOnceWith(choice);
        else expect(getFrame()).toContain("Feedback for agent");
      } finally { instance.unmount(); clock.mockRestore(); }
    });

    it("answers nothing for a press on one control and a release on another", async () => {
      const { instance, stdin, onConfirm } = await mount();
      try {
        await send(instance, stdin, press(cellOf(instance, "[Y]es")), release(cellOf(instance, "[N]o")));
        expect(onConfirm).not.toHaveBeenCalled();
      } finally { instance.unmount(); }
    });

    it("answers nothing for a text selection dragged onto a control", async () => {
      const { instance, stdin, onConfirm } = await mount();
      try {
        const yes = cellOf(instance, "[Y]es");
        const above = { x: yes.x, y: yes.y - 1 };
        await send(instance, stdin, press(above), drag({ x: yes.x + 2, y: above.y }), drag(yes), release(yes));
        expect(onConfirm).not.toHaveBeenCalled();
      } finally { instance.unmount(); }
    });

    it.each([
      ["within it", (start: { x: number; y: number }) => [drag({ x: start.x + 2, y: start.y }), drag({ x: start.x + 5, y: start.y }), release({ x: start.x + 5, y: start.y })]],
      ["to another row and back", (start: { x: number; y: number }) => [drag({ x: 0, y: start.y - 2 }), drag(start), release(start)]],
      ["off it, released elsewhere", (start: { x: number; y: number }) => [drag({ x: start.x + 40, y: start.y }), release({ x: start.x + 40, y: start.y })]],
      // some terminals report only the press and the release
      ["within it, with no drag reports", (start: { x: number; y: number }) => [release({ x: start.x + 4, y: start.y })]],
    ])("answers nothing for a drag that starts on a control and moves %s", async (_name, gesture) => {
      const { instance, stdin, onConfirm } = await mount();
      try {
        const start = cellOf(instance, "[A]lways");
        await send(instance, stdin, press(start), ...gesture(start));
        expect(onConfirm).not.toHaveBeenCalled();
      } finally { instance.unmount(); }
    });

    it("answers nothing when the wheel turns while a control is held", async () => {
      const { instance, stdin, onConfirm } = await mount();
      try {
        const always = cellOf(instance, "[A]lways");
        await send(instance, stdin, press(always), wheelDown(always), wheelDown(always), release(always));
        expect(onConfirm).not.toHaveBeenCalled();

        // the next plain click still counts
        await send(instance, stdin, press(always), release(always));
        expect(onConfirm).toHaveBeenCalledWith("always");
      } finally { instance.unmount(); }
    });

    it("answers nothing for a click outside the controls", async () => {
      const { instance, stdin, onConfirm } = await mount();
      try {
        const always = cellOf(instance, "[A]lways");
        const beside = { x: always.x + 40, y: always.y };
        const above = { x: always.x, y: always.y - 1 };
        await send(instance, stdin, press(beside), release(beside), press(above), release(above));
        expect(onConfirm).not.toHaveBeenCalled();
      } finally { instance.unmount(); }
    });

    it("wraps the controls onto their own rows at 18 columns, and each still answers its own choice", async () => {
      const { instance, stdin, onConfirm } = await mount({}, { columns: 18, rows: 60 });
      try {
        const labels = ["[Y]es", "[N]o", "[D]eny with feedback", "[A]lways"];
        const nodes = labels.map((label) => findControl((instance as any).rootNode, label));
        for (const node of nodes) expect(node.internal_x + node.internal_width).toBeLessThanOrEqual(18);
        // [Y]es and [N]o share the first row; the other two each start a row of their own
        expect(nodes.map((node) => node.internal_y - nodes[0].internal_y)).toEqual([0, 0, 1, 3]);

        for (const [label, choice] of [["[Y]es", "yes"], ["[N]o", "no"], ["[A]lways", "always"]]) {
          const at = cellOf(instance, label);
          await send(instance, stdin, press(at), release(at));
          expect(onConfirm).toHaveBeenLastCalledWith(choice);
        }
        // "[D]eny with feedback" is wider than the terminal; its second row is still the control
        const deny = cellOf(instance, "[D]eny with feedback", 1, 1);
        await send(instance, stdin, press(deny), release(deny));
        expect(findControl((instance as any).rootNode, "Submit denial")).not.toBeNull();
      } finally { instance.unmount(); }
    });

    it.each([
      ["auto-accept this session", {}],
      ["this call only: org policy", { alwaysApprovesOnce: true }],
    ])("gives the scoped Always label (%s) a whole row of its own at 40 columns", async (scope, props) => {
      const { instance, stdin, onConfirm, getFrame } = await mount(props, { columns: 40, rows: 60 });
      try {
        const rows = getFrame().split("\n").map((row) => row.trim());
        expect(rows).toContain("[Y]es  [N]o  [D]eny with feedback");
        expect(rows).toContain(`[A]lways (${scope})`);
        const node = findControl((instance as any).rootNode, "[A]lways");
        expect(node.internal_x + node.internal_width).toBeLessThanOrEqual(40);
        expect(node.internal_height).toBe(1);

        const at = cellOf(instance, "[A]lways", node.internal_width - 2);
        await send(instance, stdin, press(at), release(at));
        expect(onConfirm).toHaveBeenCalledExactlyOnceWith("always");
      } finally { instance.unmount(); }
    });

    it("wraps the scoped Always label inside its own control at 24 columns", async () => {
      const { instance, stdin, onConfirm, getFrame } = await mount({}, { columns: 24, rows: 60 });
      try {
        const rows = getFrame().split("\n").map((row) => row.trim());
        const first = rows.indexOf("[A]lways (auto-accept");
        expect(first).toBeGreaterThan(rows.indexOf("[D]eny with feedback"));
        expect(rows[first + 1]).toBe("this session)");
        const node = findControl((instance as any).rootNode, "[A]lways");
        expect(node.internal_x + node.internal_width).toBeLessThanOrEqual(24);

        // the wrapped second row is still the control
        const at = cellOf(instance, "[A]lways", 1, 1);
        await send(instance, stdin, press(at), release(at));
        expect(onConfirm).toHaveBeenCalledExactlyOnceWith("always");
      } finally { instance.unmount(); }
    });

    it("answers the control under the pointer after a resize", async () => {
      // The path's summary line wraps at the narrow width, so the controls move down.
      const input = { path: "source/some/longer/path/test.txt", content: "data" };
      const { instance, stdin, stdout, onConfirm } = await mount({ input }, { columns: 80, rows: 60 });
      try {
        const before = cellOf(instance, "[N]o");
        Object.assign(stdout, { columns: 18 });
        stdout.emit("resize");
        // the app re-renders the same pending confirmation at the new width
        instance.render(h(ToolConfirm, { toolName: "write_file", input, onConfirm, keybindings: DEFAULT_KEYBINDINGS }));
        await flush(instance);
        const after = cellOf(instance, "[N]o");
        expect(after).not.toEqual(before);
        await send(instance, stdin, press(after), release(after));
        expect(onConfirm).toHaveBeenCalledTimes(1);
        expect(onConfirm).toHaveBeenCalledWith("no");
      } finally { instance.unmount(); }
    });
  });
});

describe("ToolConfirm reused across prompts", () => {
  const backgroundInput = {
    action: "start",
    spec: {
      invocation: { mode: "shell", commandText: "echo hi", interpreter: "cmd" },
      cwd: process.cwd(), isolation: { backend: "none", required: false }, env: {}, credentialRefs: [],
      ownershipScope: "unverified", limits: {}, headless: false,
    },
  };
  const flush = async (instance: any) => { await new Promise((resolve) => setTimeout(resolve, 30)); await instance.waitUntilRenderFlush(); };

  it("keeps the same hooks when one instance goes from a background-job prompt to a normal one and back", async () => {
    const { instance, onConfirm, getFrame } = await mount({ toolName: "run_background_job", input: backgroundInput });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(getFrame()).not.toContain("[D]eny with feedback");
      instance.render(h(ToolConfirm, { toolName: "write_file", input: { path: "next.txt", content: "x" }, onConfirm, keybindings: DEFAULT_KEYBINDINGS }));
      await flush(instance);
      expect(errors).not.toHaveBeenCalled();
      expect(getFrame()).toContain("[D]eny with feedback");
      instance.render(h(ToolConfirm, { toolName: "run_background_job", input: backgroundInput, onConfirm, keybindings: DEFAULT_KEYBINDINGS }));
      await flush(instance);
      expect(errors).not.toHaveBeenCalled();
      expect(getFrame()).not.toContain("[D]eny with feedback");
    } finally {
      errors.mockRestore();
      instance.unmount();
    }
  });
});

describe("ToolConfirm queue position", () => {
  const headerLine = (frame: string) => frame.split("\n").find((line) => line.includes("Allow ")) ?? "";

  it("shows the prompt's place in the header when more are waiting", async () => {
    const { instance, getFrame } = await mount({ queuePosition: { position: 2, total: 4 } });
    try {
      expect(headerLine(getFrame())).toMatch(/Allow .*\? \(2 of 4\)/);
    } finally {
      instance.unmount();
    }
  });

  it("shows no position for a single prompt and keeps the prompt's height", async () => {
    const single = await mount({ queuePosition: { position: 1, total: 1 } });
    const queued = await mount({ queuePosition: { position: 1, total: 3 } });
    try {
      expect(headerLine(single.getFrame())).not.toContain(" of ");
      expect(queued.getFrame().split("\n")).toHaveLength(single.getFrame().split("\n").length);
    } finally {
      single.instance.unmount();
      queued.instance.unmount();
    }
  });

  it("keeps a long header to one row in a narrow terminal", async () => {
    const toolName = "a_long_server_name_for_this_test__run_a_tool";
    const single = await mount({ toolName, input: {} }, { columns: 40 });
    const queued = await mount({ toolName, input: {}, queuePosition: { position: 12, total: 14 } }, { columns: 40 });
    try {
      expect(queued.getFrame().split("\n")).toHaveLength(single.getFrame().split("\n").length);
      expect(headerLine(queued.getFrame())).toContain("Allow Run a tool? (12 of 14) (MCP: ");
    } finally {
      single.instance.unmount();
      queued.instance.unmount();
    }
  });
});
