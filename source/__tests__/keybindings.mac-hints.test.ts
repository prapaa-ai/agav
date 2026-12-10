import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// On macOS, a terminal that reports Cmd (Kitty keyboard protocol) lets Cmd press
// any Ctrl shortcut, so hints offer both forms there, except for the Cmd
// shortcuts macOS apps keep for themselves.

const originalPlatform = process.platform;

async function load(platform: NodeJS.Platform, enhancedKeyboard: boolean, glyphs = true) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  vi.resetModules();
  const mod = await import("../config/keybindings.js");
  mod.setKeyHintCapabilities({ enhancedKeyboard });
  // The platform comes from process.platform above; pin only whether the
  // terminal draws key symbols, which otherwise depends on where tests run.
  (await import("../utils/key-labels.js")).setKeyLabelStyle({ glyphs });
  return mod;
}

beforeEach(() => vi.resetModules());
afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

describe("macOS Cmd in shortcut hints", () => {
  it("shows Ctrl and Cmd on macOS when the terminal reports Cmd", async () => {
    const mod = await load("darwin", true);
    const bindings = mod.DEFAULT_KEYBINDINGS;
    expect(mod.formatKeybinding(bindings, "toggleThinking")).toBe("⌃T / ⌘T");
    expect(mod.formatKeybinding(bindings, "toggleToolDetail")).toBe("⌃K ⌃E / ⌘K ⌘E");
    // Bindings without Ctrl are unchanged, and keep the macOS symbols.
    expect(mod.formatKeybinding(bindings, "togglePause")).toBe("⌃B / ⌘B / ⌥P");
    expect(mod.formatKeybinding(bindings, "submit")).toBe("⏎");
    expect(mod.formatKeybinding(bindings, "scrollTop")).toBe("⌥⇧↑");
    expect(mod.formatKeyStroke("ctrl+o")).toBe("⌃O / ⌘O");
  });

  it("never offers Cmd for shortcuts macOS apps keep, such as Cmd+Q", async () => {
    const mod = await load("darwin", true);
    const bindings = mod.DEFAULT_KEYBINDINGS;
    expect(mod.formatKeybinding(bindings, "exit")).toBe("⌃Q");
    expect(mod.formatKeybinding(bindings, "interrupt")).toBe("⌃C");
    expect(mod.formatKeybinding(bindings, "deleteWordBackward")).toBe("⌃W");
    expect(mod.formatKeyStroke("ctrl+q")).toBe("⌃Q");
    // A chord with a reserved stroke gets no Cmd form either.
    expect(mod.formatKeybinding({ ...bindings, exit: ["ctrl+k ctrl+q"] }, "exit")).toBe("⌃K ⌃Q");
  });

  it("shows only Ctrl when Cmd cannot reach Agav", async () => {
    // macOS without the protocol (e.g. Terminal.app): Cmd never arrives.
    const legacyMac = await load("darwin", false);
    expect(legacyMac.formatKeybinding(legacyMac.DEFAULT_KEYBINDINGS, "toggleThinking")).toBe("⌃T");
    expect(legacyMac.formatKeyStroke("ctrl+o")).toBe("⌃O");
    // Other platforms never offer Cmd, even with the protocol, and spell modifiers out.
    const linux = await load("linux", true);
    expect(linux.formatKeybinding(linux.DEFAULT_KEYBINDINGS, "toggleThinking")).toBe("Ctrl+T");
    expect(linux.formatKeybinding(linux.DEFAULT_KEYBINDINGS, "togglePause")).toBe("Ctrl+B / Alt+P");
    expect(linux.formatKeybinding(linux.DEFAULT_KEYBINDINGS, "newline")).toBe("Shift+⏎ / Alt+⏎ / Ctrl+J");
    expect(linux.formatKeybinding(linux.DEFAULT_KEYBINDINGS, "scrollTop")).toBe("Shift+Alt+↑");
  });

  it("spells Ctrl and Cmd out where the terminal cannot draw key symbols", async () => {
    const mod = await load("darwin", true, false);
    expect(mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "toggleThinking")).toBe("Ctrl+T / Cmd+T");
    expect(mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "togglePause")).toBe("Ctrl+B / Cmd+B / Option+P");
    expect(mod.formatKeybinding(mod.DEFAULT_KEYBINDINGS, "submit")).toBe("Return");
    const windows = await load("win32", true, false);
    expect(windows.formatKeybinding(windows.DEFAULT_KEYBINDINGS, "newline")).toBe("Shift+Enter / Alt+Enter / Ctrl+J");
  });

  it("matches the Cmd form it advertises", async () => {
    const mod = await load("darwin", true);
    const resolver = new mod.KeybindingResolver(mod.DEFAULT_KEYBINDINGS, ["toggleThinking"]);
    const noKey = { upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, return: false, escape: false, ctrl: false, shift: false, tab: false, backspace: false, delete: false, meta: false, super: false };
    expect(resolver.feed("t", { ...noKey, super: true })).toMatchObject({ action: "toggleThinking" });
  });
});
