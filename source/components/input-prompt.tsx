import React, { useState, useRef, useEffect } from "react";
import stringWidth from "string-width";
import { Box, Text, useApp, useInput, useStdin, useStdout, type DOMElement, type MouseEventData } from "../ink/index.js";
import { pointerSelect, usePointerMotion } from "./hover-text.js";
import { KeybindingResolver, PROMPT_ACTIONS, formatKeybinding, formatUsableKeybinding, normalizeKeyEvent, type Keybindings } from "../config/keybindings.js";
import { loadPromptHistory, savePromptHistory } from "../config/prompt-history.js";
import { writeClipboard } from "../ink/termio/clipboard.js";
import { readdir, realpath } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { getProjectFileIndex, peekProjectFileIndex, rankProjectFiles, type IndexedFile } from "../utils/project-files.js";
import { FILE_SCAN_SKIP_DIRS } from "../utils/file-scan-directories.js";
import { ATTACHMENT_TILE_RE, attachmentTileScanner, attachmentTileForId } from "../utils/attachments.js";
import { submissionCarriesApiKey } from "../account/credential-input.js";
import { NO_EDITOR_MESSAGE, editInExternalEditor, externalEditorCommand, type ExternalEditResult } from "../utils/external-editor.js";

/** Metadata for a slash command suggestion. */
export interface CommandInfo {
  name: string;
  description: string;
  category?: "command" | "agent";
  /** Dimmed inline placeholder shown after the command name (e.g. "<title>"). */
  argumentHint?: string;
  /** Run immediately when chosen from the dropdown, instead of waiting for args. */
  autoSubmit?: boolean;
  /** Fixed first-argument values offered for completion after `/name `. */
  argumentChoices?: readonly string[];
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onPaste?: (text: string, insertLabel: (label: string) => void) => void;
  /** Whether App is tracking a compact paste eligible for immediate-repeat expansion. */
  canExpandPaste?: boolean;
  /** Short pre-send warning shown when an attachment uses most of the remaining context window. */
  attachmentWarning?: string | null;
  onRemoveAttachment?: (id?: number) => void;
  onClearAttachments?: () => void;
  /** Resyncs pending attachments from the tile IDs present after undo/redo. */
  onSyncAttachments?: (ids: number[]) => void;
  /** Replace externally owned text without reporting it as a user edit. */
  onRegisterReplace?: (replace: (text: string, preserveCursor?: boolean) => void) => void;
  /** Keep the composer visible while another controller owns keyboard input. */
  readOnly?: boolean;
  /** Other controller exclusively handles plain Enter/Escape/Ctrl+C. */
  ownsVoiceControls?: () => boolean;
  onRegisterInsert?: (fn: (label: string) => void) => void;
  /** Shares the synchronous buffer with other keyboard handlers before React commits. */
  onRegisterRead?: (read: () => string) => void;
  /**
   * Registers a function that replaces an existing attachment tile (matched
   * by id) in the buffer with literal text — the "paste the same thing again
   * to expand it" gesture. Returns whether a matching tile was found and
   * replaced; the caller falls back to creating a fresh attachment when it
   * returns `false` (the tile was edited away, or never existed here).
   */
  onRegisterExpand?: (fn: (id: number, fullText: string) => boolean) => void;
  /** Opens/previews the attachment a tile click resolved to, instead of moving the caret. */
  onOpenAttachment?: (id: number) => void;
  /** Shows a short notice, e.g. why the external editor could not be used. */
  onNotice?: (message: string) => void;
  disabled?: boolean;
  /**
   * When true, arrow keys do not cycle through prompt history.
   *
   * `normalizeKeyEvent` drops mouse reports, but terminals in alternate-scroll
   * mode send the wheel as genuine arrow keys, which are indistinguishable from
   * a keypress. Gating history during an agent turn is the only defence left,
   * at the cost of history recall while the agent works.
   */
  suppressHistory?: boolean;
  commands?: CommandInfo[];
  keybindings: Keybindings;
  /** Whether the terminal negotiated an enhanced keyboard protocol (Shift+Enter is legible). */
  enhancedKeyboard?: boolean;
  resumeUserMessages?: string[];
  agentLock?: string;
  /** Available agent names for /agent argument completion. */
  agentNames?: Array<{ name: string; description: string }>;
}

/** Default prompt prefix width: `"❯ "` is 2 chars. */
const DEFAULT_PREFIX_WIDTH = 2;

/** Describes the active @file token under the cursor. */
interface ActiveFileToken {
  start: number;
  end: number;
  query: string;
  quoted: boolean;
}

/** Represents a file or directory completion candidate. */
interface FileSuggestion {
  name: string;
  path: string;
  isDirectory: boolean;
}

/** Finds the current @file token being edited, if any. */
export function getActiveFileToken(value: string, cursorPos: number): ActiveFileToken | null {
  const before = value.slice(0, cursorPos);
  const match = before.match(/(^|[\s([{])@(?:(?:"([^"]*))|([^\s)\]}>,;]*))$/);
  if (!match || match[0].includes("@@")) return null;
  const prefixLength = (match[1] ?? "").length;
  const start = before.length - match[0].length + prefixLength;
  const after = value.slice(cursorPos);
  const openingQuoteAfterCursor = match[2] === undefined && match[3] === "" && after.startsWith("\"");
  const quoted = match[2] !== undefined || openingQuoteAfterCursor;

  let end = cursorPos;
  if (quoted) {
    const scanStart = openingQuoteAfterCursor ? 1 : 0;
    const closeQuote = after.slice(scanStart).search(/["\r\n]/);
    if (closeQuote >= 0 && after[scanStart + closeQuote] === "\"") {
      end = cursorPos + scanStart + closeQuote + 1;
    } else {
      const tail = after.slice(scanStart).match(/^[^\s)\]}>,;]*/)?.[0] ?? "";
      end = cursorPos + scanStart + tail.length;
    }
  } else {
    const tail = after.match(/^[^\s)\]}>,;]*/)?.[0] ?? "";
    end = cursorPos + tail.length;
  }

  return { start, end, query: match[2] ?? match[3] ?? "", quoted };
}

/**
 * Residue of an escape sequence neither Ink nor `normalizeKeyEvent` resolved.
 *
 * Ink drops the leading ESC off a chunk it could not parse, so what reaches us
 * is a bare CSI (`[` + parameter + intermediate + final byte, per ECMA-48) or
 * SS3 (`O` + final byte). Both need at least two characters, which keeps a
 * plain `[` or `O` keystroke typeable.
 *
 * The `+` quantifier handles multiple sequences batched in one read — fast
 * scrolling can produce several mouse reports per chunk, all arriving with
 * their ESC prefix already stripped.
 */
const ESCAPE_RESIDUE_RE = /^(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|O[\x40-\x7e])+$/;

/** Whether `input` is terminal noise rather than something the user typed. */
export function isEscapeResidue(input: string): boolean {
  return input.includes("\x1b") || ESCAPE_RESIDUE_RE.test(input);
}

/**
 * The attachment tile grammar, immediately before the cursor, with its
 * trailing space. Shared with `ATTACHMENT_TILE_RE` from `utils/attachments.ts`
 * so backspace (which removes a whole tile at a stroke) and click (which
 * refuses to put the caret inside one) never disagree with how a tile was
 * actually built.
 */
const ATTACHMENT_BEFORE_CURSOR_RE = new RegExp(ATTACHMENT_TILE_RE.source + " ?$");
const ATTACHMENT_AFTER_CURSOR_RE = new RegExp("^" + ATTACHMENT_TILE_RE.source + " ?");


/**
 * Moves an offset that landed inside an attachment placeholder out to its
 * nearer edge.
 *
 * The placeholder stands in for content the buffer does not hold — a pasted
 * block kept aside, an image's bytes — so to the user it is one thing, however
 * many characters it is to us. A caret dropped inside it would let the next
 * keystroke cut it into two strings that match nothing, orphaning the
 * attachment with no sign on screen that anything happened. Both of its edges
 * are positions the user can sensibly mean, so pick the closer one.
 */
