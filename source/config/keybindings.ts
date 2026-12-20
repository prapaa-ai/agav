import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { formatKeys } from "../utils/key-labels.js";
import { agavHomePath } from "../utils/shell-hints.js";

export type KeybindingAction =
  | "detachSession"
  | "cancel"
  | "toggleToolDetail"
  | "togglePlanDetail"
  | "toggleThinking"
  | "togglePause"
  | "newline"
  | "submit"
  | "historyUp"
  | "historyDown"
  | "interrupt"
  | "clearInput"
  | "deleteWordBackward"
  | "undo"
  | "redo"
  | "editLastPrompt"
  | "editExternal"
  | "retryLastTurn"
  | "openCommandPalette"
  | "showKeybindings"
  | "clearScreen"
  | "suspend"
  | "scrollUp"
  | "scrollDown"
  | "scrollTop"
  | "scrollBottom"
  | "findInTranscript"
  | "exit";

export type Keybindings = Record<KeybindingAction, string[]>;

const ACTIONS: KeybindingAction[] = [
  "detachSession",
  "cancel",
  "toggleToolDetail",
  "togglePlanDetail",
  "toggleThinking",
  "togglePause",
  "newline",
  "submit",
  "historyUp",
  "historyDown",
  "interrupt",
  "clearInput",
  "deleteWordBackward",
  "undo",
  "redo",
  "editLastPrompt",
  "editExternal",
  "retryLastTurn",
  "openCommandPalette",
  "showKeybindings",
  "clearScreen",
  "suspend",
  "scrollUp",
  "scrollDown",
  "scrollTop",
  "scrollBottom",
  "findInTranscript",
  "exit",
];

/**
 * Which consumer resolves which action. A resolver only reports actions it was
 * constructed with, so an action missing from both lists is bound in config yet
 * dead at the keyboard. Keep them exhaustive over `ACTIONS` — a test enforces it.
 */
export const GLOBAL_ACTIONS: KeybindingAction[] = [
  "detachSession",
  "cancel", "interrupt", "toggleToolDetail", "togglePlanDetail",
  "toggleThinking", "togglePause", "retryLastTurn", "showKeybindings", "clearScreen",
  "suspend", "scrollUp", "scrollDown", "scrollTop", "scrollBottom", "findInTranscript", "exit",
];

export const PROMPT_ACTIONS: KeybindingAction[] = [
  "cancel", "newline", "submit", "historyUp", "historyDown", "clearInput",
  "deleteWordBackward", "undo", "redo", "editLastPrompt", "editExternal", "openCommandPalette",
];

/**
 * Session controls that must stay reachable: they can be rebound, but an empty
 * array does not unbind them, or a config typo could leave no way to send a
 * prompt, stop a turn or leave.
 */
export const REQUIRED_ACTIONS: KeybindingAction[] = ["submit", "cancel", "interrupt", "exit"];

export const DEFAULT_KEYBINDINGS: Keybindings = {
  detachSession: ["ctrl+d"],
  cancel: ["escape"],
  toggleToolDetail: ["ctrl+k ctrl+e"],
  // Modified rather than a bare "v": the prompt keeps focus while the agent
  // works, so an unmodified letter is typed into it instead of reaching a
  // shortcut. Ctrl+G because Ctrl+V is the clipboard-image paste.
  togglePlanDetail: ["ctrl+g"],
  toggleThinking: ["ctrl+t"],
  togglePause: ["ctrl+b", "meta+p"],
  // Shift+Enter only survives an enhanced keyboard protocol; the other two are
  // the fallbacks every terminal can send. See normalizeKeyEvent below.
  newline: ["shift+enter", "meta+enter", "ctrl+j"],
  submit: ["enter"],
  historyUp: ["up"],
  historyDown: ["down"],
  interrupt: ["ctrl+c"],
  clearInput: ["ctrl+u"],
  deleteWordBackward: ["ctrl+w"],
  undo: ["ctrl+_", "ctrl+shift+-"],
  redo: ["ctrl+shift+_", "ctrl+y"],
  editLastPrompt:  ["ctrl+p"],
  // Readline's edit-and-execute chord, minus the execute: the draft comes back
  // to the composer for review instead of being sent.
  editExternal: ["ctrl+x ctrl+e"],
  retryLastTurn: ["ctrl+r"],
  openCommandPalette: ["ctrl+k ctrl+p"],
  showKeybindings: ["ctrl+k ctrl+s"],
  clearScreen: ["ctrl+l"],
  suspend: ["ctrl+z"],
  scrollUp: ["ctrl+up", "shift+up"],
  scrollDown: ["ctrl+down", "shift+down"],
  scrollTop: ["meta+shift+up"],
  scrollBottom: ["meta+shift+down"],
  findInTranscript: ["ctrl+f"],
  exit: ["ctrl+q"],
};

