import { afterEach, describe, expect, it } from "vitest";
import {
	detectKeyLabelStyle,
	formatKeyChoices,
	formatKeys,
	getKeyLabelStyle,
	joinHints,
	keyHint,
	setKeyLabelStyle,
	type KeyLabelStyle,
} from "../utils/key-labels.js";

// Every key named in the UI goes through these helpers, so a key reads the same
// everywhere and follows the platform's own conventions.

const MAC: KeyLabelStyle = { platform: "mac", glyphs: true };
const MAC_TEXT: KeyLabelStyle = { platform: "mac", glyphs: false };
const PC: KeyLabelStyle = { platform: "pc", glyphs: true };
const PC_TEXT: KeyLabelStyle = { platform: "pc", glyphs: false };

afterEach(() => setKeyLabelStyle());

describe("formatKeys", () => {
	it("writes macOS keys as menu symbols joined straight onto the key", () => {
		expect(formatKeys("ctrl+c", MAC)).toBe("⌃C");
		expect(formatKeys("shift+enter", MAC)).toBe("⇧⏎");
		expect(formatKeys("meta+s", MAC)).toBe("⌥S");
		expect(formatKeys("cmd+k", MAC)).toBe("⌘K");
		expect(formatKeys("enter", MAC)).toBe("⏎");
		expect(formatKeys("backspace", MAC)).toBe("⌫");
	});

	it("orders macOS modifiers as Apple does (⌃⌥⇧⌘), whatever order they are written in", () => {
		expect(formatKeys("shift+meta+up", MAC)).toBe("⌥⇧↑");
		expect(formatKeys("cmd+shift+ctrl+p", MAC)).toBe("⌃⇧⌘P");
	});

	it("spells modifiers out on Windows and Linux but still draws Enter and arrows", () => {
		expect(formatKeys("ctrl+c", PC)).toBe("Ctrl+C");
		expect(formatKeys("shift+enter", PC)).toBe("Shift+⏎");
		expect(formatKeys("meta+enter", PC)).toBe("Alt+⏎");
		expect(formatKeys("shift+meta+up", PC)).toBe("Shift+Alt+↑");
		expect(formatKeys("backspace", PC)).toBe("Backspace");
	});

	it("falls back to plain names where the terminal cannot draw the symbols", () => {
		expect(formatKeys("shift+enter", MAC_TEXT)).toBe("Shift+Return");
		expect(formatKeys("meta+s", MAC_TEXT)).toBe("Option+S");
		expect(formatKeys("shift+enter", PC_TEXT)).toBe("Shift+Enter");
		expect(formatKeys("meta+s", PC_TEXT)).toBe("Alt+S");
	});

	it("keeps Esc, Tab and Space as words in every style", () => {
		for (const style of [MAC, MAC_TEXT, PC, PC_TEXT]) {
			expect(formatKeys("escape", style)).toBe("Esc");
			expect(formatKeys("tab", style)).toBe("Tab");
			expect(formatKeys("space", style)).toBe("Space");
		}
	});

	it("formats chords stroke by stroke", () => {
		expect(formatKeys("ctrl+k ctrl+e", MAC)).toBe("⌃K ⌃E");
		expect(formatKeys("ctrl+k ctrl+e", PC)).toBe("Ctrl+K Ctrl+E");
	});

	it("accepts the usual aliases for each key", () => {
		expect(formatKeys("Control+Return", MAC)).toBe("⌃⏎");
		expect(formatKeys("option+esc", MAC)).toBe("⌥Esc");
		expect(formatKeys("alt+s", PC)).toBe("Alt+S");
		expect(formatKeys("command+v", MAC)).toBe("⌘V");
	});

	it("keeps the case of a bare letter, so it reads as the letter to type", () => {
		expect(formatKeys("y", MAC)).toBe("y");
		expect(formatKeys("D", PC)).toBe("D");
		expect(formatKeys("/", PC)).toBe("/");
	});

	it("writes mouse gestures as each platform does", () => {
		expect(formatKeys("cmd+click", MAC)).toBe("⌘-click");
		expect(formatKeys("ctrl+click", PC)).toBe("Ctrl+click");
	});

	it("handles + as a key", () => {
		expect(formatKeys("ctrl++", PC)).toBe("Ctrl++");
		expect(formatKeys("ctrl++", MAC)).toBe("⌃+");
	});

	it("draws only single-cell symbols, so hint widths stay predictable", async () => {
		const { default: stringWidth } = await import("string-width");
		for (const key of ["ctrl", "meta", "shift", "cmd"].map((m) => `${m}+enter`)) {
			const label = formatKeys(key, MAC);
			expect(stringWidth(label)).toBe([...label].length);
		}
	});
});

