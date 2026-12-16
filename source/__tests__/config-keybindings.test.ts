import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
}));

const readFile = vi.mocked((await import("node:fs/promises")).readFile);

// These tests reset modules, so the key style is pinned through the
// environment. Spelled-out names exercise the fallback for terminals without
// key symbols; keybindings.mac-hints.test.ts covers the symbols.
beforeAll(() => vi.stubEnv("AGAV_KEY_GLYPHS", "0"));
afterAll(() => vi.unstubAllEnvs());

describe("keybindings", () => {
  beforeEach(() => {
    vi.resetModules();
    readFile.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads defaults and overrides from global and project files", async () => {
    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    const globalPath = join(homedir(), ".agav", "keybindings.json");
    const projectPath = join(process.cwd(), ".agav", "keybindings.json");

    readFile.mockImplementation(async (path: any) => {
      if (String(path) === globalPath) {
        return JSON.stringify({ exit: "ctrl+x" });
      }
      if (String(path) === projectPath) {
        return JSON.stringify({ submit: ["return"], cancel: "esc" });
      }
      throw new Error("missing");
    });

    const mod = await import("../config/keybindings.js");
    const bindings = await mod.loadKeybindings();

    expect(bindings.submit).toContain("enter");
    expect(bindings.exit).toContain("ctrl+x");
    expect(bindings.cancel).toContain("escape");
  });

  it("ignores invalid entries when loading keybindings", async () => {
    readFile.mockResolvedValueOnce(JSON.stringify({ submit: ["return"], exit: 123, cancel: ["esc", null] }));
    readFile.mockResolvedValueOnce(JSON.stringify({ submit: ["shift+enter"], openCommandPalette: ["ctrl+k ctrl+p", 42] }));

    const mod = await import("../config/keybindings.js");
    const bindings = await mod.loadKeybindings();

    expect(bindings.submit).toEqual(["shift+enter"]);
    expect(bindings.exit).toEqual(["ctrl+q"]);
    expect(bindings.cancel).toEqual(["escape"]);
    expect(bindings.openCommandPalette).toEqual(["ctrl+k ctrl+p"]);
  });

  it("unbinds an optional action set to an empty array and leaves other defaults alone", async () => {
    readFile.mockResolvedValueOnce(JSON.stringify({ scrollTop: [], scrollUp: [] }));
    const mod = await import("../config/keybindings.js");
    const bindings = await mod.loadKeybindings();

    expect(bindings).toEqual({ ...mod.DEFAULT_KEYBINDINGS, scrollTop: [], scrollUp: [] });
    const resolver = new mod.KeybindingResolver(bindings, mod.GLOBAL_ACTIONS);
    expect(resolver.feed("", { ...NO_KEY, upArrow: true, ctrl: true })).toMatchObject({ action: null, actions: [], pending: false });
    expect(resolver.feed("", { ...NO_KEY, upArrow: true, shift: true })).toMatchObject({ action: null, actions: [], pending: false });
    expect(resolver.feed("", { ...NO_KEY, downArrow: true, ctrl: true })).toMatchObject({ action: "scrollDown" });
  });

  it("lets a project file unbind a global binding and reuse its key", async () => {
    readFile.mockResolvedValueOnce(JSON.stringify({ scrollTop: ["ctrl+k ctrl+t"], toggleThinking: [] }));
    readFile.mockResolvedValueOnce(JSON.stringify({ scrollTop: [], scrollUp: ["ctrl+k ctrl+t"], toggleThinking: "ctrl+t" }));
    const mod = await import("../config/keybindings.js");
    const bindings = await mod.loadKeybindings();

    expect(bindings.scrollTop).toEqual([]);
    expect(bindings.toggleThinking).toEqual(["ctrl+t"]);
    const resolver = new mod.KeybindingResolver(bindings, mod.GLOBAL_ACTIONS);
    expect(resolver.feed("k", { ...NO_KEY, ctrl: true })).toMatchObject({ pending: true });
    expect(resolver.feed("t", { ...NO_KEY, ctrl: true })).toMatchObject({ action: "scrollUp", actions: ["scrollUp"] });
  });

  it("keeps required actions bound when they are set to an empty array", async () => {
    readFile.mockResolvedValueOnce(JSON.stringify({ submit: ["ctrl+s"], exit: [] }));
    readFile.mockResolvedValueOnce(JSON.stringify({ submit: [], cancel: [], interrupt: [] }));
    const mod = await import("../config/keybindings.js");
    const bindings = await mod.loadKeybindings();

    expect(bindings).toEqual({ ...mod.DEFAULT_KEYBINDINGS, submit: ["ctrl+s"] });
  });

  it("does not treat an invalid non-empty array as unbound", async () => {
    readFile.mockResolvedValueOnce(JSON.stringify({ scrollTop: [42], scrollBottom: [""], scrollUp: [null], clearScreen: "" }));
    readFile.mockResolvedValueOnce(JSON.stringify({ scrollDown: ["  "], toggleThinking: [[]] }));
    const mod = await import("../config/keybindings.js");

    expect(await mod.loadKeybindings()).toEqual(mod.DEFAULT_KEYBINDINGS);
  });

  it("lists an unbound action as unbound instead of a blank shortcut", async () => {
    const mod = await import("../config/keybindings.js");
    const bindings = { ...mod.DEFAULT_KEYBINDINGS, scrollTop: [] };

    expect(mod.formatKeybinding(bindings, "scrollTop")).toBe("");
    expect(mod.formatUsableKeybinding(bindings, "scrollTop", false)).toBe("");
    const listing = mod.formatKeybindings(bindings);
    expect(listing).toMatch(/^ +scrollTop +unbound +Jump to the top of the transcript \(customized\)$/m);
    expect(listing).toMatch(/^ +clearScreen +Ctrl\+L +Clear the screen$/m);
  });

  it("loads and routes a configurable detach shortcut without taking Ctrl+X or Ctrl+Q", async () => {
    readFile.mockResolvedValueOnce(JSON.stringify({ detachSession: "ctrl+k ctrl+e" }));
    const mod = await import("../config/keybindings.js");
    expect(mod.DEFAULT_KEYBINDINGS.detachSession).toEqual(["ctrl+d"]);
    const defaults = new mod.KeybindingResolver(mod.DEFAULT_KEYBINDINGS, mod.GLOBAL_ACTIONS);
    expect(defaults.feed("d", { ...NO_KEY, ctrl: true })).toMatchObject({ action: "detachSession", pending: false });
    expect(mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "detachSession")).toBe("Ctrl+D");
    const bindings = await mod.loadKeybindings();
    expect(bindings.detachSession).toEqual(["ctrl+k ctrl+e"]);
    expect(mod.GLOBAL_ACTIONS).toContain("detachSession");
    const resolver = new mod.KeybindingResolver(bindings, mod.GLOBAL_ACTIONS);
    expect(resolver.feed("k", { ...NO_KEY, ctrl: true })).toMatchObject({ pending: true });
    expect(resolver.feed("e", { ...NO_KEY, ctrl: true })).toMatchObject({ action: "detachSession" });
    expect(resolver.feed("x", { ...NO_KEY, ctrl: true }).action).toBeNull();
    expect(resolver.feed("q", { ...NO_KEY, ctrl: true }).action).toBe("exit");
    expect(mod.formatKeybinding(bindings, "detachSession")).toBe("Ctrl+K Ctrl+E");
  });

  it("formats bindings with platform-aware names", async () => {
    const mod = await import("../config/keybindings.js");
    const bindings = {
      ...mod.DEFAULT_KEYBINDINGS,
      submit: ["enter"],
      openCommandPalette: ["ctrl+k ctrl+p"],
      newline: ["meta+enter"],
    };

    expect(mod.formatKeybinding(bindings, "submit")).toContain(process.platform === "darwin" ? "Return" : "Enter");
    expect(mod.formatKeybinding(bindings, "openCommandPalette")).toContain("Ctrl+K Ctrl+P");
    expect(mod.formatKeybindings(bindings)).toMatch(process.platform === "darwin" ? /^ +submit +Return +/m : /^ +submit +Enter +/m);
  });

  it("resolves single and multi-stroke sequences", async () => {
    const mod = await import("../config/keybindings.js");
    const resolver = new mod.KeybindingResolver({
      ...mod.DEFAULT_KEYBINDINGS,
      cancel: ["escape"],
      openCommandPalette: ["ctrl+k ctrl+p"],
      showKeybindings: ["ctrl+k ctrl+s"],
    }, ["cancel", "openCommandPalette", "showKeybindings"]);

    expect(resolver.feed("", { escape: true, return: false, upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, ctrl: false, shift: false, tab: false, backspace: false, delete: false, meta: false, super: false })).toMatchObject({ action: "cancel" });

    const first = resolver.feed("k", { ctrl: true, meta: false, shift: false, return: false, escape: false, tab: false, upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, backspace: false, delete: false, super: false });
    expect(first.pending).toBe(true);
    const second = resolver.feed("p", { ctrl: true, meta: false, shift: false, return: false, escape: false, tab: false, upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, backspace: false, delete: false, super: false });
    expect(second.action).toBe("openCommandPalette");
  });

  it("formats additional shortcuts and resolves repeated single-stroke bindings", async () => {
    const mod = await import("../config/keybindings.js");
    const bindings = {
      ...mod.DEFAULT_KEYBINDINGS,
      clearInput: ["ctrl+u"],
      deleteWordBackward: ["ctrl+w"],
      newline: ["meta+enter"],
    };

    expect(mod.formatKeybinding(bindings, "clearInput")).toContain("Ctrl+U");
    expect(mod.formatKeybinding(bindings, "deleteWordBackward")).toContain("Ctrl+W");
    expect(mod.formatKeybinding(bindings, "newline")).toContain(process.platform === "darwin" ? "Option+Return" : "Alt+Enter");

    const resolver = new mod.KeybindingResolver(bindings, ["clearInput", "deleteWordBackward", "newline"]);
    expect(resolver.feed("u", { ctrl: true, meta: false, shift: false, return: false, escape: false, tab: false, upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, backspace: false, delete: false, super: false })).toMatchObject({ action: "clearInput" });
    expect(resolver.feed("w", { ctrl: true, meta: false, shift: false, return: false, escape: false, tab: false, upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, backspace: false, delete: false, super: false })).toMatchObject({ action: "deleteWordBackward" });
  });

  // Ctrl+V is the clipboard-image paste and Ctrl+D detaches the session, so
  // the plan shortcut has to be a stroke of its own and must not fire on those.
  it("binds the plan detail panel to a single free stroke", async () => {
    const mod = await import("../config/keybindings.js");
    const resolver = new mod.KeybindingResolver(
      mod.DEFAULT_KEYBINDINGS,
      ["togglePlanDetail", "toggleToolDetail"],
    );
    const ctrl = (input: string) => resolver.feed(input, { ...NO_KEY, ctrl: true });

    expect(mod.DEFAULT_KEYBINDINGS.togglePlanDetail).toEqual(["ctrl+g"]);
    expect(mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "togglePlanDetail")).toBe("Ctrl+G");

    expect(ctrl("g")).toMatchObject({ action: "togglePlanDetail", pending: false });
    expect(ctrl("v")).toMatchObject({ action: null });
    expect(ctrl("d")).toMatchObject({ action: null });
    expect(ctrl("k")).toMatchObject({ pending: true });
    expect(ctrl("e")).toMatchObject({ action: "toggleToolDetail" });
  });

  // A resolver only reports actions it was constructed with, so an action in
  // neither list is configurable but dead — the binding simply does nothing.
  it("routes every action to a resolver", async () => {
    const mod = await import("../config/keybindings.js");
    const routed = new Set([...mod.GLOBAL_ACTIONS, ...mod.PROMPT_ACTIONS]);

    for (const action of Object.keys(mod.DEFAULT_KEYBINDINGS)) {
      expect(routed.has(action as never), `"${action}" is not resolved by any consumer`).toBe(true);
    }
  });

  // /keys is built from this table, so a new action without an entry would be missing from it.
  it("describes and groups every action for /keys", async () => {
    const mod = await import("../config/keybindings.js");
    const listing = mod.formatKeybindings(mod.DEFAULT_KEYBINDINGS);

    for (const action of Object.keys(mod.DEFAULT_KEYBINDINGS)) {
      const info = mod.KEYBINDING_INFO[action as keyof typeof mod.KEYBINDING_INFO];
      expect(info, `"${action}" has no entry in KEYBINDING_INFO`).toBeDefined();
      expect(info.description.trim(), `"${action}" has no description`).not.toBe("");
      expect(mod.KEYBINDING_GROUPS, `"${action}" has no known group`).toContain(info.group);
      expect(listing).toMatch(new RegExp(`^ +${action} `, "m"));
    }
    expect(Object.keys(mod.KEYBINDING_INFO).sort()).toEqual(Object.keys(mod.DEFAULT_KEYBINDINGS).sort());
  });

  it("lets /keys read the keybinding files when the session supplies no bindings", async () => {
    readFile.mockResolvedValueOnce(JSON.stringify({ exit: "ctrl+x" }));
    const { keysCommand } = await import("../commands/keys.js");

    const result = await keysCommand.execute("exit", {} as never);
    if (result.type !== "message") throw new Error("expected message result");
    expect(result.text).toMatch(/^ +exit +Ctrl\+X +.* \(customized\)$/m);
  });

  // Every stroke belongs to at most one action, or a keypress would fire two.
  it("keeps the default bindings free of duplicate strokes", async () => {
    const mod = await import("../config/keybindings.js");
    const seen = new Map<string, string>();

    for (const [action, bindings] of Object.entries(mod.DEFAULT_KEYBINDINGS)) {
      for (const binding of bindings) {
        const owner = seen.get(binding);
        expect(owner, `"${binding}" is bound to both ${owner} and ${action}`).toBeUndefined();
        seen.set(binding, action);
      }
    }
  });

  it("resolves default scrollTop and scrollBottom shortcuts", async () => {
    const mod = await import("../config/keybindings.js");
    const bindings = await mod.loadKeybindings();
    const resolver = new mod.KeybindingResolver(bindings, mod.GLOBAL_ACTIONS);

    expect(resolver.feed("", { ...NO_KEY, upArrow: true, meta: true, shift: true })).toMatchObject({ action: "scrollTop" });
    expect(resolver.feed("", { ...NO_KEY, downArrow: true, meta: true, shift: true })).toMatchObject({ action: "scrollBottom" });
  });
});

