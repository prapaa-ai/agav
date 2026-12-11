/**
 * One place that decides how a key is written anywhere in the UI.
 *
 * Every hint, footer, help text and message that names a key goes through
 * `formatKeys`, so the same key reads the same way everywhere and follows the
 * conventions of the platform the user is on:
 *
 *   - macOS writes keys the way its menus do: modifier symbols in Apple's order
 *     (⌃ ⌥ ⇧ ⌘), joined straight onto the key, e.g. ⌃C, ⇧⏎, ⌥S.
 *   - Windows and Linux spell modifiers out, as their own guidelines do, e.g.
 *     Ctrl+C, Shift+⏎, Alt+S.
 *
 * Arrows (↑ ↓ ← →) and Enter (⏎) are drawn as symbols on both. ⏎ and the
 * modifier symbols live in Unicode's Miscellaneous Technical block, which some
 * terminal fonts leave out, so terminals that cannot be trusted to draw them get
 * plain names instead (Ctrl+C, Return/Enter, Option/Alt). Esc, Tab and Space stay
 * as words everywhere: that is what is printed on the keycap, and their symbols
 * (⎋ ⇥ ␣) are neither widely recognised nor widely covered by fonts.
 *
 * Bindings use the same notation as keybindings.json: `+` joins the keys of one
 * stroke and a space separates the strokes of a chord ("ctrl+k ctrl+e").
 */

export interface KeyLabelStyle {
	/** Whose naming conventions to follow. */
	platform: "mac" | "pc";
	/** Draw ⏎ and the modifier symbols, or spell every key out. */
	glyphs: boolean;
}

const ENV_FLAG = "AGAV_KEY_GLYPHS";

/**
 * Whether the terminal can be trusted to draw ⏎ ⌃ ⌥ ⇧ ⌘.
 *
 * Only environments known to lack the glyphs fall back to words, because the
 * rest of the UI already relies on Unicode: the Linux virtual console (its VGA
 * font has arrows but none of these), dumb terminals, and the legacy Windows
 * console host, whose fonts have no fallback. Windows Terminal, VS Code,
 * ConEmu and mintty all render them.
 */
function terminalHasKeyGlyphs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
	const override = env[ENV_FLAG]?.trim().toLowerCase();
	if (override && ["0", "false", "off", "no"].includes(override)) return false;
	if (override && ["1", "true", "on", "yes"].includes(override)) return true;

	const term = env["TERM"] ?? "";
	if (term === "dumb" || term === "linux") return false;
	if (platform === "win32") {
		return Boolean(env["WT_SESSION"] || env["TERM_PROGRAM"] || env["ConEmuANSI"] === "ON" || term);
	}
	return true;
}

export function detectKeyLabelStyle(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): KeyLabelStyle {
	return { platform: platform === "darwin" ? "mac" : "pc", glyphs: terminalHasKeyGlyphs(env, platform) };
}

let override: Partial<KeyLabelStyle> | undefined;

/** The style in effect. Detection is a few environment reads, so it is not cached. */
export function getKeyLabelStyle(): KeyLabelStyle {
	const detected = detectKeyLabelStyle();
	return override ? { ...detected, ...override } : detected;
}

/** Pin parts of the style, or return to detection with no argument. Used by tests. */
export function setKeyLabelStyle(next?: Partial<KeyLabelStyle>): void {
	override = next;
}

/** Spellings accepted for each key, folded to the names keybindings.json uses. */
const ALIASES: Record<string, string> = {
	control: "ctrl",
	alt: "meta",
	option: "meta",
	opt: "meta",
	command: "cmd",
	super: "cmd",
	return: "enter",
	esc: "escape",
	del: "delete",
	pageup: "pgup",
	pagedown: "pgdn",
	arrowup: "up",
	arrowdown: "down",
	arrowleft: "left",
	arrowright: "right",
};

/** Modifier order: Apple's ⌃⌥⇧⌘ on macOS; Ctrl+Shift+Alt+Win as Windows and VS Code write it elsewhere. */
const MODIFIER_ORDER: Record<"mac" | "pc", string[]> = {
	mac: ["ctrl", "meta", "shift", "cmd"],
	pc: ["ctrl", "shift", "meta", "cmd"],
};

type Names = Record<string, string>;

const MODIFIERS: Record<"mac" | "pc", { glyph: Names; text: Names }> = {
	mac: {
		glyph: { ctrl: "⌃", meta: "⌥", shift: "⇧", cmd: "⌘" },
		text: { ctrl: "Ctrl", meta: "Option", shift: "Shift", cmd: "Cmd" },
	},
	pc: {
		glyph: { ctrl: "Ctrl", meta: "Alt", shift: "Shift", cmd: "Win" },
		text: { ctrl: "Ctrl", meta: "Alt", shift: "Shift", cmd: "Win" },
	},
};

