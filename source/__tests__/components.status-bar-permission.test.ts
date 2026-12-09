import { EventEmitter } from "node:events";
import { createElement } from "react";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import render from "../ink/render.js";
import StatusBar from "../components/status-bar.js";
import { defaultStatusBarLayout, type StatusBarLayout } from "../config/status-bar-layout.js";

const baseProps = {
  model: "mock", provider: "test", effort: "low", messageCount: 0,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  sandboxBackend: "sandbox: seatbelt", workspace: "agav (beta)", hint: "A normal hint",
};
type Props = Parameters<typeof StatusBar>[0];

async function paint(props: Props) {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 24, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const instance = render(createElement(StatusBar, props), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  try {
    await new Promise(resolve => setTimeout(resolve, 60));
    await instance.waitUntilRenderFlush();
    return chunks.join("");
  } finally { instance.unmount(); }
}
const plain = (raw: string) => raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b[=>]/g, "");
const statusLine = (raw: string) => plain(raw).split("\n").find(line => line.includes("test/mock"))?.trimEnd();

// The 10 segments a layout saved before the permission segment could list.
const SAVED_BEFORE_PERMISSION = ["workspace", "model", "effort", "messages", "usage", "duration", "speed", "sandbox", "session", "hint"]
  .map(id => ({ id, enabled: id !== "speed" })) as StatusBarLayout;

describe("status bar permission segment", () => {
  let level: typeof chalk.level;
  beforeEach(() => { level = chalk.level; chalk.level = 1; });
  afterEach(() => { chalk.level = level; });

  it("adds nothing to the footer in the default ask mode", async () => {
    const without = await paint(baseProps);
    expect(await paint({ ...baseProps, permissionMode: "ask" })).toBe(without);
    expect(statusLine(without)).toBe("test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · agav (beta)");
  });

  it("shows auto-accept in yellow ahead of the sandbox", async () => {
    const raw = await paint({ ...baseProps, permissionMode: "auto-accept" });
    expect(statusLine(raw)).toBe("test/mock · effort: low · 0 msgs · 0 tokens · auto-accept · sandbox: seatbelt · agav (beta)");
    // Only the mode is coloured; the separators and neighbours keep the footer's dim default.
    expect(raw).toContain(" · \x1b[33mauto-accept\x1b[39m · ");
  });

  it("shows deny-writes without the warning colour", async () => {
    const raw = await paint({ ...baseProps, permissionMode: "deny-writes" });
    expect(statusLine(raw)).toBe("test/mock · effort: low · 0 msgs · 0 tokens · deny-writes · sandbox: seatbelt · agav (beta)");
    expect(raw).not.toContain("\x1b[33m");
  });

  it("can be hidden and reordered through the layout", async () => {
    const hidden = defaultStatusBarLayout().map(item => item.id === "permission" ? { ...item, enabled: false } : item);
    expect(statusLine(await paint({ ...baseProps, permissionMode: "auto-accept", layout: hidden })))
      .toBe("test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · agav (beta)");

    const first = [{ id: "permission", enabled: true }, ...defaultStatusBarLayout().filter(item => item.id !== "permission")] as StatusBarLayout;
    expect(statusLine(await paint({ ...baseProps, permissionMode: "auto-accept", layout: first })))
      .toBe("auto-accept · test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · agav (beta)");
  });

  it("ends the line of a layout saved before the segment existed, and leaves it alone in ask mode", async () => {
    expect(statusLine(await paint({ ...baseProps, layout: SAVED_BEFORE_PERMISSION })))
      .toBe("agav (beta) · test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt");
    expect(statusLine(await paint({ ...baseProps, permissionMode: "deny-writes", layout: SAVED_BEFORE_PERMISSION })))
      .toBe("agav (beta) · test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · deny-writes");
  });
});