export function snapOutOfAttachment(text: string, offset: number): number {
  const pattern = attachmentTileScanner();

  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;

    if (offset > start && offset < end) {
      return offset - start <= end - offset ? start : end;
    }

    if (start > offset) break;
  }

  return offset;
}

/**
 * Returns the attachment id of the tile that spans `offset`, or `null` if
 * `offset` does not land inside one. A click landing anywhere within a
 * tile — including on its edges — resolves to it; the click handler checks
 * this before falling back to `snapOutOfAttachment`, so opening a tile never
 * also moves the caret.
 */
export function attachmentTileAt(text: string, offset: number): number | null {
  const pattern = attachmentTileScanner();

  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;
    if (offset >= start && offset < end) {
      const id = Number(match[1]);
      return Number.isFinite(id) ? id : null;
    }
    if (start > offset) break;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Grapheme-cluster helpers.  All cursor movement and character deletion must
// step by grapheme cluster, not by UTF-16 code unit, so that emoji, flags,
// skin-tone modifiers, and ZWJ sequences are treated as single characters.
// ---------------------------------------------------------------------------

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Return the code-unit offset one grapheme cluster to the left of `pos`.
 * If `pos` is already at 0, returns 0.
 */
function prevGraphemeOffset(text: string, pos: number): number {
  if (pos <= 0) return 0;
  // Segment the text up to `pos` and take the last segment's start.
  const before = text.slice(0, pos);
  let lastStart = 0;
  for (const { index } of segmenter.segment(before)) {
    lastStart = index;
  }
  return lastStart;
}

/**
 * Return the code-unit offset one grapheme cluster to the right of `pos`.
 * If `pos` is at or past the end, returns `text.length`.
 */
function nextGraphemeOffset(text: string, pos: number): number {
  if (pos >= text.length) return text.length;
  for (const { segment, index } of segmenter.segment(text)) {
    if (index >= pos) {
      return index + segment.length;
    }
  }
  return text.length;
}

/**
 * Extract the full grapheme cluster at code-unit offset `pos`.
 * Returns the grapheme string and its code-unit length.
 */
function graphemeAt(text: string, pos: number): { grapheme: string; length: number } {
  for (const { segment, index } of segmenter.segment(text)) {
    if (index >= pos) {
      return { grapheme: segment, length: segment.length };
    }
  }
  return { grapheme: " ", length: 1 };
}

interface WrappedLine { text: string; offset: number; isFirst: boolean }

/** Shared visual rows for rendering and live (possibly batched) navigation. */
function wrapPrompt(text: string, usable: number): WrappedLine[] {
  const wrappedLines: WrappedLine[] = [];
  const rawLines = text.split("\n");
  let globalOffset = 0;
  for (let li = 0; li < rawLines.length; li++) {
    const raw = rawLines[li]!;
    let chunkStart = 0;
    let chunkWidth = 0;
    let hasChunk = false;
    for (const { segment, index } of segmenter.segment(raw)) {
      const segmentWidth = stringWidth(segment);
      if (hasChunk && chunkWidth + segmentWidth > usable) {
        wrappedLines.push({ text: raw.slice(chunkStart, index), offset: globalOffset + chunkStart, isFirst: li === 0 && chunkStart === 0 });
        chunkStart = index;
        chunkWidth = 0;
        hasChunk = false;
      }
      chunkWidth += segmentWidth;
      hasChunk = true;
    }
    if (hasChunk || raw === "") {
      wrappedLines.push({ text: raw.slice(chunkStart), offset: globalOffset + chunkStart, isFirst: li === 0 && chunkStart === 0 });
    }
    const last = wrappedLines.at(-1)!;
    if (stringWidth(last.text) >= usable) {
      wrappedLines.push({ text: "", offset: globalOffset + raw.length, isFirst: false });
    }
    globalOffset += raw.length + 1;
  }
  if (wrappedLines.length === 0) wrappedLines.push({ text: "", offset: 0, isFirst: true });
  return wrappedLines;
}

/** Soft-wrap boundaries belong to the next row; newline boundaries do not. */
function caretRow(lines: WrappedLine[], cursor: number): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (cursor >= lines[i]!.offset) return i;
  }
  return 0;
}

/** Checks whether a resolved path stays within the current project root. */
function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep));
}

/** Returns history entries matching `prefix` (oldest first), or all entries when `prefix` is empty. */
function matchingHistoryEntries(history: string[], prefix: string): string[] {
  return prefix === "" ? history : history.filter((entry) => entry.startsWith(prefix));
}

interface EditSnapshot {
  value: string;
  cursor: number;
}

const MAX_UNDO_HISTORY = 200;