describe("formatKeyChoices and keyHint", () => {
	it("joins alternatives with a slash and groups bare arrows", () => {
		expect(formatKeyChoices(["n", "escape"], PC)).toBe("n/Esc");
		expect(formatKeyChoices(["up", "down"], PC)).toBe("↑↓");
		expect(formatKeyChoices(["tab", "up", "down"], MAC)).toBe("Tab/↑↓");
		expect(formatKeyChoices(["enter", "i"], MAC)).toBe("⏎/i");
		expect(formatKeyChoices(["shift+up", "shift+down"], MAC)).toBe("⇧↑/⇧↓");
	});

	it("writes a hint as the key, a space, then the action", () => {
		expect(keyHint("enter", "Save", MAC)).toBe("⏎ Save");
		expect(keyHint(["b", "escape"], "Back", PC)).toBe("b/Esc Back");
	});

	it("joins hints with the standard separator and skips ones that do not apply", () => {
		expect(joinHints(["a", false, undefined, null, "", "b"])).toBe("a · b");
	});
});

describe("style detection", () => {
	it("follows macOS conventions only on macOS", () => {
		expect(detectKeyLabelStyle({}, "darwin").platform).toBe("mac");
		expect(detectKeyLabelStyle({}, "linux").platform).toBe("pc");
		expect(detectKeyLabelStyle({ WT_SESSION: "1" }, "win32").platform).toBe("pc");
	});

	it("draws symbols in capable terminals", () => {
		expect(detectKeyLabelStyle({ TERM: "xterm-256color" }, "darwin").glyphs).toBe(true);
		expect(detectKeyLabelStyle({ TERM: "xterm-256color" }, "linux").glyphs).toBe(true);
		expect(detectKeyLabelStyle({ WT_SESSION: "abc" }, "win32").glyphs).toBe(true);
		expect(detectKeyLabelStyle({ TERM_PROGRAM: "vscode" }, "win32").glyphs).toBe(true);
	});

	it("spells keys out where the font is known to lack the symbols", () => {
		expect(detectKeyLabelStyle({ TERM: "linux" }, "linux").glyphs).toBe(false);
		expect(detectKeyLabelStyle({ TERM: "dumb" }, "darwin").glyphs).toBe(false);
		// The legacy Windows console host sets none of these.
		expect(detectKeyLabelStyle({}, "win32").glyphs).toBe(false);
	});

	it("lets AGAV_KEY_GLYPHS force either choice", () => {
		expect(detectKeyLabelStyle({ AGAV_KEY_GLYPHS: "0" }, "darwin").glyphs).toBe(false);
		expect(detectKeyLabelStyle({ AGAV_KEY_GLYPHS: "off", WT_SESSION: "1" }, "win32").glyphs).toBe(false);
		expect(detectKeyLabelStyle({ AGAV_KEY_GLYPHS: "1" }, "win32").glyphs).toBe(true);
		expect(detectKeyLabelStyle({ AGAV_KEY_GLYPHS: "yes", TERM: "linux" }, "linux").glyphs).toBe(true);
		// Anything unrecognised leaves detection in charge.
		expect(detectKeyLabelStyle({ AGAV_KEY_GLYPHS: "maybe", TERM: "linux" }, "linux").glyphs).toBe(false);
	});

	it("can be pinned for a test and restored", () => {
		setKeyLabelStyle(PC_TEXT);
		expect(getKeyLabelStyle()).toEqual(PC_TEXT);
		expect(formatKeys("enter")).toBe("Enter");
		setKeyLabelStyle({ platform: "mac", glyphs: true });
		expect(formatKeys("enter")).toBe("⏎");
		setKeyLabelStyle();
		expect(getKeyLabelStyle()).toEqual(detectKeyLabelStyle());
	});
});
