import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import render from "../ink/render.js";
import RequestQueue from "../components/request-queue.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

async function mount(active = true, withEdit = true) {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 20, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const cancel = vi.fn(); const close = vi.fn(); const edit = vi.fn(); const move = vi.fn();
  let remove = (_ids: number[]) => {};
  function App() {
    const [requests, setRequests] = useState(Array.from({ length: 6 }, (_, i) => ({ id: 10 + i, text: `task${i}`, attachmentCount: 0 })));
    remove = ids => setRequests(prev => prev.filter(request => !ids.includes(request.id)));
    return h(RequestQueue, { requests, active, onClose: close, onEdit: withEdit ? edit : undefined, onMove: move, onActivate: vi.fn(), columns: 80,
      onCancel: (id: number) => { cancel(id); setRequests(prev => prev.filter(request => request.id !== id)); } });
  }
  const instance = render(h(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 60)); await instance.waitUntilRenderFlush(); };
  const key = async (value: string) => { stdin.emit("data", Buffer.from(value)); await settle(); };
  await settle();
  const removeExternally = async (...ids: number[]) => { remove(ids); await settle(); };
  return { instance, key, cancel, close, edit, move, removeExternally, output: () => chunks.join("").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "") };
}

describe("queue controls", () => {
  it("cancels middle, last and first entries by stable ID, paginates, and closes when empty", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[B"); await ui.key("\x7f");
      expect(ui.cancel).toHaveBeenLastCalledWith(11);
      for (let i = 0; i < 6; i++) await ui.key("\x1b[B");
      expect(ui.output()).toContain("task5");
      await ui.key("\x1b[3~"); expect(ui.cancel).toHaveBeenLastCalledWith(15);
      for (let i = 0; i < 6; i++) await ui.key("\x1b[A");
      await ui.key("\x7f"); expect(ui.cancel).toHaveBeenLastCalledWith(10);
      for (let i = 0; i < 3; i++) await ui.key("\x7f");
      expect(ui.close).toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });
  it("moves the highlighted request with [ ] or shift+arrows, stays on it, and never moves past the ends", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[B"); await ui.key("]");
      expect(ui.move).toHaveBeenLastCalledWith(11, 1);
      await ui.key("\x1b[1;2B"); await ui.key("\x1b[1;2A");
      expect(ui.move).toHaveBeenLastCalledWith(11, -1);
      expect(ui.cancel).not.toHaveBeenCalled();
      expect(ui.output()).toContain("[/] or ⇧↑/⇧↓ move");
      await ui.key("\x1b[A"); await ui.key("[");
      expect(ui.move).toHaveBeenCalledTimes(3);
    } finally { ui.instance.unmount(); }
  });
  it("clicks the intended cancellation target without activating keyboard mode", async () => {
    const ui = await mount(false);
    try {
      // '  2. task1 ' occupies 11 cells; the sibling × is at column 12.
      await ui.key("\x1b[<0;12;3M\x1b[<0;12;3m");
      expect(ui.cancel).toHaveBeenCalledExactlyOnceWith(11);
      await ui.key("\x7f"); expect(ui.cancel).toHaveBeenCalledTimes(1);
    } finally { ui.instance.unmount(); }
  });
  it("keeps the same request highlighted when an earlier row is cancelled by click", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[B");
      // '  1. task0 ' occupies 11 cells on row 2; its × is at column 12.
      await ui.key("\x1b[<0;12;2M\x1b[<0;12;2m");
      expect(ui.cancel).toHaveBeenLastCalledWith(10);
      await ui.key("\x7f"); expect(ui.cancel).toHaveBeenLastCalledWith(11);
    } finally { ui.instance.unmount(); }
  });
  it("follows the highlighted request by ID and falls back to its nearest neighbour when it is removed", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[B"); await ui.key("\x1b[B");
      await ui.removeExternally(10);
      await ui.key("\x7f"); expect(ui.cancel).toHaveBeenLastCalledWith(12);
      await ui.removeExternally(11, 13);
      await ui.key("\x7f"); expect(ui.cancel).toHaveBeenLastCalledWith(14);
      expect(ui.close).not.toHaveBeenCalled();
      await ui.removeExternally(15);
      expect(ui.close).toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });
  it("Enter edits the highlighted request by ID and leaves cancellation to Delete", async () => {
    const ui = await mount();
    try {
      expect(ui.output()).toContain("⏎ edit");
      await ui.key("\x1b[B"); await ui.key("\x1b[B");
      await ui.key("\r");
      expect(ui.edit).toHaveBeenCalledExactlyOnceWith(12);
      expect(ui.cancel).not.toHaveBeenCalled();
      expect(ui.close).not.toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });
  it("ignores Enter, and omits its hint, when editing is not offered or the queue is inactive", async () => {
    const plain = await mount(true, false);
    try {
      await plain.key("\r");
      expect(plain.edit).not.toHaveBeenCalled();
      expect(plain.output()).not.toContain("⏎ edit");
    } finally { plain.instance.unmount(); }
    const idle = await mount(false);
    try {
      await idle.key("\r");
      expect(idle.edit).not.toHaveBeenCalled();
    } finally { idle.instance.unmount(); }
  });
  it("Escape and Ctrl+Q return to the editor without cancelling requests", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b"); await ui.key("\x11");
      expect(ui.close).toHaveBeenCalledTimes(2);
      expect(ui.cancel).not.toHaveBeenCalled();
    } finally { ui.instance.unmount(); }
  });
  it("applies navigation before Delete or Backspace when both arrive in one terminal read", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[B\x1b[3~");
      expect(ui.cancel).toHaveBeenCalledExactlyOnceWith(11);
      await ui.key("\x1b[B\x1b[A\x7f");
      expect(ui.cancel).toHaveBeenLastCalledWith(12);
      await ui.key("\x1b[A\x7f");
      expect(ui.cancel).toHaveBeenLastCalledWith(10);
      expect(ui.cancel).toHaveBeenCalledTimes(3);
      await ui.key("\x1b[B");
      await ui.removeExternally(13);
      await ui.key("\x7f");
      expect(ui.cancel).toHaveBeenLastCalledWith(14);
    } finally { ui.instance.unmount(); }
  });
});
