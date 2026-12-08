import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS, formatKeybindings, type Keybindings } from "../config/keybindings.js";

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
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 80, rows: 24, write: () => true }) as unknown as NodeJS.WriteStream;
  const Host = () => {
    const [value, setValue] = useState(DRAFT); state.text = value;
    return h(InputPrompt, { value, onChange: setValue, onSubmit: submit, onNotice: notice, onRemoveAttachment: removeAttachment, keybindings });
  };
  const instance = render(h(Host), { stdin, stdout, patchConsole: false, exitOnCtrlC: false });
  const send = async (key: string) => { stdin.emit("data", key); await new Promise(r => setTimeout(r, 40)); };
  return { state, submit, notice, removeAttachment, instance, stdin, send, ready: () => new Promise(r => setTimeout(r, 60)) };
}

describe("editExternal", () => {
  afterEach(() => {
    editor.command.mockReset().mockReturnValue("vim");
    editor.edit.mockReset();
  });

  it("is bound to Ctrl+X Ctrl+E and listed in the keybindings overview", () => {
    expect(DEFAULT_KEYBINDINGS.editExternal).toEqual(["ctrl+x ctrl+e"]);
    expect(formatKeybindings(DEFAULT_KEYBINDINGS).split("\n")).toContain("editExternal: Ctrl+X Ctrl+E");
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
