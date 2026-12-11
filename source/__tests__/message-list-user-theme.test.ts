import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import MessageList, { type DisplayMessage } from "../components/message-list.js";
import { getTheme, loadTheme } from "../config/theme.js";

async function renderRaw(messages: DisplayMessage[]): Promise<string> {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 80;
  stdout.write = ((data: string) => { chunks.push(data); return true; }) as typeof stdout.write;
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = (() => stdin) as typeof stdin.setRawMode;
  stdin.resume = (() => stdin) as typeof stdin.resume;
  stdin.pause = (() => stdin) as typeof stdin.pause;
  stdin.read = (() => null) as typeof stdin.read;
  const instance = render(h(MessageList, { messages, columns: 100, toolDetailKey: "ctrl+o" }), {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 80));
    await instance.waitUntilRenderFlush();
    return chunks.join("");
  } finally {
    instance.unmount();
  }
}

const stripAnsi = (s: string) => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

const prompt: DisplayMessage = {
  id: "u1",
  role: "user",
  content: Array.from({ length: 16 }, (_, i) => `prompt row ${i + 1}`).join("\n"),
  invocationReason: { source: "schedule", detail: "test" },
};

describe("user prompt theme", () => {
  const chalkLevel = chalk.level;

  beforeEach(() => {
    chalk.level = 3;
    vi.stubEnv("NO_COLOR", undefined);
    vi.stubEnv("COLORFGBG", undefined);
  });

  afterEach(() => {
    chalk.level = chalkLevel;
    vi.unstubAllEnvs();
    loadTheme({});
  });

  it("paints the header, prompt, padding and expand toggle with the configured colors", async () => {
    vi.stubEnv("COLORFGBG", "0;15");
    loadTheme({ userBg: "#010203", userFg: "#e0e1e2" });
    const rows = (await renderRaw([prompt])).split("\n");
    const bg = "\x1b[48;2;1;2;3m";
    const fg = "\x1b[38;2;224;225;226m";
    for (const label of ["AUTOMATION", "prompt row 1 ", "4 more lines"]) {
      const row = rows.find((candidate) => stripAnsi(candidate).includes(label));
      expect(row).toContain(bg);
      expect(row).toContain(fg);
    }
    expect(rows.filter((row) => stripAnsi(row) === " ".repeat(100) && row.includes(bg))).toHaveLength(2);
  });

  it.each(["0;7", "0;15", "0;default;15"])("uses light defaults for COLORFGBG=%s", async (colorFgBg) => {
    vi.stubEnv("COLORFGBG", colorFgBg);
    loadTheme({});
    const row = (await renderRaw([prompt])).split("\n").find((candidate) => stripAnsi(candidate).includes("prompt row 1 "));
    expect(row).toContain("\x1b[48;2;237;237;237m");
    expect(row).toContain("\x1b[38;2;36;36;36m");
  });

  it.each([undefined, "15;0", "broken;15"])("retains the dark defaults for COLORFGBG=%s", (colorFgBg) => {
    vi.stubEnv("COLORFGBG", colorFgBg);
    loadTheme({});
    expect(getTheme()).toMatchObject({ userBg: "#2d2d2d", userFg: "white" });
  });

  it("omits prompt colors when NO_COLOR is present", async () => {
    vi.stubEnv("NO_COLOR", "");
    loadTheme({ userBg: "#010203", userFg: "#e0e1e2" });
    const raw = await renderRaw([prompt]);
    expect(stripAnsi(raw)).toContain("prompt row 1");
    expect(raw).not.toMatch(/\x1b\[(?:3[0-7]|4[0-7]|[349]8;[25];[^m]+)m/);
  });
});
