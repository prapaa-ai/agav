import { EventEmitter } from "node:events";
import { createElement } from "react";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import render from "../ink/render.js";
import StatusBar, { buildStatusBarText, formatContextSegment } from "../components/status-bar.js";
import { defaultStatusBarLayout, normalizeStatusBarLayout, type StatusBarLayout } from "../config/status-bar-layout.js";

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

const SHOWN = defaultStatusBarLayout().map(item => item.id === "context" ? { ...item, enabled: true } : item);
// The 11 segments a layout saved before the context segment could list.
const SAVED_BEFORE_CONTEXT = ["workspace", "model", "effort", "messages", "usage", "duration", "speed", "permission", "sandbox", "session", "hint"]
  .map(id => ({ id, enabled: id !== "speed" })) as StatusBarLayout;

describe("status bar context segment", () => {
  let level: typeof chalk.level;
  beforeEach(() => { level = chalk.level; chalk.level = 1; });
  afterEach(() => { chalk.level = level; });

  it("formats the fill and is empty while it is unknown", () => {
    expect(formatContextSegment(62)).toBe("ctx 62%");
    expect(formatContextSegment(0)).toBe("ctx 0%");
    expect(formatContextSegment(undefined)).toBe("");
  });

  it("stays out of the default footer", async () => {
    const without = await paint(baseProps);
    expect(await paint({ ...baseProps, contextPercent: 62 })).toBe(without);
    expect(statusLine(without)).toBe("test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · agav (beta)");
  });

  it("shows the fill after the token usage once enabled, without a colour up to 75%", async () => {
    for (const percent of [62, 75]) {
      const raw = await paint({ ...baseProps, contextPercent: percent, layout: SHOWN });
      expect(statusLine(raw)).toBe(`test/mock · effort: low · 0 msgs · 0 tokens · ctx ${percent}% · sandbox: seatbelt · agav (beta)`);
      expect(raw).not.toMatch(/\x1b\[3[13]m/);
    }
  });

  it("turns yellow above 75% and red above 90%", async () => {
    for (const [percent, colour] of [[76, 33], [90, 33], [91, 31], [104, 31]] as const) {
      const raw = await paint({ ...baseProps, contextPercent: percent, layout: SHOWN });
      // Only the segment is coloured; the separators and neighbours keep the footer's dim default.
      expect(raw).toContain(` · \x1b[${colour}mctx ${percent}%\x1b[39m · `);
    }
  });

  it("leaves no gap when the context window is unknown", async () => {
    expect(statusLine(await paint({ ...baseProps, layout: SHOWN })))
      .toBe("test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · agav (beta)");
  });

  it("can be reordered through the layout", async () => {
    const first = [{ id: "context", enabled: true }, ...defaultStatusBarLayout().filter(item => item.id !== "context")] as StatusBarLayout;
    expect(statusLine(await paint({ ...baseProps, contextPercent: 62, layout: first })))
      .toBe("ctx 62% · test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · agav (beta)");
    expect(buildStatusBarText({ model: "test/mock", context: "ctx 62%" }, first)).toBe("ctx 62% · test/mock");
  });

  it("leaves a layout saved before the segment existed as it was, and ends its line once shown", async () => {
    expect(statusLine(await paint({ ...baseProps, contextPercent: 62, layout: SAVED_BEFORE_CONTEXT })))
      .toBe("agav (beta) · test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt");
    const shown = normalizeStatusBarLayout(SAVED_BEFORE_CONTEXT).map(item => item.id === "context" ? { ...item, enabled: true } : item);
    expect(statusLine(await paint({ ...baseProps, contextPercent: 62, layout: shown })))
      .toBe("agav (beta) · test/mock · effort: low · 0 msgs · 0 tokens · sandbox: seatbelt · ctx 62%");
  });
});