/** A key event with nothing pressed, so each test only states the bits it cares about. */
const NO_KEY = {
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
  return: false, escape: false, ctrl: false, shift: false,
  tab: false, backspace: false, delete: false, meta: false,
  super: false,
};

describe("newline keybinding", () => {
  /** Feed one event through the resolver the input prompt uses. */
  async function resolveNewline(input: string, key: Partial<typeof NO_KEY>) {
    const mod = await import("../config/keybindings.js");
    const resolver = new mod.KeybindingResolver(mod.DEFAULT_KEYBINDINGS, ["newline", "submit"]);
    const normalized = mod.normalizeKeyEvent(input, { ...NO_KEY, ...key });
    return { ...resolver.feed(normalized.input, normalized.key), normalized };
  }

  // The regression this guards: Shift+Enter used to resolve to "enter" because the
  // legacy encoding drops the modifier, so it submitted instead of inserting.
  it("resolves shift+enter to newline", async () => {
    expect(await resolveNewline("", { return: true, shift: true })).toMatchObject({ action: "newline" });
  });

  it("still resolves a plain enter to submit", async () => {
    expect(await resolveNewline("", { return: true })).toMatchObject({ action: "submit" });
  });

  it("keeps meta+enter bound to newline for terminals without the protocol", async () => {
    expect(await resolveNewline("", { return: true, meta: true })).toMatchObject({ action: "newline" });
  });

  // Ctrl+J sends a bare linefeed on every terminal and platform, which Ink names
  // "enter" with no modifiers — it would otherwise be inserted as a raw byte.
  it("resolves a bare linefeed to newline as ctrl+j", async () => {
    const result = await resolveNewline("\n", {});
    expect(result.normalized).toMatchObject({ input: "j", key: expect.objectContaining({ ctrl: true }) });
    expect(result).toMatchObject({ action: "newline" });
  });

  // xterm and older iTerm2 send modifyOtherKeys=2 sequences that Ink does not
  // parse, so the escape sequence used to land in the prompt as literal text.
  it("decodes the xterm modifyOtherKeys form of shift+enter", async () => {
    const result = await resolveNewline("[27;2;13~", {});
    expect(result.normalized.input).toBe("");
    expect(result.normalized.key).toMatchObject({ return: true, shift: true, ctrl: false, meta: false });
    expect(result).toMatchObject({ action: "newline" });
  });

  it("decodes modifyOtherKeys sequences that still carry their escape prefix", async () => {
    const mod = await import("../config/keybindings.js");
    expect(mod.normalizeKeyEvent("\x1b[27;5;9~", NO_KEY).key).toMatchObject({ tab: true, ctrl: true });
    expect(mod.normalizeKeyEvent("\x1b[27;3;27~", NO_KEY).key).toMatchObject({ escape: true, meta: true });
    expect(mod.normalizeKeyEvent("\x1b[27;5;97~", NO_KEY)).toMatchObject({ input: "a", key: expect.objectContaining({ ctrl: true }) });
  });

  it("leaves ordinary input untouched", async () => {
    const mod = await import("../config/keybindings.js");
    expect(mod.normalizeKeyEvent("a", NO_KEY)).toEqual({ input: "a", key: NO_KEY });
    expect(mod.normalizeKeyEvent("\r", { ...NO_KEY, return: true })).toEqual({ input: "\r", key: { ...NO_KEY, return: true } });
  });

  it("only advertises newline bindings the terminal can send", async () => {
    const mod = await import("../config/keybindings.js");
    const withProtocol = mod.formatUsableKeybinding(mod.DEFAULT_KEYBINDINGS, "newline", true);
    const withoutProtocol = mod.formatUsableKeybinding(mod.DEFAULT_KEYBINDINGS, "newline", false);

    expect(withProtocol).toContain("Shift+");
    expect(withoutProtocol).not.toContain("Shift+");
    expect(withoutProtocol).toContain("Ctrl+J");
  });

  it("falls back to the full list rather than advertising nothing", async () => {
    const mod = await import("../config/keybindings.js");
    const bindings = { ...mod.DEFAULT_KEYBINDINGS, newline: ["shift+enter"] };
    expect(mod.formatUsableKeybinding(bindings, "newline", false)).toContain("Shift+");
  });

  it("treats only strokes the legacy encoding cannot carry as protocol-only", async () => {
    const mod = await import("../config/keybindings.js");
    expect(mod.requiresEnhancedKeyboard("shift+enter")).toBe(true);
    expect(mod.requiresEnhancedKeyboard("ctrl+enter")).toBe(true);
    expect(mod.requiresEnhancedKeyboard("meta+enter")).toBe(false);
    expect(mod.requiresEnhancedKeyboard("ctrl+j")).toBe(false);
    expect(mod.requiresEnhancedKeyboard("ctrl+k shift+enter")).toBe(true);
  });

  it("resolves togglePause from both ctrl+b and meta+p defaults", async () => {
    const mod = await import("../config/keybindings.js");
    const resolver = new mod.KeybindingResolver(mod.DEFAULT_KEYBINDINGS, mod.GLOBAL_ACTIONS);

    const ctrlB = resolver.feed("b", { ...NO_KEY, ctrl: true });
    expect(ctrlB).toMatchObject({ action: "togglePause" });

    const metaP = resolver.feed("p", { ...NO_KEY, meta: true });
    expect(metaP).toMatchObject({ action: "togglePause" });

    const formatted = mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "togglePause");
    expect(formatted).toContain("Ctrl+B");
    expect(formatted).toContain(process.platform === "darwin" ? "Option+P" : "Alt+P");
  });

  it("resolves undo/redo terminal sequences and omits Cmd hints for '-' and '_' on macOS", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    vi.resetModules();
    try {
      const mod = await import("../config/keybindings.js");
      mod.setKeyHintCapabilities({ enhancedKeyboard: true });

      expect(mod.DEFAULT_KEYBINDINGS.undo).toEqual(["ctrl+_", "ctrl+shift+-"]);
      expect(mod.DEFAULT_KEYBINDINGS.redo).toEqual(["ctrl+shift+_", "ctrl+y"]);

      const resolver = new mod.KeybindingResolver(mod.DEFAULT_KEYBINDINGS, mod.PROMPT_ACTIONS);
      const legacyUndo = mod.normalizeKeyEvent("\x1f", NO_KEY);
      expect(resolver.feed(legacyUndo.input, legacyUndo.key)).toMatchObject({ action: "undo" });
      expect(resolver.feed("-", { ...NO_KEY, ctrl: true, shift: true })).toMatchObject({ action: "undo" });
      expect(resolver.feed("-", { ...NO_KEY, ctrl: true })).toMatchObject({ action: null });
      expect(resolver.feed("y", { ...NO_KEY, ctrl: true })).toMatchObject({ action: "redo" });
      expect(resolver.feed("_", { ...NO_KEY, ctrl: true, shift: true })).toMatchObject({ action: "redo" });

      expect(mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "undo")).toBe("Ctrl+_ / Ctrl+Shift+-");
      expect(mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "redo")).toBe("Ctrl+Shift+_ / Ctrl+Y / Cmd+Y");
      expect(mod.formatKeyStroke("ctrl+-")).toBe("Ctrl+-");
      expect(mod.formatKeyStroke("ctrl+_")).toBe("Ctrl+_");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });
});
