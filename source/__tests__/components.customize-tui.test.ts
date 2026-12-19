import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import Ink from "../ink/ink.js";
import { CustomizeTUI } from "../components/customize-tui.js";
import type { StatusBarSegments } from "../components/status-bar.js";
import {
  defaultStatusBarLayout,
  type StatusBarLayout,
} from "../config/status-bar-layout.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

interface Harness {
  frame: () => string;
  key: (text: string) => Promise<void>;
  mouse: (label: string, button?: number, releaseOffset?: number) => Promise<void>;
  resize: (rows: number, columns?: number) => Promise<void>;
  unmount: () => void;
  changes: StatusBarLayout[];
  exited: StatusBarLayout[];
}

async function mount(initialLayout?: StatusBarLayout, size = { columns: 100, rows: 40 }, preview: StatusBarSegments = {}): Promise<Harness> {
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, {
    isTTY: true, ...size,
    write: () => true,
  });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, {
    isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null,
  });
  const changes: StatusBarLayout[] = [];
  const exited: StatusBarLayout[] = [];
  const instance = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  instance.render(
    h(CustomizeTUI, {
      initialLayout,
      preview: {
        model: "anthropic/claude",
        effort: "effort: high",
        messages: "0 msgs",
        usage: "0 tokens",
        sandbox: "sandbox: seatbelt",
        session: "session: abc12345",
        hint: "Press ? for help",
        ...preview,
      },
      onChange: (layout) => changes.push(layout),
      onExit: (layout) => exited.push(layout),
    }),
  );
  const settle = async () => {
    // Wait past ink's 50 ms bare-Escape disambiguation timer so a lone ESC is
    // delivered as the Escape key rather than held as a possible sequence prefix.
    await new Promise((resolve) => setTimeout(resolve, 80));
    await instance.waitUntilRenderFlush();
  };
  const frame = () => stripAnsi((instance as unknown as { lastOutput: string }).lastOutput);
  const key = async (text: string) => { stdin.emit("data", Buffer.from(text)); await settle(); };
  await settle();
  const mouse = async (label: string, button = 0, releaseOffset = 0) => {
    const lines = frame().split("\n");
    const row = lines.findIndex((line) => line.includes(label));
    expect(row).toBeGreaterThanOrEqual(0);
    const col = lines[row]!.indexOf(label) + 1;
    await key(`\x1b[<${button};${col};${row + 1}M${button < 64 ? `\x1b[<${button};${col + releaseOffset};${row + 1}m` : ""}`);
  };
  const resize = async (rows: number, columns = stdout.columns) => {
    Object.assign(stdout, { rows, columns });
    stdout.emit("resize");
    await settle();
  };
  return { frame, key, mouse, resize, changes, exited, unmount: () => instance.unmount() };
}

// Key escape sequences.
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

