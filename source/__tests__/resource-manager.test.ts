import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import stringWidth from "string-width";
import chalk from "chalk";
import render from "../ink/render.js";
import { ResourceManager } from "../components/resource-manager.js";
import type { ResourceAction } from "../components/resource-manager.js";
import type { ResourceAdapter, ResourceItem } from "../resources/types.js";
import { filterResources, resourcePage } from "../resources/types.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

const clipboard = vi.hoisted(() => ({ listener: undefined as ((notice: "Copied to clipboard" | "Copy sent to terminal") => void) | undefined }));
vi.mock("../ink/termio/clipboard.js", () => ({
  subscribeClipboardCopy: (listener: (notice: string) => void) => {
    clipboard.listener = listener;
    return () => { clipboard.listener = undefined; };
  },
}));

async function mount(overrides: Partial<ResourceAdapter> = {}, props: { refreshIntervalMs?: number; height?: number; actions?: ResourceAction[]; prompt?: string; promptDetails?: { lines: string[]; controls: string } } = {}) {
  let items: ResourceItem[] = Array.from({ length: 12 }, (_, i) => ({ id: String(i), title: `Item ${i}`, description: `Description ${i}`, detail: `Full detail ${i}`, enabled: true, removable: true }));
  const adapter: ResourceAdapter = {
    title: "Test resources",
    list: vi.fn(async () => items),
    get: vi.fn(async (id) => items.find((i) => i.id === id)),
    remove: vi.fn(async (id) => { items = items.filter((i) => i.id !== id); }),
    setEnabled: vi.fn(async () => {}),
    ...overrides,
  };
  const onExit = vi.fn();
  let output = "";
  let latestFrame = "";
  let paint = "";
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 120, rows: 24, write: (text: string) => {
    output += text;
    const plain = text.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    if (plain.includes("Test resources ·")) { latestFrame = plain; paint = text; }
    return true;
  } });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  const instance = render(h(ResourceManager, { adapter, onExit, ...props }), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => { await new Promise((r) => setTimeout(r, 50)); await instance.waitUntilRenderFlush(); };
  const key = async (text: string) => { output = ""; stdin.emit("data", Buffer.from(text)); await settle(); };
  await settle();
  const frame = () => latestFrame;
  const clickAt = (column: number, row: number) => key(`\x1b[<0;${column};${row}M\x1b[<0;${column};${row}m`);
  const cell = (label: string) => {
    const lines = frame().split("\n");
    const row = lines.findIndex((line) => line.includes(label));
    expect(row, `visible row containing ${label}: ${frame()}`).toBeGreaterThanOrEqual(0);
    const line = lines[row]!;
    return [stringWidth(line.slice(0, line.indexOf(label))) + 1, row + 1] as const;
  };
  const resize = async (columns: number, rows = stdout.rows) => {
    output = "";
    Object.assign(stdout, { columns, rows });
    stdout.emit("resize");
    await settle();
  };
  return { instance, key, settle, adapter, onExit, output: () => output, frame, paint: () => paint,
    click: (label: string) => clickAt(...cell(label)), clickAt, resize,
    hover: (label: string) => key(`\x1b[<35;${cell(label).join(";")}M`),
  };
}

describe("named resource lists", () => {
  it("distinguishes a new collection from a search with no results", async () => {
    const ui = await mount({ itemLabel: "memory", itemLabelPlural: "memories", list: async () => [], create: vi.fn() });
    try {
      expect(ui.frame()).toContain("0 memories total");
      expect(ui.frame()).toContain("No memories yet · n Create");
      await ui.key("s");
      await ui.key("budget");
      await ui.key("\r");
      expect(ui.frame()).toContain('No memories match "budget" · Esc to clear');
      await ui.key("\x1b");
      expect(ui.frame()).toContain("No memories yet");
    } finally { ui.instance.unmount(); }
  });

  it("uses the singular for one match and omits unsupported create hints", async () => {
    const ui = await mount({ itemLabel: "schedule" });
    try {
      expect(ui.frame()).toContain("12 schedules total");
      await ui.key("s");
      await ui.key("Item 11");
      await ui.key("\r");
      expect(ui.frame()).toContain('1 schedule matching "Item 11"');
    } finally { ui.instance.unmount(); }
    const empty = await mount({ itemLabel: "job", list: async () => [] });
    try {
      expect(empty.frame()).toContain("No jobs yet");
      expect(empty.frame()).not.toContain("n Create");
    } finally { empty.instance.unmount(); }
  });
});

