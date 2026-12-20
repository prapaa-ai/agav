import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { CommandRegistry } from "../commands/registry.js";
import { isCommandAllowedMidTurn } from "../commands/mid-turn.js";
import { RESERVED_COMMAND_NAMES } from "../commands/reserved-names.js";
import type { CommandContext } from "../commands/types.js";
import {
  DEFAULT_KEYBINDINGS, KEYBINDING_GROUPS, KEYBINDING_INFO, formatKeybinding, formatKeybindings,
  type KeybindingAction, type Keybindings,
} from "../config/keybindings.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";
import { agavHomePath } from "../utils/shell-hints.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "pc", glyphs: true }));
afterEach(() => setKeyLabelStyle({ platform: "pc", glyphs: true }));
afterAll(() => setKeyLabelStyle());

const registry = new CommandRegistry();

async function keys(args = "", keybindings: Keybindings = DEFAULT_KEYBINDINGS): Promise<string> {
  const result = await registry.execute(`/keys ${args}`.trimEnd(), { keybindings } as CommandContext);
  if (result?.type !== "message") throw new Error("expected message result");
  expect(result.plainText).toBe(true);
  return result.text;
}

// Columns are separated by two or more spaces; keys themselves only hold single ones.
const rows = (text: string) => [...text.matchAll(/^ {4}(\S+) {2,}(.+?) {2,}(.+)$/gm)]
  .map(([, action, keyLabels, description]) => ({ action: action!, keyLabels: keyLabels!, description: description! }));
const headings = (text: string) => [...text.matchAll(/^ {2}(\S.*)$/gm)].map((match) => match[1]!);
const actions = (text: string) => rows(text).map((row) => row.action);

