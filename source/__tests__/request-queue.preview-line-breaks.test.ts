import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import RequestQueue from "../components/request-queue.js";

async function mount(text: string) {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 20, write: (value: string) => { chunks.push(value); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const requests = [{ id: 1, text, attachmentCount: 0 }];
  const instance = render(h(RequestQueue, { requests, active: true, onClose: vi.fn(), onActivate: vi.fn(), onCancel: vi.fn(), columns: 80 }), {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  const read = () => chunks.join("").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  const deadline = Date.now() + 2000;
  while (!read().includes("first") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await instance.waitUntilRenderFlush();
  return { instance, output: read() };
}

describe("expanded request preview", () => {
  it("keeps the queued text's line breaks and indentation within its two-row budget", async () => {
    const ui = await mount("checklist:\n  - [ ] first\n  - [ ] second");
    try {
      const rows = ui.output.split("\n").map(row => row.trimEnd());
      expect(rows).toContain("checklist:");
      expect(rows).toContain("  - [ ] first");
      // The third line is cut by the two-row budget; the compact row is one line, so check whole rows.
      expect(rows).not.toContain("  - [ ] second");
    } finally { ui.instance.unmount(); }
  });

  it("skips leading blank lines so they do not use up the two-row budget", async () => {
    const ui = await mount("\n\n  first\nsecond\nthird");
    try {
      const rows = ui.output.split("\n").map(row => row.trimEnd());
      expect(rows).toContain("  first");
      expect(rows).toContain("second");
      expect(rows).not.toContain("third");
    } finally { ui.instance.unmount(); }
  });
});