describe("shared resource manager", () => {
  it("shares row selection between pointer and keyboard without opening anything on hover", async () => {
    const level = chalk.level;
    chalk.level = 1;
    try {
      const ui = await mount();
      try {
        const styled = (label: string, start: number, end: number) => {
          const line = ui.paint().split("\n").find(line => line.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").includes(label));
          return line?.split(`\x1b[${start}m`).slice(1).some(run => run.split(`\x1b[${end}m`)[0]?.includes(label));
        };
        expect(ui.output()).toContain("\x1b[?1003h");
        expect(styled("Item 1 [enabled]", 4, 24)).toBe(false);
        expect(styled("t Enable/disable", 4, 24)).toBe(false);
        await ui.hover("Item 1 [enabled]");
        expect(ui.frame()).toContain("→ Item 1");
        expect(styled("Item 1 [enabled]", 7, 27)).toBe(true);
        expect(styled("Item 0 [enabled]", 7, 27)).toBe(false);
        expect(ui.frame()).not.toContain("→ Item 0");
        await ui.key("\x1b[B");
        expect(ui.frame()).toContain("→ Item 2");
        // A new motion report inside the same row takes over again.
        await ui.hover("tem 1 [enabled]");
        expect(ui.frame()).toContain("→ Item 1");
        await ui.resize(52);
        await ui.hover("⏎/i Inspect");
        expect(styled("⏎/i Inspect", 7, 27)).toBe(true);
        expect(styled("⏎/i Inspect", 4, 24)).toBe(false);
        expect(styled("Item 1 [enabled]", 7, 27)).toBe(true);
        expect(ui.frame()).toContain("→ Item 1");
        expect(ui.adapter.get).not.toHaveBeenCalled();
        await ui.key("\r");
        expect(ui.adapter.get).toHaveBeenCalledExactlyOnceWith("1");
      } finally { ui.instance.unmount(); }
    } finally { chalk.level = level; }
  });

  it("selects visible page rows without opening them and shares Inspect and Back with the keyboard", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[C");
      expect(ui.frame()).toContain("Page 2/2");
      await ui.click("Item 10 [enabled]");
      expect(ui.frame()).toContain("→ Item 10");
      expect(ui.adapter.get).not.toHaveBeenCalled();
      await ui.key("\r");
      expect(ui.adapter.get).toHaveBeenCalledWith("10");
      await ui.click("b/Esc Back");
      await ui.key("\x1b[A");
      await ui.click("⏎/i Inspect");
      expect(ui.adapter.get).toHaveBeenLastCalledWith("9");
    } finally { ui.instance.unmount(); }
  });

  it("keeps blank space and mutation hints inert and finds controls after a width-only resize", async () => {
    const ui = await mount();
    try {
      await ui.resize(46);
      const row = ui.frame().split("\n").findIndex(line => line.includes("Item 1 [enabled]"));
      expect(row).toBeGreaterThanOrEqual(0);
      await ui.clickAt(45, row + 1);
      await ui.key("\r");
      expect(ui.adapter.get).toHaveBeenLastCalledWith("0");
      await ui.click("b/Esc Back");
      await ui.click("t Enable/disable");
      expect(ui.adapter.setEnabled).not.toHaveBeenCalled();
      await ui.click("s Search");
      await ui.key("Item 11");
      await ui.key("\r");
      await ui.click("⏎/i Inspect");
      expect(ui.adapter.get).toHaveBeenLastCalledWith("11");
    } finally { ui.instance.unmount(); }
  });

  it("shows clipboard copy notices while the resource manager is active", async () => {
    const ui = await mount();
    try {
      expect(ui.output()).not.toContain("Copied to clipboard");
      clipboard.listener?.("Copied to clipboard");
      await ui.settle();
      expect(ui.output()).toContain("Copied to clipboard");
    } finally { ui.instance.unmount(); }
  });

  it("searches incrementally, clears search before exiting, and pages consistently", async () => {
    const ui = await mount();
    try {
      expect(ui.output()).toContain("Page 1/2");
      await ui.key("\x1b[C");
      expect(ui.output()).toContain("Page 2/2");
      await ui.key("s");
      await ui.key("Item 11");
      expect(ui.output()).toContain("Search: Item 11");
      expect(ui.output()).toContain("Page 1/1");
      await ui.key("\r");
      await ui.key("\x1b");
      expect(ui.onExit).not.toHaveBeenCalled();
      await ui.key("\x1b");
      expect(ui.onExit).toHaveBeenCalledOnce();
    } finally { ui.instance.unmount(); }
  });

  it("jumps to the first and last filtered resources with Home and End", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[F");
      expect(ui.frame()).toContain("→ Item 11");
      expect(ui.output()).toContain("Page 2/2");
      await ui.key("\x1b[H");
      expect(ui.frame()).toContain("→ Item 0");
      expect(ui.output()).toContain("Page 1/2");
      await ui.key("s");
      await ui.key("Item 1");
      await ui.key("\r");
      await ui.key("\x1b[F");
      expect(ui.frame()).toContain("→ Item 11");
      await ui.key("\x1b[H");
      expect(ui.frame()).toContain("→ Item 1 [enabled]");
      await ui.key("\x1b");
      await ui.key("s");
      await ui.key("zzz");
      await ui.key("\r");
      expect(ui.frame()).toContain("No resources found.");
      await ui.key("\x1b[F");
      await ui.key("\x1b[H");
      expect(ui.frame()).toContain("No resources found.");
    } finally { ui.instance.unmount(); }
  });

  it("appends bracketed paste to search, resets the page, and clears before exiting", async () => {
    const ui = await mount();
    try {
      await ui.key("\x1b[C");
      await ui.key("s");
      await ui.key("Item ");
      await ui.key("\x1b[200~11\x1b[201~");
      expect(ui.output()).toContain("Search: Item 11");
      expect(ui.output()).toContain("Page 1/1");
      await ui.key("\r");
      expect(ui.output()).toContain('matching "Item 11"');
      await ui.key("\x1b");
      expect(ui.onExit).not.toHaveBeenCalled();
      expect(ui.output()).toContain("Page 1/2");
      await ui.key("\x1b");
      expect(ui.onExit).toHaveBeenCalledOnce();
    } finally { ui.instance.unmount(); }
  });

  it("keeps short inspection output compact instead of stretching it to the full TUI height", async () => {
    const entry = { id: "short", title: "Short", description: "desc", detail: "JOB OUTPUT START\nerror: failed\nJOB OUTPUT END" };
    const ui = await mount({ list: vi.fn(async () => [entry]), get: vi.fn(async () => entry) }, { height: 18 });
    try {
      await ui.key("\r");
      const frame = ui.output().replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").split("Test resources · Inspect").at(-1) ?? "";
      expect(frame).toContain("JOB OUTPUT START");
      expect(frame).toContain("↑↓ Scroll");
      expect(frame.trimEnd().split("\n").length).toBeLessThan(10);
    } finally { ui.instance.unmount(); }
  });

  it("opens long details at the header and resets the viewport on every inspection", async () => {
    const entry = { id: "long", title: "Long", description: "desc", detail: ["DETAIL HEADER", ...Array.from({ length: 40 }, (_, i) => `Detail row ${i}`), "DETAIL END"].join("\n") };
    const ui = await mount({ list: vi.fn(async () => [entry]), get: vi.fn(async () => entry) });
    const frame = () => ui.output().replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").split("Test resources · Inspect").at(-1) ?? "";
    try {
      await ui.key("\r");
      expect(frame()).toContain("DETAIL HEADER");
      expect(frame()).not.toContain("DETAIL END");
      await ui.key("\x1b[B");
      expect(frame()).not.toContain("DETAIL HEADER");
      expect(frame()).toContain("Detail row 0");
      await ui.key("\x1b[A");
      expect(frame()).toContain("DETAIL HEADER");
      await ui.key("\x1b[B");
      await ui.key("\x1b");
      await ui.key("\r");
      expect(frame()).toContain("DETAIL HEADER");
      expect(frame()).not.toContain("DETAIL END");
    } finally { ui.instance.unmount(); }
  });

  it("pages long inspect views with Page Up and Page Down and clamps at both ends", async () => {
    const entry = { id: "paged", title: "Paged", description: "desc", detail: ["PAGE HEADER", ...Array.from({ length: 80 }, (_, i) => `Paged row ${i}`), "PAGE END"].join("\n") };
    const ui = await mount({ list: vi.fn(async () => [entry]), get: vi.fn(async () => entry) });
    // A key that does not move the viewport repaints nothing, so keep the last painted inspect view.
    let shown = "";
    const press = async (text: string) => {
      await ui.key(text);
      const out = ui.output().replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
      if (out.trim()) shown = out.split("Test resources · Inspect").at(-1) ?? "";
    };
    const frame = () => shown;
    const pageDown = "\x1b[6~";
    const pageUp = "\x1b[5~";
    try {
      await press("\r");
      expect(frame()).toContain("PAGE HEADER");
      expect(frame()).not.toContain("PAGE END");
      await press(pageDown);
      expect(frame()).not.toContain("PAGE HEADER");
      expect(frame()).toContain("Paged row 13");
      expect(frame()).not.toContain("PAGE END");
      expect(frame()).toContain("PgUp/PgDn Page");
      await press(pageUp);
      expect(frame()).toContain("PAGE HEADER");
      // Page Up at the top stays at the header.
      await press(pageUp);
      expect(frame()).toContain("PAGE HEADER");
      expect(frame()).not.toContain("PAGE END");
      // Page Down past the end clamps at the last row.
      for (let i = 0; i < 20; i++) await press(pageDown);
      expect(frame()).toContain("PAGE END");
      expect(frame()).not.toContain("PAGE HEADER");
      // Page Up from the bottom moves back toward the header, not past it.
      await press(pageUp);
      expect(frame()).not.toContain("PAGE END");
      expect(frame()).toContain("Paged row");
    } finally { ui.instance.unmount(); }
  });

  it("pages long action prompt details with one row of overlap", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `Prompt row ${i}`);
    const ui = await mount({}, {
      actions: [{ key: "w", label: "Wait", run: () => new Promise<void>(() => {}) }],
      prompt: "Waiting for approval",
      promptDetails: { lines, controls: "Approve or reject" },
    });
    const pageDown = "\x1b[6~";
    const pageUp = "\x1b[5~";
    try {
      await ui.key("w");
      expect(ui.frame()).toContain("Prompt row 0");
      expect(ui.frame()).toContain("PgUp/PgDn Scroll details");
      await ui.key(pageDown);
      expect(ui.frame()).not.toContain("Prompt row 0");
      expect(ui.frame()).toContain("Prompt row 5");
      await ui.key(pageUp);
      expect(ui.frame()).toContain("Prompt row 0");
    } finally { ui.instance.unmount(); }
  });

  it("preserves bracketed paste in forms", async () => {
    const create = vi.fn(async () => {});
    const ui = await mount({ fields: [{ name: "name", label: "Name", required: true }], create });
    try {
      await ui.key("n");
      await ui.key("\x1b[200~pasted name\x1b[201~");
      await ui.key("\r");
      expect(create).toHaveBeenCalledWith({ name: "pasted name" });
    } finally { ui.instance.unmount(); }
  });

  it("inspects with Enter, backs out with ESC, and toggles explicitly", async () => {
    const ui = await mount();
    try {
      expect(ui.output()).toContain("t Enable/disable");
      await ui.key("\r");
      expect(ui.adapter.get).toHaveBeenCalledWith("0");
      expect(ui.output()).toContain("Full detail 0");
      await ui.key("\x1b");
      expect(ui.onExit).not.toHaveBeenCalled();
      await ui.key("t");
      expect(ui.adapter.setEnabled).toHaveBeenCalledWith("0", false);
    } finally { ui.instance.unmount(); }
  });

  it("labels inspection with the adapter's own wording when it provides one", async () => {
    const plain = await mount();
    try { expect(plain.output()).toContain("⏎/i Inspect"); } finally { plain.instance.unmount(); }
    const custom = await mount({ inspectLabel: "Details & logs" });
    try {
      expect(custom.output()).toContain("⏎/i Details & logs");
      expect(custom.output()).not.toContain("⏎/i Inspect");
    } finally { custom.instance.unmount(); }
  });

  it("never deletes before confirmation and allows cancellation", async () => {
    const ui = await mount();
    try {
      await ui.key("d");
      expect(ui.output()).toContain('Delete "Item 0"?');
      expect(ui.adapter.remove).not.toHaveBeenCalled();
      await ui.key("\x1b");
      expect(ui.adapter.remove).not.toHaveBeenCalled();
      await ui.key("d");
      await ui.key("y");
      expect(ui.adapter.remove).toHaveBeenCalledWith("0");
      expect(ui.output()).toContain("Deleted.");
    } finally { ui.instance.unmount(); }
  });

  it("returns to the originating view when deletion is cancelled", async () => {
    const entry = { id: "long", title: "Long", description: "desc", detail: ["DETAIL HEADER", ...Array.from({ length: 40 }, (_, i) => `Detail row ${i}`), "DETAIL END"].join("\n"), removable: true };
    const ui = await mount({ list: vi.fn(async () => [entry]), get: vi.fn(async () => entry) });
    try {
      await ui.key("s");
      await ui.key("Long");
      await ui.key("\r");
      await ui.key("d");
      await ui.key("n");
      expect(ui.frame()).toContain("Test resources · List");
      expect(ui.frame()).toContain('matching "Long"');
      expect(ui.frame()).toContain("→ Long");

      await ui.key("\r");
      await ui.key("\x1b[B");
      expect(ui.frame()).not.toContain("DETAIL HEADER");
      for (const cancel of ["n", "\x1b"]) {
        await ui.key("d");
        await ui.key(cancel);
        expect(ui.frame()).toContain("Test resources · Inspect");
        expect(ui.frame()).not.toContain("DETAIL HEADER");
        expect(ui.adapter.remove).not.toHaveBeenCalled();
      }
    } finally { ui.instance.unmount(); }
  });

  it("hides and ignores unsupported operations", async () => {
    const ui = await mount({ remove: undefined, setEnabled: undefined });
    try {
      expect(ui.output()).not.toContain("d Delete");
      expect(ui.output()).not.toContain("t Enable/disable");
      expect(ui.output()).not.toContain("n Create");
      await ui.key("d"); await ui.key("y"); await ui.key("t");
      expect(ui.adapter.list).toHaveBeenCalledOnce();
    } finally { ui.instance.unmount(); }
  });

  it("validates forms, saves through the adapter and cancels without writing", async () => {
    const create = vi.fn(async () => {});
    const ui = await mount({ fields: [{ name: "name", label: "Name", required: true }], create });
    try {
      await ui.key("n");
      await ui.key("\r");
      expect(ui.output()).toContain("Name is required");
      expect(create).not.toHaveBeenCalled();
      await ui.key("example");
      await ui.key("\r");
      expect(create).toHaveBeenCalledWith({ name: "example" });
      await ui.key("n"); await ui.key("cancelled"); await ui.key("\x1b");
      expect(create).toHaveBeenCalledOnce();
    } finally { ui.instance.unmount(); }
  });

  it.each([
    { start: "Name", previous: "Content" },
    { start: "Description", previous: "Name" },
  ])("moves backward from $start to $previous with Shift+Tab", async ({ start, previous }) => {
    const ui = await mount({
      fields: [
        { name: "name", label: "Name" },
        { name: "description", label: "Description" },
        { name: "content", label: "Content" },
      ],
      create: vi.fn(async () => {}),
    });
    try {
      await ui.key("n");
      if (start === "Description") await ui.key("\t");
      expect(ui.frame()).toContain(`→ ${start}:`);

      await ui.key("\x1b[Z");

      expect(ui.frame()).toContain(`→ ${previous}:`);
    } finally { ui.instance.unmount(); }
  });

  it("wraps forward with Tab and preserves values through arrow navigation and submission", async () => {
    const create = vi.fn(async () => {});
    const ui = await mount({
      fields: [
        { name: "name", label: "Name" },
        { name: "content", label: "Content" },
      ],
      create,
    });
    try {
      await ui.key("n");
      await ui.key("draft");
      await ui.key("\x1b[B");
      expect(ui.frame()).toContain("→ Content:");
      await ui.key("notes");
      await ui.key("\t");
      expect(ui.frame()).toContain("→ Name: draft");
      await ui.key("\x1b[A");
      expect(ui.frame()).toContain("→ Content: notes");
      await ui.key("\r");
      expect(create).toHaveBeenCalledExactlyOnceWith({ name: "draft", content: "notes" });
    } finally { ui.instance.unmount(); }
  });

  it("edits existing values and enforces item-specific delete restrictions", async () => {
    const update = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    const entry = { id: "bundled", title: "Bundled", description: "desc", detail: "detail", removable: false, values: { name: "old" } };
    const ui = await mount({ list: vi.fn(async () => [entry]), fields: [{ name: "name", label: "Name", required: true }], update, remove });
    try {
      expect(ui.output()).not.toContain("d Delete");
      await ui.key("d"); await ui.key("y");
      expect(remove).not.toHaveBeenCalled();
      await ui.key("e");
      expect(ui.output()).toContain("old");
      await ui.key("x"); await ui.key("\r");
      expect(update).toHaveBeenCalledWith("bundled", { name: "oldx" });
    } finally { ui.instance.unmount(); }
  });

  it("locks repeated mutations while an operation is pending", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const setEnabled = vi.fn(() => pending);
    const ui = await mount({ setEnabled });
    try {
      await ui.key("t"); await ui.key("t"); await ui.key("\x1b");
      expect(setEnabled).toHaveBeenCalledOnce();
      expect(ui.onExit).not.toHaveBeenCalled();
      finish(); await ui.settle(); await ui.key("\x1b");
      expect(ui.onExit).toHaveBeenCalledOnce();
    } finally { finish(); ui.instance.unmount(); }
  });

  it("surfaces failures and remains usable for refresh and ESC", async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
    const ui = await mount({ list });
    try {
      expect(ui.output()).toContain("offline");
      await ui.key("r");
      expect(list).toHaveBeenCalledTimes(2);
      expect(ui.output()).toContain("No resources found");
      await ui.key("\x1b");
      expect(ui.onExit).toHaveBeenCalledOnce();
    } finally { ui.instance.unmount(); }
  });

  it("keeps the selected item when a manual refresh inserts items above it", async () => {
    let items: ResourceItem[] = [0, 1, 2].map((i) => ({ id: `id${i}`, title: `Item ${i}`, description: "d", detail: `detail ${i}` }));
    const list = vi.fn(async () => items);
    const ui = await mount({ list, remove: undefined, setEnabled: undefined });
    try {
      await ui.key("\x1b[B");
      expect(ui.frame()).toContain("→ Item 1");
      items = [{ id: "new", title: "Item new", description: "d", detail: "detail new" }, ...items];
      await ui.key("r");
      expect(ui.frame()).toContain("Item new");
      expect(ui.frame()).toContain("→ Item 1");
      items = items.filter((i) => i.id !== "id1");
      await ui.key("r");
      expect(ui.frame()).not.toContain("Item 1");
      expect(ui.frame()).toMatch(/→ Item (2|new)/);
    } finally { ui.instance.unmount(); }
  });

  it("refreshes the list and the open detail on an interval, keeping the selection, and stops on unmount", async () => {
    let tick = 0;
    let items: ResourceItem[] = [0, 1, 2].map((i) => ({ id: `id${i}`, title: `Item ${i}`, description: "d", detail: `detail ${i} v0` }));
    const list = vi.fn(async () => items);
    const get = vi.fn(async (id: string) => { const found = items.find((i) => i.id === id); return found && { ...found, detail: `${found.detail} tick ${tick}` }; });
    const ui = await mount({ list, get, remove: undefined, setEnabled: undefined }, { refreshIntervalMs: 40 });
    const frame = () => ui.output().replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    try {
      await ui.key("\x1b[B");
      expect(frame()).toContain("→ Item 1");
      // A new item arrives at the top: the selection follows Item 1.
      items = [{ id: "new", title: "Item new", description: "d", detail: "detail new" }, ...items];
      await ui.settle(); await ui.settle();
      expect(frame()).toContain("Item new");
      expect(frame()).toContain("→ Item 1");
      await ui.key("\r");
      expect(frame()).toContain("detail 1 v0 tick 0");
      tick = 1;
      await ui.settle(); await ui.settle();
      expect(frame()).toContain("detail 1 v0 tick 1");
      expect(frame()).toContain("Test resources · Inspect");
      ui.instance.unmount();
      const calls = list.mock.calls.length;
      await new Promise((r) => setTimeout(r, 150));
      expect(list.mock.calls.length).toBe(calls);
    } finally { ui.instance.unmount(); }
  });

  it("cuts wide descriptions at the row's display width and keeps the selected item in view", async () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ id: String(i), title: `Item ${i}`, description: "界".repeat(100), detail: "界".repeat(100) }));
    const ui = await mount({ list: vi.fn(async () => items), get: vi.fn(async (id: string) => items.find((i) => i.id === id)) });
    try {
      await ui.resize(80);
      for (let i = 0; i < 5; i++) await ui.key("\x1b[B");
      const rows = ui.frame().split("\n");
      expect(rows.filter((row) => row.includes("界"))).toEqual(Array.from({ length: 6 }, () => "  " + "界".repeat(37)));
      expect(rows).toContain("→ Item 5");
      expect(ui.frame()).toContain("Page 1/2");
      await ui.key("\r");
      expect(ui.frame()).toContain("Test resources · Inspect");
      expect(ui.frame().replace(/\s/g, "")).toContain("界".repeat(100));
    } finally { ui.instance.unmount(); }
  });

  it.each([
    ["ZWJ emoji", "👨‍👩‍👧‍👦", 2],
    ["flag emoji", "🇯🇵", 2],
    ["skin-tone emoji", "👍🏽", 2],
    ["combining marks", "e\u0301", 1],
  ])("never cuts a description inside %s", async (_name, cluster, cells) => {
    const entry = { id: "a", title: "Item a", description: cluster.repeat(120), detail: "detail" };
    const ui = await mount({ list: vi.fn(async () => [entry]), get: vi.fn(async () => entry) });
    try {
      await ui.resize(81);
      const row = ui.frame().split("\n").find((line) => line.includes(cluster));
      expect(row).toBe("  " + cluster.repeat(Math.floor(75 / cells)));
    } finally { ui.instance.unmount(); }
  });

  it("keeps short wide descriptions and the ASCII cut unchanged", async () => {
    const items = [
      { id: "a", title: "Item a", description: "短い説明 👍", detail: "detail" },
      { id: "b", title: "Item b", description: "x".repeat(200), detail: "detail" },
      { id: "c", title: "Item c", description: "界".repeat(37), detail: "detail" },
    ];
    const ui = await mount({ list: vi.fn(async () => items), get: vi.fn(async (id: string) => items.find((i) => i.id === id)) });
    try {
      await ui.resize(80);
      const rows = ui.frame().split("\n");
      expect(rows).toContain("  短い説明 👍");
      expect(rows).toContain("  " + "x".repeat(74));
      expect(rows).toContain("  " + "界".repeat(37));
    } finally { ui.instance.unmount(); }
  });

  it("filters full search text and clamps empty/stale page selection", () => {
    const items = [{ id: "a", title: "Title", description: "desc", detail: "detail", searchText: "OAuth token" }];
    expect(filterResources(items, "OAUTH")).toEqual(items);
    expect(filterResources(items, "absent")).toEqual([]);
    expect(resourcePage(99, 0, 5)).toEqual({ selected: 0, page: 0, pages: 1 });
    expect(resourcePage(99, 6, 5)).toEqual({ selected: 5, page: 1, pages: 2 });
  });

  it.each([
    ["emoji", "a🙂", "a", "\x7f"],
    ["emoji with Delete", "a🙂", "a", "\x1b[3~"],
    ["combining accent", "ae\u0301", "a", "\x7f"],
    ["combining accent with Delete", "ae\u0301", "a", "\x1b[3~"],
    ["ZWJ emoji sequence", "a👨\u200D👩\u200D👧\u200D👦", "a", "\x7f"],
    ["flag emoji", "a🇯🇵", "a", "\x1b[3~"],
    ["skin-tone emoji", "a👍🏽", "a", "\x7f"],
    ["ZWNJ-joined Persian grapheme", "می\u200C", "م", "\x7f"],
  ])("deletes whole %s grapheme in create form", async (_name, input, expected, deleteKey) => {
    const create = vi.fn(async () => {});
    const ui = await mount({ fields: [{ name: "name", label: "Name" }], create });
    try {
      await ui.key("n");
      await ui.key(`\x1b[200~${input}\x1b[201~`);
      await ui.key(deleteKey);
      await ui.key("\r");
      expect(create).toHaveBeenCalledExactlyOnceWith({ name: expected });
    } finally { ui.instance.unmount(); }
  });

  it("deletes whole graphemes in edit form and preserves ASCII, empty fields, navigation, and submission", async () => {
    const update = vi.fn(async () => {});
    const entry = {
      id: "item-1",
      title: "Item 1",
      description: "desc",
      detail: "detail",
      values: { name: "a🙂", note: "be\u0301", empty: "", ascii: "abc" },
    };
    const ui = await mount({
      list: vi.fn(async () => [entry]),
      fields: [
        { name: "name", label: "Name" },
        { name: "note", label: "Note" },
        { name: "empty", label: "Empty" },
        { name: "ascii", label: "Ascii" },
      ],
      update,
    });
    try {
      await ui.key("e");
      await ui.key("\x7f");
      await ui.key("\t");
      await ui.key("\x1b[3~");
      await ui.key("\t");
      await ui.key("\x7f");
      await ui.key("\x1b[3~");
      await ui.key("\t");
      await ui.key("\x7f");
      await ui.key("\x1b[3~");
      await ui.key("\r");
      expect(update).toHaveBeenCalledExactlyOnceWith("item-1", {
        name: "a",
        note: "b",
        empty: "",
        ascii: "a",
      });
    } finally { ui.instance.unmount(); }
  });
});