export const KEYBINDING_GROUPS = ["Composer", "Transcript and scrolling", "Turn control", "Panels"] as const;

export type KeybindingGroup = (typeof KEYBINDING_GROUPS)[number];

/** What `/keys` shows for each action. A test keeps it exhaustive over `ACTIONS`. */
export const KEYBINDING_INFO: Record<KeybindingAction, { group: KeybindingGroup; description: string }> = {
  submit: { group: "Composer", description: "Send the prompt" },
  newline: { group: "Composer", description: "Insert a line break" },
  historyUp: { group: "Composer", description: "Recall the previous prompt" },
  historyDown: { group: "Composer", description: "Recall the next prompt" },
  clearInput: { group: "Composer", description: "Clear the prompt" },
  deleteWordBackward: { group: "Composer", description: "Delete the previous word" },
  undo: { group: "Composer", description: "Undo the last edit" },
  redo: { group: "Composer", description: "Redo the last undone edit" },
  editLastPrompt: { group: "Composer", description: "Edit the last prompt" },
  editExternal: { group: "Composer", description: "Edit in $VISUAL or $EDITOR" },
  openCommandPalette: { group: "Composer", description: "Open the command palette" },
  scrollUp: { group: "Transcript and scrolling", description: "Scroll the transcript up" },
  scrollDown: { group: "Transcript and scrolling", description: "Scroll the transcript down" },
  scrollTop: { group: "Transcript and scrolling", description: "Jump to the transcript top" },
  scrollBottom: { group: "Transcript and scrolling", description: "Jump to the transcript bottom" },
  findInTranscript: { group: "Transcript and scrolling", description: "Find in the transcript" },
  clearScreen: { group: "Transcript and scrolling", description: "Clear the screen" },
  cancel: { group: "Turn control", description: "Cancel or dismiss the active UI" },
  interrupt: { group: "Turn control", description: "Exit, or copy the selection" },
  togglePause: { group: "Turn control", description: "Pause or resume generation" },
  retryLastTurn: { group: "Turn control", description: "Retry the last turn" },
  detachSession: { group: "Turn control", description: "Detach a worker-owned session" },
  suspend: { group: "Turn control", description: "Suspend Agav to the shell" },
  exit: { group: "Turn control", description: "Open queue, or exit while idle" },
  toggleToolDetail: { group: "Panels", description: "Expand tool output details" },
  togglePlanDetail: { group: "Panels", description: "Show the full plan" },
  toggleThinking: { group: "Panels", description: "Show or hide thinking text" },
  showKeybindings: { group: "Panels", description: "Show this list" },
};

const KEYBINDINGS_PATH = join(homedir(), ".agav", "keybindings.json");

function normalizeBinding(binding: string): string {
  return binding
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((stroke) => {
      const parts = stroke
        .split("+")
        .map((part) => ({ esc: "escape", return: "enter", cmd: "meta" })[part] ?? part);
      const modifiers = ["ctrl", "meta", "shift"].filter((modifier) => parts.includes(modifier));
      return [...modifiers, ...parts.filter((part) => !modifiers.includes(part))].join("+");
    })
    .join(" ");
}

async function loadKeybindingFile(path: string): Promise<Partial<Keybindings>> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
    const bindings: Partial<Keybindings> = {};
    for (const action of ACTIONS) {
      const configured = parsed[action];
      // An explicit empty array unbinds an optional action. Checked on the raw
      // value so an array of invalid entries is still ignored, not read as empty.
      if (Array.isArray(configured) && configured.length === 0) {
        if (!REQUIRED_ACTIONS.includes(action)) bindings[action] = [];
        continue;
      }
      const values = typeof configured === "string"
        ? [configured]
        : Array.isArray(configured) && configured.every((value) => typeof value === "string")
          ? configured
          : null;
      const normalized = values?.map(normalizeBinding).filter(Boolean);
      if (normalized?.length) bindings[action] = normalized;
    }
    return bindings;
  } catch {
    return {};
  }
}

export async function loadKeybindings(): Promise<Keybindings> {
  const defaults: Keybindings = Object.fromEntries(
    ACTIONS.map((action) => [action, DEFAULT_KEYBINDINGS[action].map(normalizeBinding)]),
  ) as Keybindings;
  const globalBindings = await loadKeybindingFile(KEYBINDINGS_PATH);
  const projectBindings = await loadKeybindingFile(join(process.cwd(), ".agav", "keybindings.json"));

  return { ...defaults, ...globalBindings, ...projectBindings };
}

