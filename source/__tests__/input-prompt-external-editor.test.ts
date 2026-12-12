import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { afterEach, describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS, formatKeybindings, type Keybindings } from "../config/keybindings.js";
import { writeClipboard } from "../ink/termio/clipboard.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

vi.mock("../ink/termio/clipboard.js", () => ({ writeClipboard: vi.fn() }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: async () => {} }));

const editor = vi.hoisted(() => ({
  command: vi.fn<() => string | null>(() => "vim"),
  edit: vi.fn(),
}));
vi.mock("../utils/external-editor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/external-editor.js")>()),
  externalEditorCommand: editor.command,
  editInExternalEditor: editor.edit,
}));

const DRAFT = "explain <<Pasted #1 · 2k chars, 40 lines>> please";

function mount(keybindings: Keybindings = DEFAULT_KEYBINDINGS) {
  const state = { text: "" };
  const submit = vi.fn();
  const notice = vi.fn();
  const removeAttachment = vi.fn();
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null, ref: () => stdin, unref: () => stdin }) as unknown as NodeJS.ReadStream;
  const written: string[] = [];
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 80, rows: 24, write: (data: string) => { written.push(data); return true; } }) as unknown as NodeJS.WriteStream;
  const Host = () => {
    const [value, setValue] = useState(DRAFT); state.text = value;
    return h(InputPrompt, { value, onChange: setValue, onSubmit: submit, onNotice: notice, onRemoveAttachment: removeAttachment, keybindings });
  };
  const instance = render(h(Host), { stdin, stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: true });
  const send = async (key: string) => { stdin.emit("data", key); await new Promise(r => setTimeout(r, 40)); };
  return { state, submit, notice, removeAttachment, instance, stdin, written, send, ready: () => new Promise(r => setTimeout(r, 60)) };
}

describe("editExternal", () => {
  afterEach(() => {
    editor.command.mockReset().mockReturnValue("vim");
    editor.edit.mockReset();
  });

  it("is bound to Ctrl+X Ctrl+E and listed in the keybindings overview", () => {
    expect(DEFAULT_KEYBINDINGS.editExternal).toEqual(["ctrl+x ctrl+e"]);
    expect(formatKeybindings(DEFAULT_KEYBINDINGS)).toMatch(/^ +editExternal +⌃X ⌃E +Edit the prompt in \$VISUAL or \$EDITOR$/m);
  });

  it("loads the edited draft back into the composer without submitting, keeping attachment tiles", async () => {
    editor.edit.mockImplementation(async (text: string) => ({ ok: true, text: `${text}\n\nwith more detail` }));
    const { state, submit, notice, removeAttachment, instance, send, ready } = mount();
    try {
      await ready();
      await send("\x18");
      expect(state.text).toBe(DRAFT);
      await send("\x05");
      expect(editor.edit).toHaveBeenCalledWith(DRAFT);
      expect(state.text).toBe(`${DRAFT}\n\nwith more detail`);
      expect(submit).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      expect(removeAttachment).not.toHaveBeenCalled();
    } finally { instance.unmount(); }
  });

  it("hands the editor the main screen and takes the alternate screen back afterwards", async () => {
    let duringEdit = "";
    const { instance, written, send, ready } = mount();
    editor.edit.mockImplementation(async (text: string) => {
      duringEdit = written.join("");
      return { ok: true, text };
    });
    try {
      await ready();
      written.length = 0;
      await send("\x18");
      await send("\x05");
      expect(duringEdit).toContain("\x1b[?1049l");
      expect(written.join("").slice(duringEdit.length)).toContain("\x1b[?1049h");
    } finally { instance.unmount(); }
  });

  it("edits keys typed ahead of the last render, not a stale draft", async () => {
    editor.edit.mockImplementation(async (text: string) => ({ ok: true, text }));
    const { state, instance, stdin, send, ready } = mount();
    try {
      await ready();
      // Back to back: the chord arrives before React re-renders with the typed key.
      stdin.emit("data", "!");
      stdin.emit("data", "\x18");
      await send("\x05");
      expect(editor.edit).toHaveBeenCalledWith(`!${DRAFT}`);
      expect(state.text).toBe(`!${DRAFT}`);
    } finally { instance.unmount(); }
  });

  it("removes the attachment whose tile was deleted in the editor", async () => {
    editor.edit.mockResolvedValue({ ok: true, text: "explain please" });
    const { state, removeAttachment, instance, send, ready } = mount();
    try {
      await ready();
      await send("\x18");
      await send("\x05");
      expect(state.text).toBe("explain please");
      expect(removeAttachment).toHaveBeenCalledWith(1);
    } finally { instance.unmount(); }
  });

  it("types the next key normally after a bare Ctrl+X", async () => {
    const { state, instance, send, ready } = mount();
    try {
      await ready();
      await send("\x18");
      await send("!");
      expect(state.text).toBe(`!${DRAFT}`);
      expect(editor.edit).not.toHaveBeenCalled();
    } finally { instance.unmount(); }
  });

  // The keybindings docs list Ctrl+X as a cut only in approval-prompt feedback
  // (pinned in tool-confirm.test.ts); in the composer it only starts the chord.
  it("does not cut selected composer text on Ctrl+X", async () => {
    const { state, instance, send, ready } = mount();
    try {
      await ready();
      await send("\x1b[1;2C");
      await send("\x1b[1;2C");
      await send("\x18");
      expect(state.text).toBe(DRAFT);
      expect(writeClipboard).not.toHaveBeenCalled();
    } finally { instance.unmount(); }
  });

  it("keeps the draft and shows a notice when the editor fails", async () => {
    editor.edit.mockResolvedValue({ ok: false, message: "Editor exited with code 1; prompt left unchanged." });
    const { state, submit, notice, instance, send, ready } = mount();
    try {
      await ready();
      await send("\x18");
      await send("\x05");
      expect(state.text).toBe(DRAFT);
      expect(notice).toHaveBeenCalledWith("Editor exited with code 1; prompt left unchanged.");
      expect(submit).not.toHaveBeenCalled();
    } finally { instance.unmount(); }
  });

  it("keeps the draft and shows a notice when no editor is configured", async () => {
    editor.command.mockReturnValue(null);
    const { state, notice, instance, send, ready } = mount();
    try {
      await ready();
      await send("\x18");
      await send("\x05");
      expect(editor.edit).not.toHaveBeenCalled();
      expect(state.text).toBe(DRAFT);
      expect(notice).toHaveBeenCalledWith("No editor configured. Set $VISUAL or $EDITOR to edit the prompt externally.");
    } finally { instance.unmount(); }
  });

  it("follows a rebound key", async () => {
    editor.edit.mockResolvedValue({ ok: true, text: "rewritten" });
    const { state, instance, send, ready } = mount({ ...DEFAULT_KEYBINDINGS, editExternal: ["ctrl+o"] });
    try {
      await ready();
      await send("\x0f");
      expect(state.text).toBe("rewritten");
    } finally { instance.unmount(); }
  });
});
