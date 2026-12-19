import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import stringWidth from "string-width";
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import render from "../ink/render.js";
import { EffortPicker } from "../components/effort-picker.js";
import { effortCommand } from "../commands/effort.js";
import { EFFORT_LEVELS, type EffortLevel } from "../config/config.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

async function mount(current: EffortLevel = "high", columns = 100) {
  const chunks: string[] = [];
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns, rows: 40, write: (text: string) => { chunks.push(text); return true; } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const onDone = vi.fn();
  const instance = render(h(EffortPicker, { current, onDone }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 80)); await instance.waitUntilRenderFlush(); };
  await settle();
  const frame = () => chunks.map(text => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")).filter(text => /[a-z]/i.test(text)).at(-1) ?? "";
  const key = async (key: string) => { stdin.emit("data", Buffer.from(key)); await settle(); };
  const mouse = (label: string, button: number, suffix: "M" | "m" = "M") => {
    const lines = frame().split("\n");
    const row = lines.findIndex(line => line.includes(label));
    expect(row, `rendered position of ${label}`).toBeGreaterThanOrEqual(0);
    const line = lines[row]!;
    const column = stringWidth(line.slice(0, line.indexOf(label))) + 1;
    return `\x1b[<${button};${column};${row + 1}${suffix}`;
  };
  return {
    onDone, frame, key, mouse,
    click: async (label: string) => key(mouse(label, 0) + mouse(label, 0, "m")),
    stop: () => instance.unmount(),
  };
}

const highlighted = (frame: string) => frame.split("\n").filter(line => line.includes("❯"));

describe("EffortPicker", () => {
  it("lists the five levels in order, each on one row with the description from the command's usage text", async () => {
    const ui = await mount();
    try {
      const lines = ui.frame().split("\n");
      const rows = EFFORT_LEVELS.map(level => lines.findIndex(line => new RegExp(`^│ [❯ ] ${level} `).test(line)));
      expect(rows[0]).toBeGreaterThanOrEqual(0);
      expect(rows).toEqual(rows.map((_, index) => rows[0]! + index));
      for (const [index, level] of EFFORT_LEVELS.entries()) {
        const description = lines[rows[index]!]!.replace(/^│ [❯ ] \S+ +| · current|\s*│$/g, "");
        expect(description.length).toBeGreaterThan(0);
        expect(effortCommand.usage!.split("\n"), level).toContain(`  ${`/effort ${level}`.padEnd(15)}  ${description}`);
      }
      expect(ui.frame()).toContain("⏎ Apply");
      expect(ui.frame()).toContain("Esc Cancel");
      expect(lines.filter(line => /^[╭│╰]/.test(line))).toHaveLength(11);
    } finally { ui.stop(); }
  });

  it.each(EFFORT_LEVELS)("marks and highlights the current level %s, and Enter applies it", async level => {
    const ui = await mount(level);
    try {
      expect(highlighted(ui.frame())).toEqual([expect.stringMatching(new RegExp(`^│ ❯ ${level} .* · current *│$`))]);
      expect(ui.frame().match(/· current/g)).toHaveLength(1);
      await ui.key("\r");
      expect(ui.onDone).toHaveBeenCalledExactlyOnceWith(level);
    } finally { ui.stop(); }
  });

  it("wraps arrow navigation without applying, then applies the highlighted level once", async () => {
    const ui = await mount("minimal");
    try {
      await ui.key("\x1b[A");
      expect(highlighted(ui.frame())).toEqual([expect.stringContaining("❯ max ")]);
      expect(ui.frame()).toMatch(/│ {3}minimal .* · current/);
      await ui.key("\x1b[B");
      await ui.key("\x1b[B");
      expect(highlighted(ui.frame())).toEqual([expect.stringContaining("❯ low ")]);
      expect(ui.onDone).not.toHaveBeenCalled();
      await ui.key("\r\r");
      expect(ui.onDone).toHaveBeenCalledExactlyOnceWith("low");
    } finally { ui.stop(); }
  });

  it("applies the level carried in the same terminal read as the arrow key", async () => {
    const ui = await mount("high");
    try {
      await ui.key("\x1b[B\r");
      expect(ui.onDone).toHaveBeenCalledExactlyOnceWith("max");
    } finally { ui.stop(); }
  });

  it("applies a level when its row or its description is clicked", async () => {
    for (const label of ["medium", "Fast, concise responses"]) {
      const ui = await mount("high");
      try {
        await ui.click(label);
        expect(ui.onDone).toHaveBeenCalledExactlyOnceWith(label === "medium" ? "medium" : "low");
      } finally { ui.stop(); }
    }
  });

  it("highlights on pointer motion and by wheel, and applies with the Enter Apply action", async () => {
    const ui = await mount("high");
    try {
      await ui.key(ui.mouse("minimal", 35));
      expect(highlighted(ui.frame())).toEqual([expect.stringContaining("❯ minimal ")]);
      await ui.key(ui.mouse("minimal", 65)); // wheel down over the list
      expect(highlighted(ui.frame())).toEqual([expect.stringContaining("❯ low ")]);
      expect(ui.frame()).toMatch(/│ {3}high .* · current/);
      expect(ui.onDone).not.toHaveBeenCalled();
      await ui.click("⏎ Apply");
      expect(ui.onDone).toHaveBeenCalledExactlyOnceWith("low");
    } finally { ui.stop(); }
  });

  it.each(["\x1b", "\x03"])("cancels with %j without selecting a level", async key => {
    const ui = await mount();
    try {
      await ui.key("\x1b[B");
      await ui.key(key);
      expect(ui.onDone).toHaveBeenCalledExactlyOnceWith(undefined);
    } finally { ui.stop(); }
  });

  it("cancels from the Esc Cancel action and ignores input afterwards", async () => {
    const ui = await mount();
    try {
      await ui.click("Esc Cancel");
      await ui.key("\r");
      expect(ui.onDone).toHaveBeenCalledExactlyOnceWith(undefined);
    } finally { ui.stop(); }
  });

  it("renders usable labels in a narrow terminal", async () => {
    const ui = await mount("medium", 40);
    try {
      for (const level of EFFORT_LEVELS) expect(ui.frame()).toMatch(new RegExp(`^│ [❯ ] ${level} `, "m"));
      expect(ui.frame()).toMatch(/❯ medium +Balanced · current/);
      expect(ui.frame()).toContain("⏎ Apply");
      expect(ui.frame()).toContain("Esc Cancel");
    } finally { ui.stop(); }
  });
});
