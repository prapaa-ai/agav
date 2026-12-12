import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import MessageList, { type DisplayMessage } from "../components/message-list.js";
import { getTheme, loadTheme, promptAccents } from "../config/theme.js";
import { noColorRequested, resolveUseColor } from "../utils/color.js";

async function renderRaw(messages: DisplayMessage[], onOpenRef?: () => void): Promise<string> {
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
  const instance = render(h(MessageList, { messages, columns: 100, toolDetailKey: "ctrl+o", onOpenRef }), {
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

  const rowWith = (raw: string, label: string) => raw.split("\n").find((candidate) => stripAnsi(candidate).includes(label)) ?? "";
  const GREEN = "\x1b[32m";
  const YELLOW = "\x1b[33m";

  it("keeps the green marker and the yellow AUTOMATION heading on the default dark band", async () => {
    loadTheme({});
    const raw = await renderRaw([prompt]);
    expect(rowWith(raw, "prompt row 1 ")).toContain(`${GREEN}`);
    expect(rowWith(raw, "prompt row 1 ")).toMatch(/\x1b\[32m[^\n]*❯/);
    expect(rowWith(raw, "AUTOMATION")).toMatch(/\x1b\[33m[^\n]*AUTOMATION/);
    // only the first row carries the marker color
    expect(rowWith(raw, "prompt row 2 ")).not.toContain(GREEN);
  });

  it.each([
    ["the terminal's light palette", "0;15", {}],
    ["a light userBg on a terminal that reports nothing", undefined, { userBg: "#f5f5f5", userFg: "#111111" }],
    ["a three-digit light userBg", undefined, { userBg: "#eee", userFg: "black" }],
    ["userBg: white", undefined, { userBg: "white", userFg: "black" }],
  ])("uses darker accents on a light band: %s", async (_label, colorFgBg, overrides) => {
    vi.stubEnv("COLORFGBG", colorFgBg);
    loadTheme(overrides);
    const raw = await renderRaw([prompt]);
    expect(rowWith(raw, "prompt row 1 ")).toMatch(/\x1b\[38;2;17;99;41m[^\n]*❯/);
    expect(rowWith(raw, "AUTOMATION")).toMatch(/\x1b\[38;2;125;78;0m[^\n]*AUTOMATION/);
    expect(raw).not.toContain(GREEN);
    expect(raw).not.toContain(YELLOW);
  });

  it.each([
    ["a custom dark hex", { userBg: "#010203", userFg: "#e0e1e2" }],
    ["a named dark color", { userBg: "blue", userFg: "white" }],
  ])("keeps green and yellow on a dark band: %s", async (_label, overrides) => {
    vi.stubEnv("COLORFGBG", "0;15"); // the terminal is light, but the band the user chose is not
    loadTheme(overrides);
    const raw = await renderRaw([prompt]);
    expect(rowWith(raw, "prompt row 1 ")).toMatch(/\x1b\[32m[^\n]*❯/);
    expect(rowWith(raw, "AUTOMATION")).toMatch(/\x1b\[33m[^\n]*AUTOMATION/);
  });

  it("names the accents for a theme", () => {
    expect(promptAccents({ ...getTheme(), userBg: "#2d2d2d" })).toEqual({ marker: "green", heading: "yellow" });
    expect(promptAccents({ ...getTheme(), userBg: "#ededed" })).toEqual({ marker: "#116329", heading: "#7d4e00" });
    expect(promptAccents({ ...getTheme(), userBg: undefined })).toEqual({ marker: "green", heading: "yellow" });
    expect(promptAccents({ ...getTheme(), userBg: "not-a-color" })).toEqual({ marker: "green", heading: "yellow" });
  });

  it("colors a link in a prompt with linkColor, not userFg", async () => {
    loadTheme({ userFg: "#e0e1e2", linkColor: "#0a0b0c" });
    const link: DisplayMessage = { id: "u2", role: "user", content: "see https://example.com/docs for more" };
    // Link detection is asynchronous: the frame that colors the link comes after the first one.
    const raw = await renderRaw([link], () => {});
    expect(raw).toMatch(/\x1b\[38;2;10;11;12m(?:\x1b\[[0-9;]*m)*https:\/\/example\.com\/docs/);
    expect(raw).toMatch(/\x1b\[38;2;224;225;226m(?:\x1b\[[0-9;]*m)*see /); // the words around it keep userFg
  });

  it("reads NO_COLOR through the one helper", () => {
    expect(noColorRequested({})).toBe(false);
    expect(noColorRequested({ NO_COLOR: "" })).toBe(true);
    expect(noColorRequested({ NO_COLOR: "0" })).toBe(true);
    expect(resolveUseColor({ NO_COLOR: "", FORCE_COLOR: "1" }, true)).toBe(false);
    expect(resolveUseColor({ FORCE_COLOR: "1" }, false)).toBe(true);
  });

  it("omits prompt colors when NO_COLOR is present", async () => {
    vi.stubEnv("NO_COLOR", "");
    loadTheme({ userBg: "#010203", userFg: "#e0e1e2" });
    const raw = await renderRaw([prompt]);
    expect(stripAnsi(raw)).toContain("prompt row 1");
    expect(raw).not.toMatch(/\x1b\[(?:3[0-7]|4[0-7]|[349]8;[25];[^m]+)m/);
  });
});