describe("/keys", () => {
  it("lists every action once with its keys and description, grouped by area", async () => {
    const text = await keys();

    expect(text.split("\n")[0]).toBe("Keyboard shortcuts");
    expect(headings(text).slice(0, -1)).toEqual([...KEYBINDING_GROUPS]);
    expect(actions(text).sort()).toEqual(Object.keys(DEFAULT_KEYBINDINGS).sort());
    for (const row of rows(text)) {
      const action = row.action as KeybindingAction;
      expect(row.description, action).toBe(KEYBINDING_INFO[action].description);
      expect(row.keyLabels.replaceAll(", ", " / "), action).toBe(formatKeybinding(DEFAULT_KEYBINDINGS, action));
    }
    for (const group of KEYBINDING_GROUPS) {
      const section = text.split("\n\n").find((part) => part.startsWith(`  ${group}\n`))!;
      expect(actions(section).sort(), group).toEqual(
        Object.keys(DEFAULT_KEYBINDINGS).filter((action) => KEYBINDING_INFO[action as KeybindingAction].group === group).sort(),
      );
    }
    expect(text).toContain("    scrollUp            Ctrl+↑, Shift+↑         Scroll the transcript up\n");
  });

  it("marks changed bindings and ends with the keybindings.json path", async () => {
    const text = await keys("", { ...DEFAULT_KEYBINDINGS, exit: ["ctrl+x"], scrollTop: [] });

    const marked = rows(text).filter((row) => row.description.endsWith(" (customized)"));
    expect(marked.map((row) => [row.action, row.keyLabels])).toEqual([["scrollTop", "unbound"], ["exit", "Ctrl+X"]]);
    const footer = text.split("\n\n").at(-1)!;
    expect(footer).toContain(agavHomePath("keybindings.json"));
    expect(footer).toContain("./.agav/keybindings.json");

    const defaults = await keys();
    expect(defaults).not.toContain("(customized)");
    expect(defaults.split("\n\n").at(-1)).toContain(agavHomePath("keybindings.json"));
  });

  it("filters by action name, description and keys, ignoring case", async () => {
    const byName = await keys("scroll");
    expect(byName.split("\n")[0]).toBe('Keyboard shortcuts matching "scroll"');
    expect(actions(byName)).toEqual([
      "scrollUp", "scrollDown", "scrollTop", "scrollBottom", "findInTranscript", "clearScreen",
    ]);
    expect(headings(byName).slice(0, -1)).toEqual(["Transcript and scrolling"]);
    expect(actions(await keys("SCROLL"))).toEqual(actions(byName));

    expect(actions(await keys("command palette"))).toEqual(["openCommandPalette"]);
    expect(actions(await keys("Ctrl+K"))).toEqual(["openCommandPalette", "toggleToolDetail", "showKeybindings"]);
    expect(actions(await keys("ctrl+x", { ...DEFAULT_KEYBINDINGS, exit: ["ctrl+x"] }))).toEqual(["editExternal", "exit"]);
    expect(actions(await keys("composer"))).toEqual([
      "submit", "newline", "historyUp", "historyDown", "clearInput", "deleteWordBackward", "undo", "redo",
      "editLastPrompt", "editExternal", "openCommandPalette",
    ]);
    expect(rows(await keys("undo"))).toMatchObject([
      { action: "undo", keyLabels: "Ctrl+_, Ctrl+Shift+-" },
      { action: "redo", keyLabels: "Ctrl+Shift+_, Ctrl+Y" },
    ]);

    expect(await keys("no-such-shortcut")).toBe('No keyboard shortcuts match "no-such-shortcut".');
  });

  it.each([
    { platform: "pc", glyphs: true }, { platform: "pc", glyphs: false },
    { platform: "mac", glyphs: true }, { platform: "mac", glyphs: false },
  ] as const)("fits the default view in 80 columns with %o key labels", async (style) => {
    setKeyLabelStyle(style);
    const overlong = (await keys()).split("\n")
      .map((line) => ({ line, width: stringWidth(line) }))
      .filter(({ width }) => width > 80);
    expect(overlong).toEqual([]);
  });

  it("keeps a long key list on one line when the view has room for it", async () => {
    setKeyLabelStyle({ platform: "pc", glyphs: false });
    const lines = (await keys("newline")).split("\n");
    const row = lines.find((line) => line.includes("Shift+Enter, Alt+Enter, Ctrl+J"))!;
    expect(row).toContain("Insert a line break");
    expect(stringWidth(row)).toBeLessThanOrEqual(80);
  });

  it("wraps a long customized key list instead of widening the view", async () => {
    const customized = { ...DEFAULT_KEYBINDINGS, scrollTop: ["ctrl+home", "ctrl+shift+up"] };
    const lines = (await keys("scroll", customized)).split("\n");
    expect(lines.filter((line) => stringWidth(line) > 80)).toEqual([]);
    const keysLine = lines.findIndex((line) => line.includes("Ctrl+Home, Ctrl+Shift+↑"));
    expect(lines[keysLine]).not.toContain("Jump to the transcript top");
    expect(lines[keysLine + 1]!.trim()).toBe("Jump to the transcript top (customized)");
  });

  it("writes keys the way the platform does and still matches the config spelling", async () => {
    expect(rows(await keys("showKeybindings"))[0]!.keyLabels).toBe("Ctrl+K Ctrl+S");
    expect(rows(await keys("newline"))[0]!.keyLabels).toBe("Shift+⏎, Alt+⏎, Ctrl+J");

    setKeyLabelStyle({ platform: "mac", glyphs: true });
    expect(rows(await keys("showKeybindings"))[0]!.keyLabels).toBe("⌃K ⌃S");
    expect(rows(await keys("newline"))[0]!.keyLabels).toBe("⇧⏎, ⌥⏎, ⌃J");
    expect(actions(await keys("ctrl+k"))).toEqual(["openCommandPalette", "toggleToolDetail", "showKeybindings"]);
    expect(actions(await keys("⌃G"))).toEqual(["togglePlanDetail"]);
  });

  it("is what the showKeybindings chord prints", async () => {
    const bindings = { ...DEFAULT_KEYBINDINGS, exit: ["ctrl+x"] };
    expect(await keys("", bindings)).toBe(formatKeybindings(bindings));
  });

  it("is registered under a help category and runs while Agav is working", async () => {
    const context = {} as CommandContext;
    const category = await registry.execute("/help --category debug", context);
    if (category?.type !== "message") throw new Error("expected message result");
    expect(category.text).toMatch(/^ {4}\/keys\s+List keyboard shortcuts$/m);

    const usage = await registry.execute("/help keys", context);
    if (usage?.type !== "message") throw new Error("expected message result");
    expect(usage.text).toContain("Usage: /keys [filter]");

    expect(isCommandAllowedMidTurn("keys")).toBe(true);
    expect(RESERVED_COMMAND_NAMES.has("keys")).toBe(true);
  });
});