interface InkKey {
  upArrow: boolean;
  downArrow: boolean;
  leftArrow: boolean;
  rightArrow: boolean;
  return: boolean;
  escape: boolean;
  ctrl: boolean;
  shift: boolean;
  tab: boolean;
  backspace: boolean;
  delete: boolean;
  meta: boolean;
  super: boolean;
}

/** `CSI 27 ; modifiers ; codepoint ~` — xterm's `modifyOtherKeys=2` encoding. */
const XTERM_OTHER_KEY_RE = /^\x1b?\[27;(\d+);(\d+)~$/;

/**
 * Mouse reports leak in when the terminal (or a multiplexer above it) has mouse
 * tracking on. Ink cannot parse them, so they would land in the prompt as text.
 *
 * The leading ESC is optional for the same reason it is on `XTERM_OTHER_KEY_RE`:
 * Ink strips one ESC off the front of a chunk it could not resolve, so the first
 * report in a chunk arrives without it while any that follow keep theirs.
 *
 *   - SGR (1006): `CSI < Cb ; Cx ; Cy M|m`
 *   - Legacy (1000): `CSI M` followed by three encoded bytes
 */
const SGR_MOUSE_RE = /^\x1b?\[<\d+;\d+;\d+[Mm]/;
const LEGACY_MOUSE_RE = /^\x1b?\[M[\s\S]{3}/;

/**
 * Drop every mouse report at the head of `input` and return what is left.
 *
 * Wheel reports are deliberately *not* turned into arrow keys. Ink renders to
 * the normal buffer, so the terminal's own scrollback already handles the
 * wheel; synthesising arrows would instead cycle the prompt history on scroll,
 * which is the bug this filter exists to stop.
 */
function stripMouseReports(input: string): string {
  let rest = input;
  for (;;) {
    const match = SGR_MOUSE_RE.exec(rest) ?? LEGACY_MOUSE_RE.exec(rest);
    if (!match) return rest;
    rest = rest.slice(match[0].length);
  }
}

/** Overlay `patch` on an Ink key event without losing fields Ink adds beyond InkKey. */
function patchKey<K extends InkKey>(key: K, patch: Partial<InkKey>): K {
  return { ...key, ...patch } as K;
}

/**
 * Fold terminal-specific encodings of a key into the shape Ink reports for its
 * Kitty-protocol equivalent, so a binding resolves the same way everywhere.
 *
 * Ink negotiates the Kitty protocol and parses CSI-u, which covers the modern
 * terminals. Two encodings fall outside that and reach us raw:
 *
 *   - Linefeed (`\n`). Ctrl+J sends it on every terminal and every platform, and
 *     several terminals send it for Ctrl+Enter. Ink names it `enter` rather than
 *     `return`, so no key flag and no modifier is set and the byte would be
 *     inserted as text. Reported as Ctrl+J, the stroke that produces it.
 *   - xterm's `modifyOtherKeys=2` form, used by xterm and older iTerm2 builds.
 *     Ink does not parse it at all, so the escape sequence leaked into the prompt
 *     as literal text.
 */
export function normalizeKeyEvent<K extends InkKey>(input: string, key: K): { input: string; key: K } {
  if (input === "\n") return { input: "j", key: patchKey(key, { ctrl: true }) };
  // Legacy terminals encode Ctrl+_ (and Ctrl+/) as ASCII 0x1f with no modifiers.
  if (input === "\x1f") return { input: "_", key: patchKey(key, { ctrl: true }) };

  const withoutMouse = stripMouseReports(input);
  if (withoutMouse !== input) return { input: withoutMouse, key };

  const otherKey = XTERM_OTHER_KEY_RE.exec(input);
  if (!otherKey) return { input, key };

  // The protocol sends modifiers biased by one; bits are shift/alt/ctrl.
  const modifiers = Math.max(0, Number(otherKey[1]) - 1);
  const codepoint = Number(otherKey[2]);
  const decoded: Partial<InkKey> = {
    shift: (modifiers & 1) !== 0,
    meta: (modifiers & 2) !== 0,
    ctrl: (modifiers & 4) !== 0,
  };

  if (codepoint === 13) return { input: "", key: patchKey(key, { ...decoded, return: true }) };
  if (codepoint === 9) return { input: "", key: patchKey(key, { ...decoded, tab: true }) };
  if (codepoint === 27) return { input: "", key: patchKey(key, { ...decoded, escape: true }) };
  if (codepoint === 127 || codepoint === 8) return { input: "", key: patchKey(key, { ...decoded, backspace: true }) };
  // Anything else is a printable key carrying modifiers. Drop it when the
  // codepoint is out of range rather than letting fromCodePoint throw.
  if (!Number.isInteger(codepoint) || codepoint < 32 || codepoint > 0x10_ffff) {
    return { input: "", key: patchKey(key, decoded) };
  }
  return { input: String.fromCodePoint(codepoint), key: patchKey(key, decoded) };
}

/**
 * Strokes the legacy terminal encoding cannot represent: it folds Shift+Enter and
 * Ctrl+Enter into the same bare `\r` a plain Enter sends, so the modifier is
 * unrecoverable. They only arrive when an enhanced keyboard protocol is active.
 */
const ENHANCED_ONLY_STROKES = new Set(["shift+enter", "ctrl+enter", "ctrl+shift+enter", "shift+escape", "ctrl+escape"]);

export function requiresEnhancedKeyboard(binding: string): boolean {
  return binding.split(" ").some((stroke) => ENHANCED_ONLY_STROKES.has(stroke));
}

function eventStroke(input: string, key: InkKey): string | null {
  let name: string | null = null;
  if (key.return) name = "enter";
  else if (key.escape) name = "escape";
  else if (key.tab) name = "tab";
  else if (key.upArrow) name = "up";
  else if (key.downArrow) name = "down";
  else if (key.leftArrow) name = "left";
  else if (key.rightArrow) name = "right";
  else if (key.backspace) name = "backspace";
  else if (key.delete) name = "delete";
  else if (input.length === 1) name = input.toLowerCase();
  if (!name) return null;

  const modifiers: string[] = [];
  if (key.ctrl || (key.super && process.platform === "darwin")) modifiers.push("ctrl");
  if (key.meta) modifiers.push("meta");
  if (key.shift) modifiers.push("shift");
  return [...modifiers, name].join("+");
}

export class KeybindingResolver {
  private sequence: string[] = [];
  private lastStrokeAt = 0;

  constructor(
    private readonly bindings: Keybindings,
    private readonly actions: KeybindingAction[],
  ) {}

  feed(input: string, key: InkKey): { action: KeybindingAction | null; actions: KeybindingAction[]; pending: boolean } {
    const stroke = eventStroke(input, key);
    if (!stroke) return { action: null, actions: [], pending: false };
    if (Date.now() - this.lastStrokeAt > 1000) this.sequence = [];
    this.lastStrokeAt = Date.now();

    const resolve = (sequence: string[]) => {
      const candidate = sequence.join(" ");
      const actions = this.actions.filter((name) => this.bindings[name].includes(candidate));
      const pending = this.actions.some((name) =>
        this.bindings[name].some((binding) => binding.startsWith(candidate + " ")),
      );
      return { action: actions[0] ?? null, actions, pending };
    };

    this.sequence.push(stroke);
    let result = resolve(this.sequence);
    if (!result.action && !result.pending && this.sequence.length > 1) {
      this.sequence = [stroke];
      result = resolve(this.sequence);
    }
    if (result.action || !result.pending) this.sequence = [];
    return result;
  }
}

/**
 * Whether hints should also offer Cmd for Ctrl shortcuts. On macOS, a terminal
 * that speaks the enhanced (kitty) keyboard protocol reports Cmd, and
 * eventStroke treats Cmd as Ctrl there, so both keys work. Which one reaches
 * Agav depends on the host app: VS Code and Cursor, for example, keep many Ctrl
 * shortcuts for themselves. Without the protocol Cmd never reaches Agav.
 */
let offerCmdForCtrl = false;

/** Record what the terminal can deliver; called once at startup after detection. */
export function setKeyHintCapabilities({ enhancedKeyboard }: { enhancedKeyboard: boolean }): void {
  offerCmdForCtrl = process.platform === "darwin" && enhancedKeyboard;
}

/**
 * Cmd shortcuts macOS apps keep for themselves (quit, close, copy, paste, ...).
 * Pressing Cmd+Q for Agav's Ctrl+Q would quit the terminal, so these are never
 * offered as Cmd.
 */
const MAC_RESERVED_CMD_KEYS = new Set(["q", "w", "c", "v", "x", "z", "a", "h", "m", "tab", "space", "-", "_"]);

/**
 * Format one configured stroke. A bare letter binding is still a key name here
 * ("q" binds the Q key), so it is shown as on the keycap.
 */
function formatStroke(stroke: string): string {
  return stroke.length === 1 ? stroke.toUpperCase() : formatKeys(stroke);
}

/** The display forms of one binding: the Ctrl form, plus a Cmd form where macOS can deliver it. */
function formatBinding(binding: string): string[] {
  const strokes = binding.split(" ");
  const ctrlForm = strokes.map(formatStroke).join(" ");
  const usesCtrl = strokes.some((stroke) => stroke.split("+").includes("ctrl"));
  const reserved = strokes.some((stroke) => {
    const parts = stroke.split("+");
    return parts.includes("ctrl") && MAC_RESERVED_CMD_KEYS.has(parts[parts.length - 1]!);
  });
  if (!offerCmdForCtrl || !usesCtrl || reserved) return [ctrlForm];
  const cmdForm = strokes
    .map((stroke) => formatStroke(stroke.split("+").map((part) => (part === "ctrl" ? "cmd" : part)).join("+")))
    .join(" ");
  return [ctrlForm, cmdForm];
}

/**
 * Format one key stroke or chord that is not a configurable action (for example
 * "ctrl+o"), with the same platform rules as formatKeybinding.
 */
export function formatKeyStroke(binding: string): string {
  return formatBinding(binding).join(" / ");
}

/** Returns "" for an unbound action, so callers can leave its hint out. */
export function formatKeybinding(bindings: Keybindings, action: KeybindingAction): string {
  return bindings[action].flatMap(formatBinding).join(" / ");
}

/**
 * Format only the bindings for `action` this terminal can actually deliver, so a
 * hint never advertises a key the terminal folds into something else. Falls back
 * to the full list when every binding needs the protocol — a hint that cannot be
 * followed still beats no hint at all.
 */
export function formatUsableKeybinding(
  bindings: Keybindings,
  action: KeybindingAction,
  enhancedKeyboard: boolean,
): string {
  if (enhancedKeyboard) return formatKeybinding(bindings, action);
  const usable = bindings[action].filter((binding) => !requiresEnhancedKeyboard(binding));
  if (usable.length === 0) return formatKeybinding(bindings, action);
  return formatKeybinding({ ...bindings, [action]: usable }, action);
}

/**
 * The `/keys` view: every action by group, with its keys and what it does.
 * `filter` keeps the actions whose name, description or keys contain it.
 */
export function formatKeybindings(bindings: Keybindings, filter = ""): string {
  const needle = filter.trim().toLowerCase();
  const rows = (Object.keys(KEYBINDING_INFO) as KeybindingAction[]).map((action) => {
    const keys = bindings[action].map((binding) => formatBinding(binding).join(" / ")).join(", ") || "unbound";
    return {
      action,
      keys,
      ...KEYBINDING_INFO[action],
      overridden: bindings[action].join("\n") !== DEFAULT_KEYBINDINGS[action].join("\n"),
      // The config spelling too, so "ctrl" still matches where keys are drawn as symbols.
      haystack: [action, KEYBINDING_INFO[action].group, KEYBINDING_INFO[action].description, keys, ...bindings[action]]
        .join("\n").toLowerCase(),
    };
  }).filter((row) => row.haystack.includes(needle));
  if (rows.length === 0) return `No keyboard shortcuts match "${filter.trim()}".`;

  const actionWidth = Math.max(...rows.map((row) => row.action.length));
  const text = (row: (typeof rows)[number]) => `${row.description}${row.overridden ? " (customized)" : ""}`;
  // Keep the view within 80 columns. One long key list (newline's "Shift+Enter, Alt+Enter,
  // Ctrl+J" where keys are spelled out) would otherwise push every description right, so the
  // keys column is only as wide as the descriptions leave room for; a longer list wraps its
  // description onto the next line instead.
  const room = 80 - (4 + actionWidth + 2) - 2 - Math.max(...rows.map((row) => text(row).length));
  const keysWidth = Math.max(1, Math.min(room, Math.max(...rows.map((row) => row.keys.length))));
  const sections = KEYBINDING_GROUPS.flatMap((group) => {
    const lines = rows
      .filter((row) => row.group === group)
      .map((row) => {
        const lead = `    ${row.action.padEnd(actionWidth)}  `;
        return row.keys.length > keysWidth
          ? `${lead}${row.keys}\n${" ".repeat(lead.length + keysWidth + 2)}${text(row)}`
          : `${lead}${row.keys.padEnd(keysWidth)}  ${text(row)}`;
      });
    return lines.length > 0 ? [`  ${group}\n${lines.join("\n")}`] : [];
  });
  return [
    needle ? `Keyboard shortcuts matching "${filter.trim()}"` : "Keyboard shortcuts",
    ...sections,
    `  Change them in ${agavHomePath("keybindings.json")}, or\n` +
      "    ./.agav/keybindings.json for one project.",
  ].join("\n\n");
}