const ARROWS: Names = { up: "↑", down: "↓", left: "←", right: "→" };

const KEYS: Record<"mac" | "pc", { glyph: Names; text: Names }> = {
	mac: {
		glyph: { enter: "⏎", backspace: "⌫", delete: "⌦" },
		text: { enter: "Return", backspace: "Delete", delete: "Fwd Del" },
	},
	pc: {
		glyph: { enter: "⏎", backspace: "Backspace", delete: "Del" },
		text: { enter: "Enter", backspace: "Backspace", delete: "Del" },
	},
};

/** Keys written the same way on every platform and in every style. */
const COMMON: Names = {
	escape: "Esc",
	tab: "Tab",
	space: "Space",
	home: "Home",
	end: "End",
	pgup: "PgUp",
	pgdn: "PgDn",
	click: "click",
	...ARROWS,
};

function keyName(key: string, current: KeyLabelStyle): string {
	const names = KEYS[current.platform][current.glyphs ? "glyph" : "text"];
	const name = names[key] ?? COMMON[key];
	if (name) return name;
	if (/^f\d{1,2}$/.test(key)) return key.toUpperCase();
	return key;
}

/** Format one stroke ("ctrl+shift+enter"). Bare letters keep their case: "y", "q". */
function formatStroke(stroke: string, current: KeyLabelStyle): string {
	// "+" is itself a key: a trailing "+" ("ctrl++") is the key, not a separator.
	const parts = stroke.toLowerCase().split(/\+(?!$)/).map((part) => ALIASES[part] ?? part);
	const key = parts[parts.length - 1]!;
	const modifiers = MODIFIER_ORDER[current.platform].filter((modifier) => parts.slice(0, -1).includes(modifier));
	// A modified letter is written in capitals, as on the keycap: ⌃C, Ctrl+C.
	const keyLabel = modifiers.length > 0 && key.length === 1 ? key.toUpperCase() : keyName(key, current);
	if (modifiers.length === 0) return keyLabel;

	const names = MODIFIERS[current.platform][current.glyphs ? "glyph" : "text"];
	const labels = modifiers.map((modifier) => names[modifier]!);
	if (current.platform === "mac" && current.glyphs) {
		// Apple writes mouse gestures as "⌘-click" and every key flush: ⌘K.
		return labels.join("") + (key === "click" ? "-" : "") + keyLabel;
	}
	return [...labels, keyLabel].join("+");
}

/**
 * Format a binding for display: a stroke ("ctrl+c"), a chord ("ctrl+k ctrl+e"),
 * or a bare key ("enter", "y"). Accepts the usual aliases (cmd, option, alt,
 * return, esc). The original case of a bare key is kept, so a lowercase letter
 * reads as the letter to type.
 */
export function formatKeys(binding: string, current: KeyLabelStyle = getKeyLabelStyle()): string {
	return binding.trim().split(/\s+/).map((stroke) => {
		// Keep the caller's case for a bare letter: "q quit" is lowercase q.
		if (stroke.length === 1) return stroke;
		return formatStroke(stroke, current);
	}).join(" ");
}

/**
 * Format alternative keys for one action: "n/Esc", "⏎/i". A run of bare arrows
 * reads as a group, ↑↓ rather than ↑/↓.
 */
export function formatKeyChoices(bindings: readonly string[], current: KeyLabelStyle = getKeyLabelStyle()): string {
	let out = "";
	bindings.forEach((binding, i) => {
		const label = formatKeys(binding, current);
		const previous = bindings[i - 1];
		const bothArrows = previous !== undefined && ARROWS[binding.trim().toLowerCase()] && ARROWS[previous.trim().toLowerCase()];
		out += i === 0 || bothArrows ? label : `/${label}`;
	});
	return out;
}

/** The standard hint: the key, a space, then what it does — "⏎ Save", "Ctrl+C cancel". */
export function keyHint(keys: string | readonly string[], action: string, current: KeyLabelStyle = getKeyLabelStyle()): string {
	const label = typeof keys === "string" ? formatKeys(keys, current) : formatKeyChoices(keys, current);
	return `${label} ${action}`;
}

/** The standard separator between hints in one footer line. */
export const HINT_SEPARATOR = " · ";

/** Join hints into one footer line, skipping the ones that do not apply. */
export function joinHints(hints: ReadonlyArray<string | false | null | undefined>): string {
	return hints.filter((hint): hint is string => typeof hint === "string" && hint !== "").join(HINT_SEPARATOR);
}
