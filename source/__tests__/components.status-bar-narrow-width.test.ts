import { EventEmitter } from "node:events";
import { createElement } from "react";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import render from "../ink/render.js";
import StatusBar from "../components/status-bar.js";

type Props = Parameters<typeof StatusBar>[0];

const baseProps: Props = {
  model: "claude-sonnet-4-5-20250929",
  provider: "anthropic",
  effort: "high",
  messageCount: 12,
  inputTokens: 15200,
  outputTokens: 1300,
  cacheReadTokens: 120400,
  cacheWriteTokens: 0,
  lastTurnDurationMs: 12300,
  sandboxBackend: "sandbox: seatbelt",
  branchName: "abc12345",
  workspace: "agav (feat/narrow-footer)",
  hint: "Press Ctrl+R to search history or use /customize to configure your status bar segments",
};

function isolateLastFrame(raw: string): string[] {
  const clearIdx = raw.lastIndexOf("\x1b[2K");
  const tail = clearIdx >= 0 ? raw.slice(raw.lastIndexOf("\n", clearIdx) + 1) : raw;
  const plain = tail.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b[=>]/g, "");
  const lines = plain.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

async function renderLines(props: Props, stdoutColumns = props.columns ?? 120): Promise<string[]> {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, {
    isTTY: true,
    columns: stdoutColumns,
    rows: 24,
    write: (text: string) => { chunks.push(text); return true; },
  });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, {
    isTTY: true,
    setRawMode: () => stdin,
    resume: () => stdin,
    pause: () => stdin,
    read: () => null,
  });
  const instance = render(createElement(StatusBar, props), {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    await instance.waitUntilRenderFlush();
    return isolateLastFrame(chunks.join(""));
  } finally {
    instance.unmount();
  }
}

describe("StatusBar narrow terminal layout", () => {
  it("keeps the footer and tip line on one line each at 80 columns", async () => {
    const lines = await renderLines({ ...baseProps, columns: 80 });
    // marginTop=1 gives 1 blank line + 1 status line + 1 hint line = 3 lines.
    const nonEmpty = lines.map((l) => l.trimEnd()).filter(Boolean);
    expect(nonEmpty).toHaveLength(2);
    expect(stringWidth(nonEmpty[0]!)).toBeLessThanOrEqual(80);
    expect(stringWidth(nonEmpty[1]!)).toBeLessThanOrEqual(80);
    expect(nonEmpty[0]).toContain("anthropic/claude-sonnet-4-5-20250929");
    expect(nonEmpty[0]).not.toContain("session: abc12345");
    expect(nonEmpty[1]).toMatch(/^💡 .*…$/);
  });

  it("never drops non-default permission mode or model in narrow panes", async () => {
    const lines = await renderLines({
      ...baseProps,
      permissionMode: "auto-accept",
      columns: 40,
    });
    const nonEmpty = lines.map((l) => l.trimEnd()).filter(Boolean);
    expect(nonEmpty).toHaveLength(2);
    expect(nonEmpty[0]).toContain("auto-accept");
    expect(nonEmpty[0]).toContain("anthropic/");
    expect(nonEmpty[0]).toContain("…");
    expect(stringWidth(nonEmpty[0]!)).toBeLessThanOrEqual(40);
    expect(stringWidth(nonEmpty[1]!)).toBeLessThanOrEqual(40);
  });

  it("truncates model with … when even model alone exceeds columns", async () => {
    const lines = await renderLines({
      ...baseProps,
      columns: 20,
    });
    const nonEmpty = lines.map((l) => l.trimEnd()).filter(Boolean);
    expect(nonEmpty).toHaveLength(2);
    expect(nonEmpty[0]).toBe("anthropic/claude-so…");
    expect(stringWidth(nonEmpty[0]!)).toBe(20);
    expect(stringWidth(nonEmpty[1]!)).toBeLessThanOrEqual(20);
    expect(nonEmpty[1]).toMatch(/^💡 .*…$/);
  });

  it("leaves wide terminals unchanged", async () => {
    const wide = await renderLines({ ...baseProps, columns: 200 });
    const unlimited = await renderLines(baseProps, 200);
    expect(wide).toEqual(unlimited);
  });
});