describe("CustomizeTUI", () => {
  it("opens on the hub listing Status bar and enters the editor", async () => {
    const h = await mount();
    expect(h.frame()).toContain("Customize Agav");
    expect(h.frame()).toContain("Status bar");
    await h.key(ENTER); // open status bar editor
    expect(h.frame()).toContain("Customize");
    expect(h.frame()).toContain("Preview");
    expect(h.frame()).toContain("Model");
  });

  it("opens from the hub, selects labels, wheels the list, and toggles only on an explicit checkbox click", async () => {
    const ui = await mount();
    try {
      await ui.mouse("Status bar");
      expect(ui.frame()).toContain("Preview");
      await ui.mouse("Reasoning effort");
      expect(ui.frame()).toContain("❯ [x] Reasoning effort");
      expect(ui.changes).toHaveLength(0);
      await ui.mouse("Reasoning effort", 65); // wheel down to Message count
      expect(ui.frame()).toContain("❯ [x] Message count");
      await ui.mouse("[x] Reasoning effort", 0, 1); // release on another cell; no intervening drag report
      expect(ui.changes).toHaveLength(0);
      await ui.mouse("[x] Reasoning effort");
      expect(ui.frame()).toContain("❯ [ ] Reasoning effort");
      expect(ui.changes).toHaveLength(1);
      expect(ui.exited).toHaveLength(0);
      await ui.key(ENTER);
      expect(ui.exited).toEqual(ui.changes);
    } finally { ui.unmount(); }
  });

  it("toggles a segment with Space, emitting the change and updating the preview", async () => {
    const h = await mount();
    await h.key(ENTER); // enter editor; cursor on first item (model)
    await h.key(" ");   // hide model
    const last = h.changes.at(-1)!;
    expect(last.find((i) => i.id === "model")!.enabled).toBe(false);
    // The preview line (the first content line after "Preview") drops the model
    // segment. The item *description* legitimately mentions "anthropic/claude",
    // so assert on the rendered preview line specifically.
    const frame = h.frame();
    const previewLine = frame.split("\n").find((l) => l.includes("effort: high"))!;
    expect(previewLine).not.toContain("anthropic/claude");
    expect(previewLine).toContain("effort: high");
  });

  it("reorders a segment with ']' (move down)", async () => {
    const h = await mount();
    await h.key(ENTER);
    await h.key("]"); // move 'model' down one slot
    const last = h.changes.at(-1)!;
    expect(last[0]!.id).toBe("effort");
    expect(last[1]!.id).toBe("model");
  });

  it("restores defaults with 'r'", async () => {
    // Start from a customized layout (model hidden, usage first).
    const custom: StatusBarLayout = [
      { id: "usage", enabled: false },
      { id: "model", enabled: false },
    ];
    const h = await mount(custom);
    await h.key(ENTER);
    await h.key("r");
    expect(h.changes.at(-1)).toEqual(defaultStatusBarLayout());
  });

  it("Enter saves and exits with the final layout", async () => {
    const h = await mount();
    await h.key(ENTER); // editor
    await h.key(" ");   // hide model
    await h.key(ENTER); // save & exit
    expect(h.exited).toHaveLength(1);
    expect(h.exited[0]!.find((i) => i.id === "model")!.enabled).toBe(false);
  });

  it("Esc from the editor returns to the hub without exiting", async () => {
    const h = await mount();
    await h.key(ENTER); // editor
    await h.key(ESC);   // back to hub
    expect(h.frame()).toContain("Customize Agav");
    expect(h.exited).toHaveLength(0);
  });

  it("Esc from the hub exits", async () => {
    const h = await mount();
    await h.key(ESC);
    expect(h.exited).toHaveLength(1);
  });

  it("navigates with arrow keys before toggling", async () => {
    const h = await mount();
    await h.key(ENTER); // editor
    await h.key(DOWN);  // move to 'effort'
    await h.key(" ");   // hide effort
    const last = h.changes.at(-1)!;
    expect(last.find((i) => i.id === "effort")!.enabled).toBe(false);
    expect(last.find((i) => i.id === "model")!.enabled).toBe(true);
  });

  it("shows the Tips (hint) row and previews the 💡 line", async () => {
    const h = await mount();
    await h.key(ENTER); // editor
    const frame = h.frame();
    expect(frame).toContain("Tips");
    // The hint line is shown in the preview while enabled.
    expect(frame).toContain("💡");
    expect(frame).toContain("Press ? for help");
  });

  it("toggling Tips off hides the hint line from the preview", async () => {
    const h = await mount();
    await h.key(ENTER); // editor; cursor on 'model' (index 0)
    // Walk down to the last row (Tips) and toggle it off.
    for (let i = 0; i < defaultStatusBarLayout().length - 1; i++) await h.key(DOWN);
    await h.key(" ");
    const last = h.changes.at(-1)!;
    expect(last.find((i) => i.id === "hint")!.enabled).toBe(false);
    // Preview no longer shows the hint line.
    expect(h.frame()).not.toContain("Press ? for help");
  });

  it("keeps Tips as a fixed row that reordering does not move", async () => {
    const h = await mount();
    await h.key(ENTER); // editor; cursor on 'model' (index 0)
    for (let i = 0; i < defaultStatusBarLayout().length - 1; i++) await h.key(DOWN);
    await h.key("[");   // move Tips up: should be a no-op
    expect(h.changes).toHaveLength(0);
    await h.key("\x1b[A"); // onto 'Workspace', the last inline segment
    await h.key("]");   // nothing inline below it, so no-op
    expect(h.changes).toHaveLength(0);
    await h.key("[");   // swaps with 'Session' only, leaving Tips last
    const ids = h.changes.at(-1)!.map((item) => item.id);
    expect(ids.at(-1)).toBe("hint");
    expect(ids.indexOf("workspace")).toBe(9);
    expect(ids.indexOf("session")).toBe(10);
  });

  it("lists the permission mode segment, moves it and hides it", async () => {
    const ui = await mount(undefined, undefined, { permission: "auto-accept" });
    try {
      await ui.key(ENTER);
      const previewLine = () => ui.frame().split("\n").find((line) => line.includes("effort: high"))!;
      expect(previewLine()).toContain("0 tokens · auto-accept · sandbox: seatbelt · session");
      for (let i = 0; i < 7; i++) await ui.key(DOWN);
      expect(ui.frame()).toContain("❯ [x] Permission mode");
      await ui.key("]");
      expect(previewLine()).toContain("0 tokens · sandbox: seatbelt · auto-accept · session");
      await ui.key(" ");
      expect(ui.frame()).toContain("❯ [ ] Permission mode");
      expect(previewLine()).not.toContain("auto-accept");
      expect(ui.changes.at(-1)!.map((item) => item.id).slice(7, 9)).toEqual(["sandbox", "permission"]);
      expect(ui.changes.at(-1)!.find((item) => item.id === "permission")!.enabled).toBe(false);
    } finally { ui.unmount(); }
  });

  it("lists the context window segment hidden, then shows, moves and hides it", async () => {
    const ui = await mount(undefined, undefined, { context: "ctx 62%" });
    try {
      await ui.key(ENTER);
      const previewLine = () => ui.frame().split("\n").find((line) => line.includes("effort: high"))!;
      expect(previewLine()).not.toContain("ctx");
      for (let i = 0; i < 4; i++) await ui.key(DOWN);
      expect(ui.frame()).toContain("❯ [ ] Context window");
      await ui.key(" ");
      expect(ui.frame()).toContain("❯ [x] Context window");
      expect(previewLine()).toContain("0 msgs · 0 tokens · ctx 62% · sandbox: seatbelt");
      await ui.key("[");
      expect(previewLine()).toContain("0 msgs · ctx 62% · 0 tokens · sandbox: seatbelt");
      expect(ui.changes.at(-1)!.slice(3, 5)).toEqual([{ id: "context", enabled: true }, { id: "usage", enabled: true }]);
      await ui.key(" ");
      expect(previewLine()).not.toContain("ctx");
      expect(ui.changes.at(-1)!.find((item) => item.id === "context")!.enabled).toBe(false);
    } finally { ui.unmount(); }
  });

  it("offers the context window segment below a layout saved before it existed", async () => {
    const saved = defaultStatusBarLayout().filter((item) => item.id !== "context");
    // Wide enough that the preview line never wraps.
    const ui = await mount(saved, { columns: 140, rows: 40 }, { context: "ctx 62%" });
    try {
      await ui.key(ENTER);
      const previewLine = () => ui.frame().split("\n").find((line) => line.includes("effort: high"))!;
      expect(previewLine()).toMatch(/0 tokens · sandbox: seatbelt · session: abc12345 *│$/);
      for (let i = 0; i < saved.length; i++) await ui.key(DOWN);
      expect(ui.frame()).toContain("❯ [ ] Context window");
      await ui.key(" ");
      expect(previewLine()).toMatch(/session: abc12345 · ctx 62% *│$/);
      // Moving up skips the fixed Tips row and the workspace, which has no text here.
      await ui.key("[");
      await ui.key("[");
      expect(previewLine()).toMatch(/sandbox: seatbelt · ctx 62% · session: abc12345 *│$/);
      const ids = ui.changes.at(-1)!.map((item) => item.id);
      expect(ids.slice(-4)).toEqual(["context", "session", "hint", "workspace"]);
      await ui.key(ENTER);
      expect(ui.exited.at(-1)).toEqual(ui.changes.at(-1));
    } finally { ui.unmount(); }
  });

  describe("in a short terminal", () => {
    const LABELS = ["Model", "Reasoning effort", "Message count", "Token usage", "Context window", "Turn duration", "Output speed", "Permission mode", "Sandbox", "Session", "Workspace", "Tips"];
    const SAVE_AND_BACK = "⏎ Save & close · Esc Back";
    const shownLabels = (frame: string) => LABELS.filter((label) => frame.includes(`] ${label}  —`));
    const frameRows = (frame: string) => frame.replace(/\n+$/, "").split("\n");

    it("keeps the whole list and no scroll markers when the editor fits", async () => {
      const ui = await mount();
      try {
        await ui.key(ENTER);
        const rows = frameRows(ui.frame());
        expect(shownLabels(ui.frame())).toEqual(LABELS);
        expect(ui.frame()).not.toMatch(/[↑↓] \d+ more/);
        // border, title, gap, 3 preview rows, gap, 12 items, gap, 2 control rows, border
        expect(rows).toHaveLength(23);
        expect(rows[6]).toMatch(/^│ +│$/);
        expect(rows[7]).toContain("❯ [x] Model");
        expect(rows[18]).toContain("[x] Tips");
        expect(rows[19]).toMatch(/^│ +│$/);
        expect(rows[22]).toMatch(/^╰─+╯$/);
      } finally { ui.unmount(); }
    });

    it("bounds the list to the terminal and keeps the controls in view", async () => {
      const ui = await mount(undefined, { columns: 100, rows: 16 });
      try {
        await ui.key(ENTER);
        const rows = frameRows(ui.frame());
        expect(rows.length).toBeLessThanOrEqual(15);
        expect(rows.at(-1)).toMatch(/^╰─+╯$/);
        expect(ui.frame()).toContain(SAVE_AND_BACK);
        expect(ui.frame()).toContain("Press ? for help");
        expect(shownLabels(ui.frame())).toEqual(LABELS.slice(0, 4));
        expect(ui.frame()).toContain("↓ 8 more");
        expect(ui.frame()).not.toMatch(/↑ \d+ more/);
      } finally { ui.unmount(); }
    });

    it("scrolls the list with the selection and wraps back to the top", async () => {
      const ui = await mount(undefined, { columns: 100, rows: 16 });
      try {
        await ui.key(ENTER);
        for (let i = 0; i < 6; i++) await ui.key(DOWN);
        expect(ui.frame()).toContain("❯ [ ] Output speed");
        expect(shownLabels(ui.frame())).toEqual(LABELS.slice(3, 7));
        expect(ui.frame()).toContain("↑ 3 more");
        expect(ui.frame()).toContain("↓ 5 more");

        for (let i = 0; i < 5; i++) await ui.key(DOWN);
        expect(ui.frame()).toContain("❯ [x] Tips");
        expect(shownLabels(ui.frame())).toEqual(LABELS.slice(8));
        expect(ui.frame()).toContain("↑ 8 more");
        expect(ui.frame()).not.toMatch(/↓ \d+ more/);
        expect(ui.frame()).toContain(SAVE_AND_BACK);

        await ui.key(" "); // the row acted on is the one in view
        expect(ui.frame()).toContain("❯ [ ] Tips");
        expect(ui.changes.at(-1)!.find((item) => item.id === "hint")!.enabled).toBe(false);

        await ui.key(DOWN);
        expect(ui.frame()).toContain("❯ [x] Model");
        expect(ui.frame()).not.toMatch(/↑ \d+ more/);

        await ui.key(ENTER);
        expect(ui.exited).toHaveLength(1);
      } finally { ui.unmount(); }
    });

    it("keeps pointer selection on the rows that are in view", async () => {
      const ui = await mount(undefined, { columns: 100, rows: 16 });
      try {
        await ui.key(ENTER);
        for (let i = 0; i < 11; i++) await ui.key(DOWN);
        await ui.mouse("Session");
        expect(ui.frame()).toContain("❯ [x] Session");
        await ui.mouse("Session", 64); // wheel up to Sandbox
        expect(ui.frame()).toContain("❯ [x] Sandbox");
        await ui.mouse("[x] Sandbox");
        expect(ui.frame()).toContain("❯ [ ] Sandbox");
        expect(ui.changes.at(-1)!.find((item) => item.id === "sandbox")!.enabled).toBe(false);
      } finally { ui.unmount(); }
    });

    it("lets the preview give way before the selected row or the controls", async () => {
      const ui = await mount(undefined, { columns: 100, rows: 11 });
      try {
        await ui.key(ENTER);
        for (let i = 0; i < 3; i++) await ui.key(DOWN);
        const rows = frameRows(ui.frame());
        expect(rows.length).toBeLessThanOrEqual(10);
        expect(rows.at(-1)).toMatch(/^╰─+╯$/);
        expect(shownLabels(ui.frame())).toEqual(["Token usage"]);
        expect(ui.frame()).toContain("❯ [x] Token usage");
        expect(ui.frame()).toContain("[/] or ⇧↑/⇧↓ Move");
        expect(ui.frame()).toContain(SAVE_AND_BACK);
        expect(ui.frame()).not.toContain("Press ? for help");
      } finally { ui.unmount(); }
    });

    it("fits wrapped rows in a narrow terminal", async () => {
      const ui = await mount(undefined, { columns: 60, rows: 18 });
      try {
        await ui.key(ENTER);
        for (let i = 0; i < 6; i++) await ui.key(DOWN);
        const rows = frameRows(ui.frame());
        expect(rows.length).toBeLessThanOrEqual(17);
        expect(rows.at(-1)).toMatch(/^╰─+╯$/);
        // Output speed wraps to two rows here; both stay above the controls.
        const selected = rows.findIndex((row) => row.includes("❯"));
        expect(rows[selected + 1]).toContain("42 tok/s)");
        expect(rows.findIndex((row) => row.includes(SAVE_AND_BACK))).toBeGreaterThan(selected + 1);
      } finally { ui.unmount(); }
    });

    it("follows a terminal resize", async () => {
      const ui = await mount();
      try {
        await ui.key(ENTER);
        for (let i = 0; i < 11; i++) await ui.key(DOWN);
        await ui.resize(14);
        expect(frameRows(ui.frame()).length).toBeLessThanOrEqual(13);
        expect(ui.frame()).toContain("❯ [x] Tips");
        expect(ui.frame()).toContain(SAVE_AND_BACK);
        expect(ui.frame()).toMatch(/↑ \d+ more/);

        await ui.resize(14, 60); // narrower: rows wrap and the controls take three rows
        expect(frameRows(ui.frame()).length).toBeLessThanOrEqual(13);
        expect(ui.frame()).toContain("❯ [x] Tips");
        expect(ui.frame()).toContain(SAVE_AND_BACK);

        await ui.resize(40, 100);
        expect(shownLabels(ui.frame())).toEqual(LABELS);
        expect(ui.frame()).not.toMatch(/[↑↓] \d+ more/);
        expect(frameRows(ui.frame())).toHaveLength(23);
      } finally { ui.unmount(); }
    });
  });
});