/** Renders the interactive prompt with history, completion, and paste handling. */
export default function InputPrompt({ value, onChange: emitValue, onSubmit, onPaste, canExpandPaste = false, attachmentWarning, onRemoveAttachment, onClearAttachments, onSyncAttachments, onRegisterInsert, onRegisterReplace, onRegisterRead, onRegisterExpand, onOpenAttachment, onNotice, disabled, readOnly = false, ownsVoiceControls, suppressHistory = false, commands = [], keybindings, enhancedKeyboard = false, resumeUserMessages, agentLock, agentNames = [] }: Props) {
  const { isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const { suspendTerminal } = useApp();
  const [, bumpCursor] = useState(0);
  /** Set while the draft is open in the external editor, so the chord cannot stack editors. */
  const externalEditRef = useRef(false);

  // The live buffer: the text and caret as of the last key we handled.
  //
  // The parent owns `value`, so every edit is a round trip — we call
  // `onChange`, the parent sets state, React re-renders, and only then does the
  // prop catch up. Keystrokes do not wait for that. With a long transcript
  // above us a commit takes longer than a keypress, so a burst of them all read
  // the same pre-burst prop and each computes the same answer from it: four
  // backspaces splice one character off `value` four times over and delete one
  // character between them. That is why this only ever bit on a resumed
  // session — an empty transcript commits faster than anyone can type.
  //
  // So the key handler reads and writes this ref, synchronously, and treats it
  // as the truth. `onChange` still fires, but only to tell the parent; the prop
  // coming back is an echo, not the source.
  const liveRef = useRef({ value, cursor: 0 });
  const lastEmittedRef = useRef(value);
  const preferredColumnRef = useRef<number | null>(null);
  const viewportStartRef = useRef(0);
  const undoStackRef = useRef<EditSnapshot[]>([]);
  const redoStackRef = useRef<EditSnapshot[]>([]);
  const typingGroupRef = useRef(false);

  const resetEditHistory = () => {
    undoStackRef.current = [];
    redoStackRef.current = [];
    typingGroupRef.current = false;
  };

  // The parent also rewrites the buffer on its own — clearing it after a
  // submit, after a `!` shell command, when a wizard exits. A `value` we did
  // not emit is one of those, and the parent wins: adopt it, and put the caret
  // at its end, the only position that is meaningful in text the user did not
  // place it in. A caret left beyond the end would be invisible (no wrapped
  // line claims an out-of-range offset) and would make backspace splice out
  // characters that are not there.
  if (value !== lastEmittedRef.current) {
    preferredColumnRef.current = null;
    liveRef.current = { value, cursor: value.length };
    lastEmittedRef.current = value;
    resetEditHistory();
  }

  const text = liveRef.current.value;
  const cursorPos = Math.min(liveRef.current.cursor, text.length);

  /**
   * Replaces the buffer and places the caret, live and for the parent both.
   *
   * Any edit ends history browsing: once the user types, deletes, clears, or
   * completes a suggestion the recalled text is no longer "the history entry
   * under the cursor", so the browsing index and saved draft are dropped. The
   * history-recall handlers themselves pass `keepHistory` to write the next
   * entry without resetting the state they are mid-walking.
   */
  const applyEdit = (nextValue: string, nextCursor: number, keepHistory = false, typing = false) => {
    const prev = liveRef.current;
    if (nextValue !== prev.value) {
      if (!typing || !typingGroupRef.current) {
        undoStackRef.current.push({ value: prev.value, cursor: Math.min(prev.cursor, prev.value.length) });
        if (undoStackRef.current.length > MAX_UNDO_HISTORY) {
          undoStackRef.current.shift();
        }
      }
      redoStackRef.current = [];
      typingGroupRef.current = typing;
    } else if (!typing) {
      typingGroupRef.current = false;
    }
    preferredColumnRef.current = null;
    liveRef.current = { value: nextValue, cursor: nextCursor };
    lastEmittedRef.current = nextValue;
    if (!keepHistory) {
      historyIndexRef.current = -1;
      draftRef.current = null;
    }
    emitValue(nextValue);
    bumpCursor((n) => n + 1);
  };

  /** Moves the caret without touching the text. */
  const moveCaret = (nextCursor: number) => {
    typingGroupRef.current = false;
    preferredColumnRef.current = null;
    liveRef.current.cursor = nextCursor;
    bumpCursor((n) => n + 1);
  };

  const historyRef = useRef<string[]>([]);
  const historyLoadedRef = useRef(false);
  const historyIndexRef = useRef(-1);
  const historySaveSeqRef = useRef(0);
  const pendingMergedRef = useRef<string[] | null>(null);
  /** Saves the in-progress input when the user first presses Up, so Down can restore it. */
  const draftRef = useRef<string | null>(null);
  const [selectedSuggestion, setSelectedSuggestion] = useState(0);
  const [fileSuggestions, setFileSuggestions] = useState<FileSuggestion[]>([]);
  const detachResolverRef = useRef(new KeybindingResolver(keybindings, ["detachSession"]));
  const keyResolverRef = useRef(new KeybindingResolver(keybindings, PROMPT_ACTIONS));
  /** The box holding the text rows, for turning a click into a buffer offset. */
  const linesRef = useRef<DOMElement | null>(null);
  /** Current wrapped lines, kept in a ref so container-level mouse handlers don't need new closures each render. */
  const wrappedLinesRef = useRef<{ text: string; offset: number; isFirst: boolean }[]>([]);

  // ---------------------------------------------------------------------------
  // Text selection state.  Selection is tracked as a pair of buffer offsets
  // (anchor and focus).  When they differ, the range between them is rendered
  // with an inverse highlight and copied to the clipboard on mouse-up.
  // ---------------------------------------------------------------------------

  /** The buffer offset where the selection started (mouse-down or Shift+Arrow origin). */
  const selAnchorRef = useRef<number | null>(null);
  /** The moving end of the selection (where the drag / Shift+Arrow currently is). */
  const selFocusRef = useRef<number | null>(null);
  /** Timestamp of the last mouse-down, for double/triple-click detection. */
  const lastClickTimeRef = useRef(0);
  /** Click count for multi-click detection (1 = single, 2 = double, 3 = triple). */
  const clickCountRef = useRef(0);
  /** Whether a drag is currently in progress (mouse is down and has moved). */
  const draggingRef = useRef(false);

  /** Ordered [start, end) of the current selection, or null if none. */
  const getSelectionRange = (): [number, number] | null => {
    const a = selAnchorRef.current;
    const f = selFocusRef.current;
    if (a === null || f === null || a === f) return null;
    return a < f ? [a, f] : [f, a];
  };

  /** Clear any active selection. */
  const clearSelection = () => {
    selAnchorRef.current = null;
    selFocusRef.current = null;
    draggingRef.current = false;
  };

  /** If there is a selection, delete it, update the buffer, and return true. */
  const deleteSelection = (): boolean => {
    const range = getSelectionRange();
    if (!range) return false;
    const [start, end] = range;
    const val = liveRef.current.value;
    applyEdit(val.slice(0, start) + val.slice(end), start);
    clearSelection();
    return true;
  };

  /** Step backward or forward through draft edit history. */
  const stepEditHistory = (from: EditSnapshot[], to: EditSnapshot[]) => {
    const snapshot = from.pop();
    if (!snapshot) return;
    const current = liveRef.current;
    to.push({ value: current.value, cursor: Math.min(current.cursor, current.value.length) });
    const nextCursor = Math.min(snapshot.cursor, snapshot.value.length);
    typingGroupRef.current = false;
    preferredColumnRef.current = null;
    liveRef.current = { value: snapshot.value, cursor: nextCursor };
    lastEmittedRef.current = snapshot.value;
    historyIndexRef.current = -1;
    draftRef.current = null;
    clearSelection();
    setSelectedSuggestion(0);
    onSyncAttachments?.([...snapshot.value.matchAll(attachmentTileScanner())].map((tile) => Number(tile[1])));
    emitValue(snapshot.value);
    bumpCursor((n) => n + 1);
  };

  /**
   * Convert a mouse event's x coordinate into a buffer offset for the given
   * wrapped line.
   */
  const eventToOffset = (event: MouseEventData, wl: { offset: number; text: string }): number => {
    const rows = linesRef.current;
    if (!rows || rows.internal_x === undefined) return wl.offset;
    const column = Math.max(0, event.x - rows.internal_x - prefixWidth);
    let offset = 0;
    let width = 0;
    for (const { segment, index } of segmenter.segment(wl.text)) {
      const nextWidth = width + stringWidth(segment);
      if (column < nextWidth) {
        return wl.offset + (column - width < nextWidth - column ? index : index + segment.length);
      }
      width = nextWidth;
      offset = index + segment.length;
    }
    return wl.offset + offset;
  };

  /**
   * Convert a mouse event into a buffer offset by finding the correct wrapped
   * line from the event's y coordinate.  Used by the container-level
   * onMouseMove and onMouseUp handlers so that drags crossing row boundaries
   * still resolve to the right buffer position.
   */
  const eventToOffsetAuto = (event: MouseEventData, lines: WrappedLine[]): number => {
    const container = linesRef.current;
    if (!container || container.internal_y === undefined) return 0;
    // Each wrapped line is one row tall, starting at container.internal_y.
    const relRow = event.y - container.internal_y;
    const idx = Math.max(0, Math.min(relRow, lines.length - 1));
    const wl = lines[idx]!;
    return eventToOffset(event, wl);
  };

  /**
   * Extract the selected text from the live buffer and copy it to the system
   * clipboard.
   */
  const copySelectionToClipboard = () => {
    const range = getSelectionRange();
    if (!range) return;
    const [start, end] = range;
    const selected = liveRef.current.value.slice(start, end);
    if (selected && stdout) writeClipboard(stdout, selected);
  };

  /**
   * Find the word boundaries around `offset` in the buffer.
   * Returns [start, end) offsets.
   */
  const wordBoundsAt = (offset: number): [number, number] => {
    const val = liveRef.current.value;
    if (offset < 0 || offset >= val.length || !/\w/.test(val[offset]!)) return [offset, offset];
    let start = offset;
    while (start > 0 && /\w/.test(val[start - 1]!)) start--;
    let end = offset;
    while (end < val.length && /\w/.test(val[end]!)) end++;
    return [start, end];
  };

  const sessionSubmittedRef = useRef<string[]>([]);

  const normalizePromptHistory = (diskEntries: string[]): string[] => {
    const isAutoContinue = (s: string) => s.startsWith("Do Step ");
    const rawSession = [
      ...(resumeUserMessages ?? []).filter((s) => s && !isAutoContinue(s)),
      ...sessionSubmittedRef.current.filter((s) => s && !isAutoContinue(s)),
    ];
    // Keep only the latest occurrence of each session prompt so re-submitting a
    // resumed prompt moves it to the very end (most recent).
    const sessionOrdered: string[] = [];
    for (let i = 0; i < rawSession.length; i++) {
      const item = rawSession[i]!;
      if (rawSession.lastIndexOf(item) === i) sessionOrdered.push(item);
    }
    const sessionSet = new Set(sessionOrdered);
    // Resumed and submitted prompts from *this* session go at the end (most
    // recent) so Up-arrow recalls this session first, while filtering out
    // auto-continue "Do Step ..." entries from disk history.
    const merged = diskEntries.filter((s) => !isAutoContinue(s) && !sessionSet.has(s));
    merged.push(...sessionOrdered);
    return merged;
  };

  useEffect(() => {
    if (historyLoadedRef.current) return;
    historyLoadedRef.current = true;
    loadPromptHistory().then((saved) => {
      historyRef.current = normalizePromptHistory(saved);
    });
  }, []);

  useEffect(() => {
    onRegisterRead?.(() => liveRef.current.value);
  }, [onRegisterRead]);

  useEffect(() => {
    onRegisterReplace?.((nextValue, preserveCursor = false) => {
      if (!preserveCursor) preferredColumnRef.current = null;
      const old = liveRef.current;
      const following = old.cursor === old.value.length && selAnchorRef.current === null;
      liveRef.current = { value: nextValue, cursor: preserveCursor && !following ? Math.min(old.cursor, nextValue.length) : nextValue.length };
      lastEmittedRef.current = nextValue;
      bumpCursor(n => n + 1);
    });
  }, [onRegisterReplace]);

  // Register insert function so parent can insert text at cursor (e.g. Ctrl+I image)
  useEffect(() => {
    if (onRegisterInsert) {
      onRegisterInsert((label: string) => {
        // Off the live buffer, like every other edit: the parent may fire this
        // between a keystroke and the render that would have reported it.
        const { value: val, cursor: cur } = liveRef.current;
        const before = val.slice(0, cur);
        const after = val.slice(cur);
        applyEdit(before + label + " " + after, cur + label.length + 1);
      });
    }
  }, [onRegisterInsert]);

  // Register expand function so the parent can turn a pasted-block tile back
  // into its full literal text — the "paste the same thing again" gesture.
  useEffect(() => {
    if (onRegisterExpand) {
      onRegisterExpand((id: number, fullText: string) => {
        const val = liveRef.current.value;
        const match = val.match(attachmentTileForId(id));
        if (!match || match.index === undefined) return false;
        const start = match.index;
        const end = start + match[0].length;
        // Expansion is an inspection gesture: open at the pasted block's
        // beginning instead of following the old tile's caret to its tail.
        // The render-time clamp anchors this viewport to the new caret row.
        viewportStartRef.current = Infinity;
        clearSelection();
        applyEdit(val.slice(0, start) + fullText + val.slice(end), start);
        return true;
      });
    }
  }, [onRegisterExpand]);

  const activeFileToken = getActiveFileToken(text, cursorPos);
  const showSuggestions = !activeFileToken && text.startsWith("/") && !text.includes(" ") && text.length >= 1;
  const partial = text.slice(1).toLowerCase();
  const prefixCommands = showSuggestions
    ? commands.filter((c) => c.name.startsWith(partial))
    : [];
  // Commands that contain the typed text elsewhere in the name come after the
  // prefix matches, so Tab still picks the same command when one exists.
  const matchingCommands = showSuggestions
    ? [...prefixCommands, ...commands.filter((c) => !c.name.startsWith(partial) && c.name.includes(partial))]
    : [];
  const hasCommandSuggestions = matchingCommands.length > 0;
  const hasFileSuggestions = Boolean(activeFileToken) && fileSuggestions.length > 0;

  // Inline argument hint ("ghost" placeholder) shown on the composer line once a
  // slash command is fully named and expects arguments — e.g. `/name <title>`.
  // Kept off the hot path: the cheap `text[0] !== "/"` guard bails before any
  // regex or array scan, so an ordinary prompt keystroke does zero extra work.
  // Only a line that already looks like a bare slash command pays for the match.
  const inlineArgumentHint: string | null = (() => {
    if (text.charCodeAt(0) !== 47 /* "/" */) return null;
    const exact = text.match(/^\/([a-zA-Z][\w-]*)(\s?)$/);
    if (!exact) return null;
    // While the dropdown is still filtering (no trailing space, several matches
    // and the name isn't an exact single hit), defer to the dropdown's own hint
    // so the line doesn't show a hint for a command the user may not pick.
    const trailingSpace = exact[2] === " ";
    if (!trailingSpace && prefixCommands.length > 1) return null;
    const name = exact[1]!.toLowerCase();
    const command = prefixCommands.find((c) => c.name.toLowerCase() === name)
      ?? (trailingSpace ? commands.find((c) => c.name.toLowerCase() === name) : undefined);
    return command?.argumentHint ?? null;
  })();

  // Argument suggestions for `/<command> <partial>`: agent names for `/agent`,
  // otherwise the fixed choices the command declares. Only the first argument
  // is matched, so free-form text after it is never completed.
  const argMatch = text.match(/^\/(\S+)\s+(\S*)$/);
  const argCommand = argMatch?.[1]?.toLowerCase() ?? "";
  const argPartial = argMatch?.[2]?.toLowerCase() ?? "";
  const isAgentArg = argCommand === "agent";
  const argCandidates: Array<{ name: string; description?: string }> = !argMatch
    ? []
    : isAgentArg
      ? agentNames
      : (commands.find((c) => c.name.toLowerCase() === argCommand)?.argumentChoices ?? []).map((name) => ({ name }));
  const matchingArgs = argCandidates
    .filter((a) => a.name.toLowerCase().startsWith(argPartial))
    .slice(0, 10);
  const hasArgSuggestions = matchingArgs.length > 0;

  usePointerMotion(!readOnly && !disabled && (hasCommandSuggestions || hasArgSuggestions || hasFileSuggestions));

  const completeSuggestionText = (completed: string) => {
    clearSelection();
    applyEdit(completed, completed.length);
    setSelectedSuggestion(0);
  };

  const clickSuggestion = (complete: () => void) => readOnly || disabled
    ? undefined
    : (event: MouseEventData) => {
        event.stopPropagation?.();
        // A keypress can change the live buffer before these rows re-render.
        // In particular, don't replace an @ token using stale caret offsets.
        if (liveRef.current.value !== text || liveRef.current.cursor !== cursorPos) return;
        complete();
      };

  /** Applies the selected file suggestion to the current token. */
  const completeFileSuggestion = (selected: FileSuggestion, token: ActiveFileToken) => {
    const completedPath = `${selected.path}${selected.isDirectory ? "/" : ""}`;
    const needsQuotes = completedPath.includes(" ");
    const buf = liveRef.current.value;
    const hadClosingQuote = token.quoted && buf[token.end - 1] === "\"";
    const keepClosingQuote = selected.isDirectory && needsQuotes && hadClosingQuote;
    const mention = needsQuotes
      ? `@"${completedPath}${!selected.isDirectory || keepClosingQuote ? "\"" : ""}`
      : `@${completedPath}`;
    const suffix = selected.isDirectory ? "" : " ";
    const nextValue = buf.slice(0, token.start) + mention + suffix + buf.slice(token.end);
    const nextCursor = keepClosingQuote
      ? token.start + mention.length - 1
      : token.start + mention.length + suffix.length;
    clearSelection();
    applyEdit(nextValue, nextCursor);
    setSelectedSuggestion(0);
  };

  // Build the project file index in the background so the first `@` lookup is not blocked on it.
  useEffect(() => {
    void getProjectFileIndex(process.cwd());
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!activeFileToken) {
      setFileSuggestions([]);
      return;
    }
    const query = activeFileToken.query;
    const slash = query.lastIndexOf("/");
    const directoryPart = slash >= 0 ? query.slice(0, slash + 1) : "";
    const leaf = slash >= 0 ? query.slice(slash + 1) : query;
    if (directoryPart.split("/").some((segment) => FILE_SCAN_SKIP_DIRS.has(segment))) {
      setFileSuggestions([]);
      return;
    }
    const directory = resolve(process.cwd(), ...directoryPart.split("/").filter(Boolean));

    (async () => {
      try {
        const [root, realDirectory] = await Promise.all([realpath(process.cwd()), realpath(directory)]);
        if (!isWithinRoot(root, realDirectory)) throw new Error("outside cwd");
        const entries = await readdir(realDirectory, { withFileTypes: true });
        const directoryMatches = entries
          .filter((entry) => !FILE_SCAN_SKIP_DIRS.has(entry.name))
          .filter((entry) => leaf.startsWith(".") || !entry.name.startsWith("."))
          .filter((entry) => entry.name.toLowerCase().startsWith(leaf.toLowerCase()))
          .map((entry) => ({ name: entry.name, path: `${directoryPart}${entry.name}`, isDirectory: entry.isDirectory() }))
          .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
          .slice(0, 10);
        if (cancelled) return;

        const mergeSuggestions = (projectFiles: readonly IndexedFile[] = []): FileSuggestion[] => {
          const seen = new Set(directoryMatches.map((suggestion) => suggestion.path));
          const projectMatches = rankProjectFiles(projectFiles, query, 10 + directoryMatches.length)
            .filter((path) => !seen.has(path))
            .map((path): FileSuggestion => ({ name: basename(path), path, isDirectory: false }));
          if (directoryMatches.length === 0 || projectMatches.length === 0) {
            return [...directoryMatches, ...projectMatches].slice(0, 10);
          }
          // Keep the strongest local matches and leave room for project-wide results.
          const local = directoryMatches.slice(0, 5);
          return [...local, ...projectMatches.slice(0, 10 - local.length), ...directoryMatches.slice(local.length)].slice(0, 10);
        };

        // Show the fast directory matches and the cached project index (possibly stale) right away,
        // then merge in the refreshed project index when ready.
        const peeked = peekProjectFileIndex(process.cwd());
        setFileSuggestions(mergeSuggestions(peeked));
        setSelectedSuggestion(0);
        if (slash < 0) {
          try {
            const projectFiles = await getProjectFileIndex(process.cwd());
            // A fresh index resolves to the array already ranked above; skip the identical second pass.
            if (!cancelled && projectFiles !== peeked) setFileSuggestions(mergeSuggestions(projectFiles));
          } catch {
            // Keep the directory matches if the project index is unavailable.
          }
        }
      } catch {
        if (!cancelled) setFileSuggestions([]);
      }
    })();
    return () => { cancelled = true; };
  }, [activeFileToken?.query]);

  useInput(
    (rawInput, rawKey) => {
      if (disabled || readOnly) return;
      // Shadow the render-scope text and caret with the live ones. The render
      // scope is a snapshot from the last commit, and the whole point is that
      // this key may have arrived before that commit caught up.
      const value = liveRef.current.value;
      const cursorPos = Math.min(liveRef.current.cursor, value.length);
      const { input, key } = normalizeKeyEvent(rawInput, rawKey);
      if (ownsVoiceControls?.() && (key.escape || (key.ctrl && input === "c") ||
          (key.return && !key.shift && !key.ctrl && !key.meta && !key.super && !key.hyper))) return;
      const detachMatch = detachResolverRef.current.feed(input, key);
      if (detachMatch.pending || detachMatch.action) return;
      const match = keyResolverRef.current.feed(input, key);
      if (match.pending) return;

      // Shift+Arrow: extend or create a selection.
      if (key.shift && (key.leftArrow || key.rightArrow)) {
        if (selAnchorRef.current === null) {
          selAnchorRef.current = cursorPos;
          selFocusRef.current = cursorPos;
        }
        const next = key.leftArrow
          ? prevGraphemeOffset(value, cursorPos)
          : nextGraphemeOffset(value, cursorPos);
        selFocusRef.current = next;
        moveCaret(next);
        // If anchor === focus the selection collapsed — clean it up.
        if (selAnchorRef.current === next) clearSelection();
        return;
      }

      if (match.action === "undo") {
        stepEditHistory(undoStackRef.current, redoStackRef.current);
        return;
      }
      if (match.action === "redo") {
        stepEditHistory(redoStackRef.current, undoStackRef.current);
        return;
      }
      if (match.action === "clearInput") {
        clearSelection();
        applyEdit("", 0);
        onClearAttachments?.();
        historyIndexRef.current = -1;
        draftRef.current = null;
        return;
      }
      if (match.action === "deleteWordBackward") {
        if (deleteSelection()) return;
        const before = value.slice(0, cursorPos);
        const wordStart = before.search(/\s*\S+\s*$/);
        const start = wordStart < 0 ? 0 : wordStart;
        applyEdit(value.slice(0, start) + value.slice(cursorPos), start);
        return;
      }
      if (match.action === "editLastPrompt") {
        const previous = historyRef.current.at(-1);
        if (previous) {
          applyEdit(previous, previous.length);
        }
        return;
      }
      if (match.action === "editExternal") {
        if (externalEditRef.current) return;
        if (!externalEditorCommand()) {
          onNotice?.(NO_EDITOR_MESSAGE);
          return;
        }
        externalEditRef.current = true;
        clearSelection();
        // `value` here is the live buffer (shadowed above), so keys typed
        // before the last commit go to the editor too.
        const draft = value;
        void (async () => {
          // Assigned inside the suspend callback, which TypeScript cannot follow.
          let result = { ok: false, message: "Editor failed; prompt left unchanged." } as ExternalEditResult;
          try {
            // Ink hands the editor a normal tty and restores the alternate
            // screen and bracketed paste the editor turns off on exit.
            await suspendTerminal(async () => {
              result = await editInExternalEditor(draft);
            }, { childProcess: true });
          } catch (error) {
            result = { ok: false, message: `Editor failed: ${(error as Error).message}` };
          } finally {
            externalEditRef.current = false;
          }
          // Loaded, not submitted: the user reviews the text in the composer first.
          if (!result.ok) {
            onNotice?.(result.message);
            return;
          }
          applyEdit(result.text, result.text.length);
          // A tile deleted in the editor drops its attachment, as Backspace over a tile does.
          for (const [, id] of draft.matchAll(attachmentTileScanner())) {
            if (!attachmentTileForId(Number(id)).test(result.text)) onRemoveAttachment?.(Number(id));
          }
        })();
        return;
      }
      if (match.action === "openCommandPalette") {
        applyEdit("/", 1);
        setSelectedSuggestion(0);
        return;
      }

      // File path suggestions take precedence while the cursor is in an @ token.
      if (hasFileSuggestions && activeFileToken) {
        if (key.downArrow || match.action === "historyDown") {
          setSelectedSuggestion((prev) => Math.min(prev + 1, fileSuggestions.length - 1));
          return;
        }
        if (key.upArrow || match.action === "historyUp") {
          setSelectedSuggestion((prev) => Math.max(prev - 1, 0));
          return;
        }
        if (key.tab || match.action === "submit") {
          const selected = fileSuggestions[selectedSuggestion];
          if (selected) completeFileSuggestion(selected, activeFileToken);
          return;
        }
        if (match.action === "cancel") {
          setFileSuggestions([]);
          setSelectedSuggestion(0);
          return;
        }
      }

      // Argument suggestions (for `/<command> <partial>`). As with command
      // suggestions, yield up/down to history navigation while the user is
      // actively browsing history. The rows are from the last render, so they
      // are skipped once a key has changed the text they were built for.
      const argRowsCurrent = hasArgSuggestions && value === text;
      if (argRowsCurrent && historyIndexRef.current < 0) {
        if (match.action === "historyDown") {
          setSelectedSuggestion((prev) => Math.min(prev + 1, matchingArgs.length - 1));
          return;
        }
        if (match.action === "historyUp") {
          setSelectedSuggestion((prev) => Math.max(prev - 1, 0));
          return;
        }
      }
      if (argRowsCurrent) {
        if (key.tab) {
          const selected = matchingArgs[selectedSuggestion];
          if (selected) {
            completeSuggestionText(`/${argCommand} ${selected.name} `);
          }
          return;
        }
        if (match.action === "submit") {
          const selected = matchingArgs[selectedSuggestion];
          // A bare `/command ` keeps running on Enter until a choice is typed or picked.
          const chosen = isAgentArg || argPartial !== "" || selectedSuggestion > 0;
          if (selected && chosen && selected.name.toLowerCase() !== argPartial) {
            completeSuggestionText(`/${argCommand} ${selected.name} `);
            return;
          }
        }
        if (match.action === "cancel") {
          applyEdit("", 0);
          setSelectedSuggestion(0);
          return;
        }
      }

      // Command suggestions navigation. While the user is actively browsing
      // prompt history (historyIndexRef >= 0), a recalled slash command opens
      // this dropdown — but up/down must keep cycling history rather than being
      // captured here, so the user can walk past the recalled command.
      if (hasCommandSuggestions && historyIndexRef.current < 0) {
        if (key.downArrow || match.action === "historyDown") {
          setSelectedSuggestion((prev) => Math.min(prev + 1, matchingCommands.length - 1));
          return;
        }
        if (key.upArrow || match.action === "historyUp") {
          setSelectedSuggestion((prev) => Math.max(prev - 1, 0));
          return;
        }
      }
      // Non-arrow command-suggestion actions (tab/submit/cancel) apply whether
      // or not history browsing is active.
      if (hasCommandSuggestions) {
        if (key.tab) {
          const selected = matchingCommands[selectedSuggestion];
          if (selected) {
            // Argument-less commands run on selection; the rest complete to
            // `/name ` so the user can type arguments. A substring-only match is
            // offered, not assumed: complete it so the user confirms with a
            // second Enter instead of running it right away.
            if (selected.autoSubmit && selected.name.startsWith(partial)) {
              setSelectedSuggestion(0);
              resetEditHistory();
              onSubmit(`/${selected.name}`);
            } else {
              completeSuggestionText(`/${selected.name} `);
            }
          }
          return;
        }
        if (match.action === "submit") {
          const selected = matchingCommands[selectedSuggestion];
          if (selected && selected.autoSubmit && selected.name.startsWith(partial)) {
            setSelectedSuggestion(0);
            resetEditHistory();
            onSubmit(`/${selected.name}`);
            return;
          }
          if (selected && partial !== selected.name) {
            completeSuggestionText(`/${selected.name} `);
            return;
          }
        }
        if (match.action === "cancel") {
          applyEdit("", 0);
          setSelectedSuggestion(0);
          return;
        }
      }

      // Plain arrows navigate visual rows before history, but after completion.
      // Modified arrows remain global transcript-scroll shortcuts.
      if ((key.upArrow || key.downArrow)
        && (!match.action || match.action === "historyUp" || match.action === "historyDown")
        && (historyIndexRef.current < 0 || value.includes("\n"))
        && !key.ctrl && !key.meta && !key.super && !key.shift) {
        const lines = wrapPrompt(value, usable);
        const row = caretRow(lines, cursorPos);
        // A recalled multiline entry keeps caret movement between its rows; only
        // the top (Up) and bottom (Down) rows hand the key to history.
        if (lines.length > 1 && (!key.upArrow || row > 0) && (!key.downArrow || row < lines.length - 1 || historyIndexRef.current < 0)) {
          const column = preferredColumnRef.current ?? stringWidth(lines[row]!.text.slice(0, cursorPos - lines[row]!.offset));
          const target = lines[Math.max(0, Math.min(lines.length - 1, row + (key.upArrow ? -1 : 1)))]!;
          let offset = 0;
          let width = 0;
          for (const { segment, index } of segmenter.segment(target.text)) {
            const nextWidth = width + stringWidth(segment);
            if (nextWidth > column) break;
            width = nextWidth;
            offset = index + segment.length;
          }
          // A soft-wrapped row's end is owned by the following row.
          const nextRow = lines[lines.indexOf(target) + 1];
          if (nextRow?.offset === target.offset + offset && offset > 0) {
            offset = prevGraphemeOffset(target.text, offset);
          }
          clearSelection();
          moveCaret(snapOutOfAttachment(value, target.offset + offset));
          preferredColumnRef.current = column;
          return;
        }
      }

      // Up arrow — message history (suppressed during agent runs to prevent
      // mouse-wheel-as-arrow-key from triggering costly re-renders).
      // While already browsing, a recalled multiline entry must still allow Up
      // once its caret is on the top row (the caret branch above handles the rest).
      if (match.action === "historyUp" && (historyIndexRef.current >= 0 || !value.includes("\n")) && !suppressHistory) {
        if (historyIndexRef.current === -1 && pendingMergedRef.current) {
          historyRef.current = normalizePromptHistory(pendingMergedRef.current);
          pendingMergedRef.current = null;
        }
        const prefix = historyIndexRef.current === -1 ? value : (draftRef.current ?? "");
        const matches = matchingHistoryEntries(historyRef.current, prefix);
        if (matches.length === 0) return;
        // Save the in-progress input (which also anchors the prefix filter
        // for subsequent Up/Down steps) the first time the user enters history,
        // so pressing Down all the way back restores it instead of clearing.
        if (historyIndexRef.current === -1) {
          draftRef.current = value;
        }
        const nextIdx = Math.min(historyIndexRef.current + 1, matches.length - 1);
        historyIndexRef.current = nextIdx;
        const msg = matches[matches.length - 1 - nextIdx]!;
        applyEdit(msg, msg.length, /* keepHistory */ true);
        return;
      }

      // Down arrow — newer history. Only enters when the user is actually
      // browsing history (historyIndexRef >= 0). Without this guard, pressing
      // Down while typing (historyIndexRef === -1) would wipe the input
      // because draftRef is null and the fallback is an empty string.
      if (match.action === "historyDown" && historyIndexRef.current >= 0 && !suppressHistory) {
        const matches = matchingHistoryEntries(historyRef.current, draftRef.current ?? "");
        if (historyIndexRef.current <= 0 || matches.length === 0) {
          historyIndexRef.current = -1;
          // Restore the draft the user was typing before they entered history.
          const draft = draftRef.current ?? "";
          draftRef.current = null;
          applyEdit(draft, draft.length);
          return;
        }
        const nextIdx = Math.min(historyIndexRef.current - 1, matches.length - 1);
        historyIndexRef.current = nextIdx;
        const msg = matches[matches.length - 1 - nextIdx]!;
        applyEdit(msg, msg.length, /* keepHistory */ true);
        return;
      }

      if (match.action === "newline" || match.action === "submit") {
        if (match.action === "newline") {
          // Replace selected text with the newline.
          const range = getSelectionRange();
          if (range) {
            const [start, end] = range;
            clearSelection();
            applyEdit(value.slice(0, start) + "\n" + value.slice(end), start + 1);
          } else {
            applyEdit(value.slice(0, cursorPos) + "\n" + value.slice(cursorPos), cursorPos + 1);
          }
        } else {
          if (value.trim()) {
            // Never record input that carries an Agav API key in prompt history:
            // the key would persist in plaintext and be recallable with Up-arrow.
            // Covers a /login carrying a key AND a bare key pasted into the text
            // (e.g. repeat-paste expansion). These inputs should not be remembered.
            if (!submissionCarriesApiKey(value)) {
              sessionSubmittedRef.current = [
                ...sessionSubmittedRef.current.filter((h) => h !== value),
                value,
              ];
              const deduped = historyRef.current.filter((h) => h !== value);
              deduped.push(value);
              historyRef.current = deduped;
              historyIndexRef.current = -1;
              draftRef.current = null;
              const saveSeq = ++historySaveSeqRef.current;
              pendingMergedRef.current = null;
              // Existing test suites mock savePromptHistory to return undefined
              // (not a Promise or array); Promise.resolve + Array.isArray keep
              // those mocks working and skip updates on unreadable-file aborts.
              Promise.resolve(savePromptHistory(value)).then((merged) => {
                if (historySaveSeqRef.current !== saveSeq || !Array.isArray(merged)) return;
                if (historyIndexRef.current === -1) {
                  historyRef.current = normalizePromptHistory(merged);
                } else {
                  // Mid-recall: keep it and apply when the next recall starts (historyUp).
                  pendingMergedRef.current = merged;
                }
              });
            } else {
              historyIndexRef.current = -1;
              draftRef.current = null;
            }
            resetEditHistory();
            // No caret reset here. The parent clears the buffer only once it
            // has accepted the message, and the clamp above follows it down to
            // zero when it does. Resetting optimistically stranded the caret at
            // the start of text the parent had decided to keep — where
            // backspace has nothing before it and does nothing at all.
            onSubmit(value);
          }
        }
        return;
      }

      // Bound special keys should not become literal input when their defaults are replaced.
      if (key.return || key.escape || key.upArrow || key.downArrow) {
        clearSelection();
        return;
      }

      if (key.backspace) {
        if (deleteSelection()) {
          setSelectedSuggestion(0);
          return;
        }
        if (cursorPos > 0) {
          // Check if cursor is right after an attachment label like "<<Pasted #1: ...>>"
          const textBefore = value.slice(0, cursorPos);
          const labelMatch = textBefore.match(ATTACHMENT_BEFORE_CURSOR_RE);
          if (labelMatch && onRemoveAttachment) {
            const labelStart = cursorPos - labelMatch[0].length;
            applyEdit(value.slice(0, labelStart) + value.slice(cursorPos), labelStart);
            onRemoveAttachment(Number(labelMatch[1]));
          } else {
            const prev = prevGraphemeOffset(value, cursorPos);
            applyEdit(value.slice(0, prev) + value.slice(cursorPos), prev);
          }
          setSelectedSuggestion(0);
        }
        return;
      }

      if (key.delete) {
        if (deleteSelection()) {
          setSelectedSuggestion(0);
          return;
        }
        if (cursorPos < value.length) {
          const textAfter = value.slice(cursorPos);
          const labelMatch = textAfter.match(ATTACHMENT_AFTER_CURSOR_RE);
          if (labelMatch && onRemoveAttachment) {
            applyEdit(value.slice(0, cursorPos) + value.slice(cursorPos + labelMatch[0].length), cursorPos);
            onRemoveAttachment(Number(labelMatch[1]));
          } else {
            const next = nextGraphemeOffset(value, cursorPos);
            applyEdit(value.slice(0, cursorPos) + value.slice(next), cursorPos);
          }
          setSelectedSuggestion(0);
        }
        return;
      }

      if (key.leftArrow) {
        clearSelection();
        moveCaret(prevGraphemeOffset(value, cursorPos));
        return;
      }
      if (key.rightArrow) {
        clearSelection();
        moveCaret(nextGraphemeOffset(value, cursorPos));
        return;
      }

      if (key.tab) {
        return;
      }

      // Character input — pastes are handled by usePaste in use-paste-handler,
      // except on terminals without bracketed paste, where the whole chunk
      // arrives here and must still be inserted verbatim.
      if (input && !key.ctrl && !key.meta && !key.super && !isEscapeResidue(input)) {
        // If text is selected, replace it with the typed character.
        const range = getSelectionRange();
        if (range) {
          const [start, end] = range;
          clearSelection();
          applyEdit(value.slice(0, start) + input + value.slice(end), start + input.length);
        } else {
          const isTyping = input.length === 1 || Array.from(segmenter.segment(input)).length === 1;
          applyEdit(value.slice(0, cursorPos) + input + value.slice(cursorPos), cursorPos + input.length, false, isTyping);
        }
        setSelectedSuggestion(0);
      }
    },
    { isActive: !disabled && !readOnly },
  );

  if (disabled) return null;

  if (!isRawModeSupported) {
    return (
      <Box>
        <Text dimColor>Interactive input not supported in this terminal.</Text>
      </Box>
    );
  }

  // Ink's stdout, not the process's: this is the surface the renderer lays the
  // rows out into, and a click is turned back into a buffer offset through this
  // same wrap table. Measuring against a different width would put the caret
  // somewhere other than where the user aimed.
  const cols = stdout?.columns || 80;
  const lockPrefix = agentLock ? `${agentLock} › ` : "";
  const shellMode = text.trimStart().startsWith("!");
  const shellPrefix = "Shell › ";
  const prefixWidth = shellMode ? stringWidth(shellPrefix) : agentLock ? stringWidth(lockPrefix) : DEFAULT_PREFIX_WIDTH;
  const usable = Math.max(1, cols - prefixWidth);

  const wrappedLines = wrapPrompt(text, usable);
  const currentRow = caretRow(wrappedLines, cursorPos);
  const maxRows = Math.max(1, Math.min(8, Math.floor((stdout?.rows || 24) / 3)));
  const viewStart = Math.max(0, Math.min(
    viewportStartRef.current,
    currentRow,
    wrappedLines.length - maxRows,
  ));
  const startRow = Math.max(viewStart, currentRow - maxRows + 1);
  viewportStartRef.current = startRow;
  const visibleLines = wrappedLines.slice(startRow, startRow + maxRows);
  wrappedLinesRef.current = visibleLines;
  const isMultiline = wrappedLines.length > 1;
  const newlineKey = formatUsableKeybinding(keybindings, "newline", enhancedKeyboard);

  // ---------------------------------------------------------------------------
  // Mouse handlers for caret placement and drag-to-select.
  //
  // Which row was hit comes from the handler being bound to that row, not from
  // the mouse's `y`. The two do not agree: a frame taller than the terminal has
  // scrolled by the time it is on screen, so a row's laid-out `y` is not the
  // terminal row it is printed on, and subtracting one from the other is off by
  // however far the frame scrolled. Nothing scrolls sideways, so `x` is sound.
  //
  // The wrapped line already knows the buffer offset it starts at — the same
  // table the caret is drawn from, so what the user aims at and what they get
  // are the same thing by construction, wrapping and all.
  // ---------------------------------------------------------------------------

  /** Mouse-down: start a potential selection. */
  const handleRowMouseDown = (line: WrappedLine) => (event: MouseEventData) => {
    const offset = snapOutOfAttachment(text, eventToOffset(event, line));
    const now = Date.now();
    const MULTI_CLICK_MS = 400;

    if (now - lastClickTimeRef.current < MULTI_CLICK_MS) {
      clickCountRef.current = (clickCountRef.current % 3) + 1;
    } else {
      clickCountRef.current = 1;
    }
    lastClickTimeRef.current = now;

    if (clickCountRef.current === 2) {
      // Double-click: select the word under the cursor.
      const [start, end] = wordBoundsAt(offset);
      if (start !== end) {
        selAnchorRef.current = start;
        selFocusRef.current = end;
        moveCaret(end);
      }
    } else if (clickCountRef.current === 3) {
      // Triple-click: select the entire buffer (like a single "line" for the prompt).
      selAnchorRef.current = 0;
      selFocusRef.current = text.length;
      moveCaret(text.length);
    } else {
      // Single click: begin a potential drag selection.
      selAnchorRef.current = offset;
      selFocusRef.current = offset;
      draggingRef.current = false;
    }

    event.stopPropagation?.();
  };

  /**
   * Mouse-move (drag) on the container: extend the selection from the anchor.
   * This handler lives on the parent `<Box>` wrapping all rows so that a drag
   * that crosses wrapped-line boundaries still resolves correctly.
   */
  const handleContainerMouseMove = (event: MouseEventData) => {
    if (event.button !== 0 || selAnchorRef.current === null) return;
    const offset = snapOutOfAttachment(liveRef.current.value, eventToOffsetAuto(event, wrappedLinesRef.current));
    draggingRef.current = true;
    selFocusRef.current = offset;
    moveCaret(offset);
    event.stopPropagation?.();
  };

  /**
   * Mouse-up on the container: copy any active selection to the clipboard.
   * Unlike `onClick` (which requires press and release on the same node),
   * `onMouseUp` fires on every release regardless of where the press started,
   * so cross-row drag selections are properly handled.
   */
  const handleContainerMouseUp = (event: MouseEventData) => {
    if (draggingRef.current) {
      copySelectionToClipboard();
      draggingRef.current = false;
    } else if (clickCountRef.current >= 2) {
      // Double/triple-click: selection was set in mouseDown, copy now.
      copySelectionToClipboard();
    }
    event.stopPropagation?.();
  };

  /**
   * Click (press + release on the same node): opens the attachment under the
   * click if there is one, otherwise positions the caret. Selection copy is
   * handled by the container-level mouseUp handler.
   */
  const handleRowClick = (line: WrappedLine) => (event: MouseEventData) => {
    if (!draggingRef.current && clickCountRef.current <= 1) {
      const rawOffset = eventToOffset(event, line);
      const tileId = onOpenAttachment ? attachmentTileAt(text, rawOffset) : null;
      if (tileId !== null) {
        onOpenAttachment!(tileId);
        event.stopPropagation?.();
        return;
      }
      const offset = snapOutOfAttachment(text, rawOffset);
      clearSelection();
      moveCaret(offset);
    }
    event.stopPropagation?.();
  };

  return (
    // `flexGrow` so the rows span the full width they are drawn across rather
    // than shrink-wrapping the text: the blank space to the right of a line is
    // where anyone clicks to put the caret at its end, and a box that stops at
    // the last character is not there to be clicked.
    <Box flexDirection="column" flexGrow={1}>
      <Box
        flexDirection="column"
        ref={linesRef}
        onMouseMove={handleContainerMouseMove}
        onMouseUp={handleContainerMouseUp}
      >
      {visibleLines.map((wl, i) => {
        const lineStart = wl.offset;
        const lineEnd = lineStart + wl.text.length;
        const cursorInLine = startRow + i === currentRow;

        const renderPrefix = (isFirst: boolean) => {
          if (!isFirst) return <Text dimColor>{" ".repeat(prefixWidth)}</Text>;
          if (shellMode) return <Text bold color="yellow">{shellPrefix}</Text>;
          if (agentLock) return <Text bold color="magenta">{lockPrefix}</Text>;
          return <Text bold color="green">{"❯ "}</Text>;
        };

        // Selection range clamped to this wrapped line.
        const sel = getSelectionRange();
        const selStart = sel ? Math.max(sel[0] - lineStart, 0) : 0;
        const selEnd = sel ? Math.min(sel[1] - lineStart, wl.text.length) : 0;
        const hasSelection = sel !== null && selStart < selEnd;

        const rowHandlers = {
          onClick: handleRowClick(wl),
          onMouseDown: handleRowMouseDown(wl),
        };

        if (!text && wl.isFirst) {
          return (
            <Box key={i} {...rowHandlers}>
              {renderPrefix(true)}
              <Text inverse> </Text>
              <Text dimColor>{agentLock ? `Ask ${agentLock}...` : "Type a message..."}</Text>
            </Box>
          );
        }

        // When there is a selection, render it with inverse highlighting.
        // The block cursor is suppressed while a selection is active — the
        // selection itself shows where the focus is.
        if (hasSelection) {
          const before = wl.text.slice(0, selStart);
          const selected = wl.text.slice(selStart, selEnd);
          const after = wl.text.slice(selEnd);
          return (
            <Box key={i} {...rowHandlers}>
              {renderPrefix(i === 0)}
              <Text>{before}</Text>
              <Text inverse color="cyan">{selected}</Text>
              <Text>{after}</Text>
            </Box>
          );
        }

        if (cursorInLine) {
          const col = cursorPos - lineStart;
          const before = wl.text.slice(0, col);
          const { grapheme: ch, length: chLen } = col < wl.text.length
            ? graphemeAt(wl.text, col)
            : { grapheme: " ", length: 1 };
          const after = col < wl.text.length ? wl.text.slice(col + chLen) : "";
          // Show the ghost argument hint only on the last visible line, past all
          // typed text (the caret sits on the synthetic trailing space). The hint
          // only triggers for a single short `/command ` line, so this is safe.
          const showInlineHint = inlineArgumentHint && i === visibleLines.length - 1 && after.length === 0;
          return (
            <Box key={i} {...rowHandlers}>
              {renderPrefix(i === 0)}
              <Text>{before}</Text>
              <Text inverse>{ch}</Text>
              <Text>{after}</Text>
              {showInlineHint && <Text dimColor>{inlineArgumentHint}</Text>}
            </Box>
          );
        }

        return (
          <Box key={i} {...rowHandlers}>
            {renderPrefix(i === 0)}
            <Text>{wl.text || " "}</Text>
          </Box>
        );
      })}
      </Box>
      {hasCommandSuggestions && (() => {
        const maxVisible = 8;
        const total = matchingCommands.length;
        const scrollStart = Math.max(0, Math.min(selectedSuggestion - Math.floor(maxVisible / 2), total - maxVisible));
        const visible = matchingCommands.slice(scrollStart, scrollStart + maxVisible);
        return (
          <Box flexDirection="column">
            {visible.map((cmd, vi) => {
              const i = scrollStart + vi;
              const isSelected = i === selectedSuggestion;
              const isAgent = cmd.category === "agent";
              const selectedColor = isAgent ? "magenta" : "cyan";
              const displayDesc = isAgent ? cmd.description.replace("[agent] ", "") : cmd.description;
              return (
                // Mouse completion always inserts text, even for autoSubmit commands.
                <Text key={cmd.name} onMouseMove={readOnly || disabled ? undefined : pointerSelect(() => setSelectedSuggestion(i))} onClick={clickSuggestion(() => completeSuggestionText(`/${cmd.name} `))}>
                  <Text dimColor={!isSelected}>{"  "}</Text>
                  <Text color={isSelected ? selectedColor : undefined} bold={isSelected} inverse={isSelected}>
                    {` /${cmd.name} `}
                  </Text>
                  {isAgent && <Text dimColor color={isSelected ? "magenta" : undefined}>[agent] </Text>}
                  <Text dimColor={!isSelected} color={isSelected ? "white" : undefined}> {displayDesc}</Text>
                  {isSelected && cmd.argumentHint && <Text dimColor>{"  "}{cmd.argumentHint}</Text>}
                </Text>
              );
            })}
            {total > maxVisible && (
              <Text dimColor>{"  "}{scrollStart + 1}-{Math.min(scrollStart + maxVisible, total)} of {total}</Text>
            )}
          </Box>
        );
      })()}
      {hasArgSuggestions && (
        <Box flexDirection="column">
          {matchingArgs.map((arg, i) => {
            const isSelected = i === selectedSuggestion;
            return (
              <Text key={arg.name} onMouseMove={readOnly || disabled ? undefined : pointerSelect(() => setSelectedSuggestion(i))} onClick={clickSuggestion(() => completeSuggestionText(`/${argCommand} ${arg.name} `))}>
                <Text dimColor={!isSelected}>{"  "}</Text>
                <Text color={isSelected ? (isAgentArg ? "magenta" : "cyan") : undefined} bold={isSelected} inverse={isSelected}>
                  {` ${arg.name} `}
                </Text>
                {arg.description !== undefined && <Text dimColor={!isSelected} color={isSelected ? "white" : undefined}> {arg.description}</Text>}
              </Text>
            );
          })}
        </Box>
      )}
      {hasFileSuggestions && activeFileToken && (
        <Box flexDirection="column">
          {fileSuggestions.map((suggestion, i) => {
            const isSelected = i === selectedSuggestion;
            return (
              <Text key={suggestion.path} onMouseMove={readOnly || disabled ? undefined : pointerSelect(() => setSelectedSuggestion(i))} onClick={clickSuggestion(() => completeFileSuggestion(suggestion, activeFileToken))}>
                <Text dimColor>{"  "}</Text>
                <Text color={isSelected ? "cyan" : undefined} bold={isSelected} inverse={isSelected}>
                  {` @${suggestion.path}${suggestion.isDirectory ? "/" : ""} `}
                </Text>
                <Text dimColor>{suggestion.isDirectory ? " directory" : " file"}</Text>
              </Text>
            );
          })}
        </Box>
      )}
      {wrappedLines.length > maxRows && (
        <Text dimColor>  rows {startRow + 1}-{startRow + visibleLines.length} of {wrappedLines.length} · ↑↓ to navigate</Text>
      )}
      {canExpandPaste && (
        <Text dimColor>  paste again to expand</Text>
      )}
      {attachmentWarning && (
        <Text color="yellow">  ⚠ {attachmentWarning}</Text>
      )}
      {isMultiline && (
        <Box marginTop={1}>
          <Text dimColor>  ↑↓ move · {formatKeybinding(keybindings, "submit")} send{newlineKey ? ` · ${newlineKey} newline` : ""}</Text>
        </Box>
      )}
    </Box>
  );
}
