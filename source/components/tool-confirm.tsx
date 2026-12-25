import React from "react";
import { Box, Text, ScrollBox, useInput, usePaste, useStdout, type DOMElement, type MouseEventData } from "../ink/index.js";
import type { ScrollBoxControls } from "../ink/index.js";
import wrapText from "../ink/wrap-text.js";
import { getToolLabel, getToolSummary, getMcpServerName } from "../utils/tool-labels.js";
import { countDiffChanges, type DiffLine } from "../utils/diff.js";
import type { QueuePosition } from "../agent/confirmation-queue.js";
import { getTheme } from "../config/theme.js";
import { KeybindingResolver, normalizeKeyEvent, type Keybindings } from "../config/keybindings.js";
import { terminalToolValue } from "../utils/display-path.js";
import { resolveShellCwd } from "../utils/shell-cwd.js";
import { describeBackgroundConfirmation, detailViewport, parseBackgroundConfirmInput } from "./background-confirmation.js";
import { type ConfirmResult, MAX_FEEDBACK_LENGTH, countGraphemes, truncateGraphemes } from "../agent/loop.js";
import { isEscapeResidue } from "./input-prompt.js";
import { formatKeys } from "../utils/key-labels.js";
import { writeClipboard } from "../ink/termio/clipboard.js";
import stringWidth from "string-width";
import { checkWrite, formatWorkspaceWarning } from "../utils/workspace-guard.js";
import ConfirmControl, { useConfirmSurface } from "./confirm-control.js";
import { HoverText, usePointerMotion } from "./hover-text.js";

/** Write tools whose targets get an outside-the-project warning line. */
const WARN_TOOLS = new Set(["write_file", "edit_file", "edit_notebook"]);

/** Preserve line breaks, but display other terminal controls as text. */
function visibleCommand(command: string): string {
  return command.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Represents the user's approval decision for a tool request. */
export type ConfirmChoice = ConfirmResult;

interface Props {
  toolName: string;
  input: Record<string, unknown>;
  diffLines?: DiffLine[];
  mcpServerName?: string;
  onConfirm: (choice: ConfirmChoice) => void;
  subagentTask?: string;
  explicitApprovalOnly?: boolean;
  /** The org floor turns Always into a one-shot approval, so the control says so. */
  alwaysApprovesOnce?: boolean;
  keybindings: Keybindings;
  /** Informational one-line warning, e.g. a write target outside the project. */
  warning?: string;
  detachAvailable?: boolean;
  /** Terminal rows the prompt may fill, after what the app shows under it. */
  availableRows?: number;
  /** This prompt's place among the queued ones, shown only when others are waiting. */
  queuePosition?: QueuePosition | null;
}

// ---------------------------------------------------------------------------
// Grapheme-cluster helpers for caret movement, selection, and editing.
// ---------------------------------------------------------------------------

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function prevGraphemeOffset(text: string, pos: number): number {
  if (pos <= 0) return 0;
  const before = text.slice(0, pos);
  let lastStart = 0;
  for (const { index } of segmenter.segment(before)) {
    lastStart = index;
  }
  return lastStart;
}

function nextGraphemeOffset(text: string, pos: number): number {
  if (pos >= text.length) return text.length;
  for (const { segment, index } of segmenter.segment(text)) {
    if (index >= pos) {
      return index + segment.length;
    }
  }
  return text.length;
}

function graphemeAt(text: string, pos: number): { grapheme: string; length: number } {
  for (const { segment, index } of segmenter.segment(text)) {
    if (index >= pos) {
      return { grapheme: segment, length: segment.length };
    }
  }
  return { grapheme: " ", length: 1 };
}

function wordBoundsAt(text: string, offset: number): [number, number] {
  if (offset < 0 || offset >= text.length || !/\w/.test(text[offset]!)) return [offset, offset];
  let start = offset;
  while (start > 0 && /\w/.test(text[start - 1]!)) start--;
  let end = offset;
  while (end < text.length && /\w/.test(text[end]!)) end++;
  return [start, end];
}

/** Prompts the user to approve or reject a pending tool action. */
export default function ToolConfirm({ toolName, input, diffLines, mcpServerName, onConfirm, subagentTask, explicitApprovalOnly, alwaysApprovesOnce, keybindings, warning, detachAvailable, availableRows, queuePosition }: Props) {
  const detachResolver = React.useRef(new KeybindingResolver(keybindings, ["detachSession"]));
  const keyResolver = React.useRef(new KeybindingResolver(keybindings, ["cancel", "submit", "clearInput", "deleteWordBackward"]));
  usePointerMotion();
  const { stdout } = useStdout();
  const [{ rows, columns }, setSize] = React.useState(() => ({ rows: stdout.rows || 24, columns: stdout.columns || 80 }));
  const [expandedInput, setExpandedInput] = React.useState<Props["input"]>();
  const detailScroll = React.useRef<ScrollBoxControls | null>(null);
  const [detailPosition, setDetailPosition] = React.useState<{ input: Props["input"]; offset: number }>();
  const detailOffset = detailPosition?.input === input ? detailPosition.offset : Number.POSITIVE_INFINITY;
  const updateDetailOffset = (offset: number) => {
    setDetailPosition({ input, offset });
  };
  const diffScroll = React.useRef<ScrollBoxControls | null>(null);
  const [diffPosition, setDiffPosition] = React.useState<{ input: Props["input"]; offset: number }>();
  const diffOffset = diffPosition?.input === input ? diffPosition.offset : Number.POSITIVE_INFINITY;
  const updateDiffOffset = (offset: number) => {
    setDiffPosition({ input, offset });
  };
  const [isFeedbackMode, setIsFeedbackMode] = React.useState(false);
  const feedbackModeRef = React.useRef(false);
  const [, bumpCursor] = React.useState(0);

  const liveRef = React.useRef({ value: "", cursor: 0 });
  const selAnchorRef = React.useRef<number | null>(null);
  const selFocusRef = React.useRef<number | null>(null);
  const lineRef = React.useRef<DOMElement | null>(null);
  const draggingRef = React.useRef(false);
  const clickCountRef = React.useRef(0);
  const lastClickTimeRef = React.useRef(0);

  const getSelectionRange = (): [number, number] | null => {
    const a = selAnchorRef.current;
    const f = selFocusRef.current;
    if (a === null || f === null || a === f) return null;
    return a < f ? [a, f] : [f, a];
  };

  const clearSelection = () => {
    selAnchorRef.current = null;
    selFocusRef.current = null;
    draggingRef.current = false;
  };

  const applyEdit = (nextValue: string, nextCursor: number) => {
    liveRef.current = { value: nextValue, cursor: nextCursor };
    bumpCursor((n) => n + 1);
  };

  const moveCaret = (nextCursor: number) => {
    liveRef.current.cursor = nextCursor;
    bumpCursor((n) => n + 1);
  };

  const deleteSelection = (): boolean => {
    const range = getSelectionRange();
    if (!range) return false;
    const [start, end] = range;
    const val = liveRef.current.value;
    applyEdit(val.slice(0, start) + val.slice(end), start);
    clearSelection();
    return true;
  };

  const copySelectionToClipboard = () => {
    const range = getSelectionRange();
    if (!range) return;
    const [start, end] = range;
    const selected = liveRef.current.value.slice(start, end);
    if (selected && stdout) {
      try {
        writeClipboard(stdout, selected);
      } catch {}
    }
  };

  React.useEffect(() => {
    const resize = () => setSize({ rows: stdout.rows || 24, columns: stdout.columns || 80 });
    stdout.on("resize", resize);
    return () => { stdout.off("resize", resize); };
  }, [stdout]);

  usePaste((text) => {
    if (feedbackModeRef.current && text) {
      const normalized = text.replace(/[\r\n]+/g, " ");
      const range = getSelectionRange();
      const val = liveRef.current.value;
      const cur = Math.min(liveRef.current.cursor, val.length);
      const selStart = range ? range[0] : cur;
      const selEnd = range ? range[1] : cur;

      const before = val.slice(0, selStart);
      const after = val.slice(selEnd);
      const retainedGraphemes = countGraphemes(before) + countGraphemes(after);
      const availableGraphemes = Math.max(0, MAX_FEEDBACK_LENGTH - retainedGraphemes);
      if (availableGraphemes > 0) {
        const toInsert = truncateGraphemes(normalized, availableGraphemes);
        if (toInsert.length > 0) {
          clearSelection();
          applyEdit(before + toInsert + after, selStart + toInsert.length);
        }
      }
    }
  });

  // Background approval is reusable and runs unsandboxed, so show the spec in full.
  const background = toolName === "run_background_job" ? parseBackgroundConfirmInput(input) : undefined;
  const shellCommand = (toolName === "run_command" || toolName === "skill_shell_block") && typeof input.command === "string"
    ? input.command
    : undefined;
  const commandExpanded = shellCommand !== undefined && expandedInput === input;
  const toggleCommand = () => {
    setDetailPosition(undefined);
    setExpandedInput(commandExpanded ? undefined : input);
  };
  const clickCommand = (event: MouseEventData) => {
    if (event.button !== 0 || event.ctrl || event.alt || event.shift) return;
    event.stopPropagation?.();
    toggleCommand();
  };

  // Keys and clicks share these, so a click does exactly what its shortcut does.
  const approve = () => onConfirm("yes");
  const deny = () => onConfirm("no");
  const startFeedback = () => {
    if (background) return;
    clearSelection();
    applyEdit("", 0);
    feedbackModeRef.current = true;
    setIsFeedbackMode(true);
  };
  const approveAlways = () => {
    if (!explicitApprovalOnly) onConfirm("always");
  };
  const submitFeedback = () => {
    const trimmed = liveRef.current.value.trim();
    onConfirm(trimmed ? { choice: "no", feedback: trimmed } : "no");
  };
  const cancelFeedback = () => {
    clearSelection();
    applyEdit("", 0);
    feedbackModeRef.current = false;
    setIsFeedbackMode(false);
  };

  const surface = useConfirmSurface(input, `${toolName}:${isFeedbackMode}:${Boolean(explicitApprovalOnly)}:${commandExpanded}`);

  useInput((rawChar, rawKey) => {
    const { input: char, key } = normalizeKeyEvent(rawChar, rawKey);
    if (!feedbackModeRef.current && shellCommand !== undefined && (char === "e" || char === "E") &&
        !key.ctrl && !key.meta && !key.super && !key.hyper) {
      if (key.eventType !== "release" && key.eventType !== "repeat") toggleCommand();
      return;
    }
    const detachMatch = detachResolver.current.feed(char, key);
    if (detachMatch.pending || detachMatch.action) return;

    if (feedbackModeRef.current) {
      const match = keyResolver.current.feed(char, key);
      if (match.pending) return;

      const val = liveRef.current.value;
      const cursorPos = Math.min(liveRef.current.cursor, val.length);

      // Shift+Arrow: extend or create selection
      if (key.shift && (key.leftArrow || key.rightArrow)) {
        if (selAnchorRef.current === null) {
          selAnchorRef.current = cursorPos;
          selFocusRef.current = cursorPos;
        }
        const next = key.leftArrow
          ? prevGraphemeOffset(val, cursorPos)
          : nextGraphemeOffset(val, cursorPos);
        selFocusRef.current = next;
        moveCaret(next);
        if (selAnchorRef.current === next) clearSelection();
        return;
      }

      // Shift+Home / Shift+End
      if (key.shift && key.home) {
        if (selAnchorRef.current === null) {
          selAnchorRef.current = cursorPos;
        }
        selFocusRef.current = 0;
        moveCaret(0);
        if (selAnchorRef.current === 0) clearSelection();
        return;
      }
      if (key.shift && key.end) {
        if (selAnchorRef.current === null) {
          selAnchorRef.current = cursorPos;
        }
        selFocusRef.current = val.length;
        moveCaret(val.length);
        if (selAnchorRef.current === val.length) clearSelection();
        return;
      }

      // Ctrl+A: Select All
      if (key.ctrl && (char === "a" || char === "A")) {
        if (val.length > 0) {
          selAnchorRef.current = 0;
          selFocusRef.current = val.length;
          moveCaret(val.length);
        }
        return;
      }

      // Ctrl+C: Copy selection if any, else cancel feedback mode
      if (key.ctrl && (char === "c" || char === "C")) {
        const range = getSelectionRange();
        if (range) {
          copySelectionToClipboard();
          return;
        }
        cancelFeedback();
        return;
      }

      // Ctrl+X: Cut selection to clipboard
      if (key.ctrl && (char === "x" || char === "X")) {
        const range = getSelectionRange();
        if (range) {
          copySelectionToClipboard();
          deleteSelection();
          return;
        }
      }

      // Cancel: Escape
      if (match.action === "cancel" || key.escape) {
        cancelFeedback();
        return;
      }

      // Submit: Enter
      if (match.action === "submit" || key.return) {
        submitFeedback();
        return;
      }

      // Clear input: Ctrl+U
      if (match.action === "clearInput") {
        clearSelection();
        applyEdit("", 0);
        return;
      }

      // Delete word backward: Ctrl+W
      if (match.action === "deleteWordBackward") {
        if (deleteSelection()) return;
        const before = val.slice(0, cursorPos);
        const wordStart = before.search(/\s*\S+\s*$/);
        const start = wordStart < 0 ? 0 : wordStart;
        applyEdit(val.slice(0, start) + val.slice(cursorPos), start);
        return;
      }

      // Backspace
      if (key.backspace) {
        if (deleteSelection()) return;
        if (cursorPos > 0) {
          const prev = prevGraphemeOffset(val, cursorPos);
          applyEdit(val.slice(0, prev) + val.slice(cursorPos), prev);
        }
        return;
      }

      // Delete
      if (key.delete) {
        if (deleteSelection()) return;
        if (cursorPos < val.length) {
          const next = nextGraphemeOffset(val, cursorPos);
          applyEdit(val.slice(0, cursorPos) + val.slice(next), cursorPos);
        }
        return;
      }

      // Left / Right arrows
      if (key.leftArrow) {
        clearSelection();
        moveCaret(prevGraphemeOffset(val, cursorPos));
        return;
      }
      if (key.rightArrow) {
        clearSelection();
        moveCaret(nextGraphemeOffset(val, cursorPos));
        return;
      }

      // Home / End
      if (key.home) {
        clearSelection();
        moveCaret(0);
        return;
      }
      if (key.end || (key.ctrl && (char === "e" || char === "E"))) {
        clearSelection();
        moveCaret(val.length);
        return;
      }

      // Bound special keys to ignore
      if (key.upArrow || key.downArrow || key.tab) {
        return;
      }

      // Character typing
      if (char && !key.ctrl && !key.meta && !key.super && !isEscapeResidue(char)) {
        const range = getSelectionRange();
        const selStart = range ? range[0] : cursorPos;
        const selEnd = range ? range[1] : cursorPos;

        const before = val.slice(0, selStart);
        const after = val.slice(selEnd);
        const retainedGraphemes = countGraphemes(before) + countGraphemes(after);
        const availableGraphemes = Math.max(0, MAX_FEEDBACK_LENGTH - retainedGraphemes);
        if (availableGraphemes > 0) {
          const toInsert = truncateGraphemes(char, availableGraphemes);
          if (toInsert.length > 0) {
            clearSelection();
            applyEdit(before + toInsert + after, selStart + toInsert.length);
          }
        }
        return;
      }
      return;
    }

    if ((background || commandExpanded) && (key.upArrow || key.downArrow)) {
      detailScroll.current?.scrollBy(key.upArrow ? 1 : -1);
      return;
    }
    // Set only while the diff overflows its region and is shown in a ScrollBox.
    if (diffScroll.current && (key.upArrow || key.downArrow)) {
      diffScroll.current.scrollBy(key.upArrow ? 1 : -1);
      return;
    }
    const match = keyResolver.current.feed(char, key);
    if (match.pending) return;
    if (char === "y" || char === "Y" || match.action === "submit") {
      approve();
    } else if (char === "n" || char === "N" || match.action === "cancel") {
      deny();
    } else if (char === "d" || char === "D") {
      startFeedback();
    } else if (char === "a" || char === "A") {
      approveAlways();
    }
  });

  const prefixWidth = stringWidth("Feedback for agent: ");

  const eventToOffset = (event: MouseEventData): number => {
    const row = lineRef.current;
    if (!row || row.internal_x === undefined) return liveRef.current.value.length;
    const text = liveRef.current.value;
    const colX = Math.max(0, event.x - row.internal_x - prefixWidth);
    let offset = 0;
    let width = 0;
    for (const { segment, index } of segmenter.segment(text)) {
      const segWidth = stringWidth(segment);
      if (width + segWidth > colX) {
        return colX - width < segWidth - (colX - width) ? index : index + segment.length;
      }
      width += segWidth;
      offset = index + segment.length;
    }
    return offset;
  };

  const handleMouseDown = (event: MouseEventData) => {
    const offset = eventToOffset(event);
    const now = Date.now();
    const isMultiClick = now - lastClickTimeRef.current < 400;
    lastClickTimeRef.current = now;
    clickCountRef.current = isMultiClick ? (clickCountRef.current % 3) + 1 : 1;

    if (clickCountRef.current === 2) {
      const text = liveRef.current.value;
      const [start, end] = wordBoundsAt(text, offset);
      if (start !== end) {
        selAnchorRef.current = start;
        selFocusRef.current = end;
        moveCaret(end);
      }
      event.stopPropagation?.();
      return;
    }

    if (clickCountRef.current === 3) {
      const text = liveRef.current.value;
      selAnchorRef.current = 0;
      selFocusRef.current = text.length;
      moveCaret(text.length);
      event.stopPropagation?.();
      return;
    }

    selAnchorRef.current = offset;
    selFocusRef.current = offset;
    draggingRef.current = false;
    moveCaret(offset);
    event.stopPropagation?.();
  };

  const handleMouseMove = (event: MouseEventData) => {
    if (event.button !== 0 || selAnchorRef.current === null) return;
    const offset = eventToOffset(event);
    draggingRef.current = true;
    selFocusRef.current = offset;
    moveCaret(offset);
    event.stopPropagation?.();
  };

  const handleMouseUp = (event: MouseEventData) => {
    if (draggingRef.current || clickCountRef.current >= 2) {
      copySelectionToClipboard();
      draggingRef.current = false;
    }
    event.stopPropagation?.();
  };

  const handleClick = (event: MouseEventData) => {
    if (!draggingRef.current && clickCountRef.current <= 1) {
      const offset = eventToOffset(event);
      clearSelection();
      moveCaret(offset);
    }
    event.stopPropagation?.();
  };

  // Above the background return, so every prompt calls the same hooks in the same order.
  // Hosts that don't forward the loop's warning (the confirmation queue
  // carries no warning field) still get it: compute it here for write tools.
  const [computedWarning, setComputedWarning] = React.useState<string | undefined>(undefined);
  const targetPath = typeof input.path === "string" ? input.path : "";
  React.useEffect(() => {
    if (warning !== undefined || !WARN_TOOLS.has(toolName) || !targetPath) {
      setComputedWarning(undefined);
      return;
    }
    let cancelled = false;
    checkWrite(targetPath, process.cwd())
      .then((result) => { if (!cancelled) setComputedWarning(formatWorkspaceWarning(result)); })
      .catch(() => { });
    return () => { cancelled = true; };
  }, [warning, toolName, targetPath]);

  const detailWidth = Math.max(1, columns - 2);
  const maxDetailRows = Math.max(3, Math.floor((rows - 6) / 2));

  if (background) {
    const info = describeBackgroundConfirmation(background.action, background.spec, background.subject);
    const lines: { text: string; color?: string; bold?: boolean; dim?: boolean }[] = info.job ? [
      { text: `  Job: ${info.command}` },
      { text: `  ID: ${info.job.id}` },
      { text: `  Parent: ${info.job.parent}` },
    ] : [
      { text: `  Command: ${info.command}` },
      { text: `  Directory: ${info.cwd}` },
      { text: `  Isolation: ${info.isolation}`, color: info.unrestricted ? "red" : undefined, bold: info.unrestricted },
      ...(info.schedule ? [{ text: `  Schedule: ${info.schedule}` }] : []),
      ...info.extras.map((text) => ({ text: `  ${text}` })),
      { text: `  ${info.reuse}`, dim: true },
    ];
    const view = detailViewport(lines.map((line) => line.text), detailWidth, maxDetailRows);
    return (
      <Box flexDirection="column" paddingX={1}>
        {subagentTask && (
          <Text dimColor>Subagent "{subagentTask}" requests:</Text>
        )}
        <Text bold color="yellow">{info.label}?</Text>
        <ScrollBox height={view.rows} controls={detailScroll} scrollOffset={detailOffset} onScrollChange={updateDetailOffset}>
          {lines.map((line, i) => <Text key={i} color={line.color} bold={line.bold} dimColor={line.dim}>{line.text}</Text>)}
        </ScrollBox>
        {view.overflows && <Text dimColor>  ↑↓: Scroll details</Text>}
        <Box marginTop={view.overflows ? 0 : 1} flexWrap="wrap" key={surface.revision}>
          <ConfirmControl label="[Y]es" color="green" surface={surface} onActivate={approve} />
          <ConfirmControl label="[N]o" color="red" surface={surface} onActivate={deny} />
        </Box>
      </Box>
    );
  }
  const shownWarning = warning ?? computedWarning;

  const label = getToolLabel(toolName);
  const summary = shellCommand === undefined ? getToolSummary(toolName, input) : "";
  const commandText = commandExpanded ? visibleCommand(shellCommand) : "";
  const commandRows = commandExpanded ? wrapText(commandText, detailWidth, "hard").split("\n").length : 0;
  const mcpServer = mcpServerName ?? getMcpServerName(toolName);
  const theme = getTheme();
  const { added, removed } = countDiffChanges(diffLines ?? []);

  const shellDir = shellCommand !== undefined && typeof input.cwd === "string" ? resolveShellCwd(input.cwd) : undefined;
  /** Formats non-edit arguments into a compact confirmation preview. */
  const details = Object.entries(input)
    .filter(([k]) => k !== "old_string" && k !== "new_string" && k !== "content")
    .map(([k, v]) => {
      if (k === "cwd" && shellDir !== undefined) {
        // Show where the command starts, not the raw argument; flag directories outside the workspace.
        const text = `  in ${shellDir.dir}${shellDir.outside ? " (outside workspace)" : ""}`;
        return { key: k, text, truncated: false, warn: shellDir.outside };
      }
      const formatted = terminalToolValue(k, v);
      const truncated = formatted.length > 80;
      const val = truncated ? formatted.slice(0, 80) + "..." : formatted;
      return { key: k, text: `  ${k}: ${k === "command" && shellCommand !== undefined ? visibleCommand(val) : val}`, truncated, warn: false };
    });

  // Long diffs scroll in a region sized to the rows the rest of the prompt leaves free.
  const diffPad = (line: DiffLine) => Math.max(3, String(line.lineNo ?? 0).length);
  const diffText = (line: DiffLine) => line.type === "separator"
    ? `${" ".repeat(diffPad(line))}   ...`
    : `${line.lineNo != null ? String(line.lineNo).padStart(diffPad(line)) : " ".repeat(diffPad(line))} ${line.type === "remove" ? "- " : line.type === "add" ? "+ " : "  "}${line.text}`;
  const diffRowCounts = (diffLines ?? []).map((line) => detailViewport([diffText(line)], detailWidth, 1).contentRows);
  const wrappedRows = (text: string) => detailViewport([text], detailWidth, 1).contentRows;
  const buttonRows = isFeedbackMode
    ? wrappedRows(`Feedback for agent: ${liveRef.current.value} `) + wrappedRows(` [${formatKeys("enter")}] Submit denial  [${formatKeys("escape")}] Cancel  max ${MAX_FEEDBACK_LENGTH} characters`)
    : wrappedRows(` [Y]es  [N]o  [D]eny with feedback ${explicitApprovalOnly ? "" : alwaysApprovesOnce ? " [A]lways (this call only: org policy) " : " [A]lways (auto-accept this session) "}`);
  const chromeRows = (subagentTask ? 1 : 0) + 1 + (summary ? wrappedRows(`  ${summary}`) : 0) +
    detailViewport(details.map(({ text }) => text), detailWidth, 1).contentRows +
    (shownWarning ? wrappedRows(`  ⚠ ${shownWarning}`) : 0) + 3 + buttonRows; // diff margin, scroll hint, button margin
  // Leave room for what the app shows under the prompt; standalone, assume the conservative command budget.
  const maxDiffRows = Math.max(3, availableRows !== undefined ? availableRows - chromeRows : maxDetailRows);
  const diffView = detailViewport((diffLines ?? []).map(diffText), detailWidth, maxDiffRows);
  // The offset counts rows from the bottom, so the region starts at the top of the diff.
  const diffTopRow = Math.max(0, diffView.contentRows - diffView.rows - Math.min(diffOffset, diffView.contentRows - diffView.rows));
  let diffLinesShown = 0;
  for (let row = 0; diffLinesShown < diffRowCounts.length && row < diffTopRow + diffView.rows; diffLinesShown++) {
    row += diffRowCounts[diffLinesShown]!;
  }
  const renderDiffLine = (line: DiffLine, i: number) => {
    const pad = diffPad(line);
    const num = line.lineNo != null ? String(line.lineNo).padStart(pad) : " ".repeat(pad);

    if (line.type === "separator") {
      return <Text key={i} dimColor>{" ".repeat(pad)}   ...</Text>;
    }
    if (line.type === "remove") {
      return <Text key={i} backgroundColor={theme.diffRemoveBg} color={theme.diffRemoveFg}>{num} {"- "}{line.text}</Text>;
    }
    if (line.type === "add") {
      return <Text key={i} backgroundColor={theme.diffAddBg} color={theme.diffAddFg}>{num} {"+ "}{line.text}</Text>;
    }
    return <Text key={i} dimColor>{num} {"  "}{line.text}</Text>;
  };

  return (
    <Box flexDirection="column" paddingX={1}>
      {subagentTask && (
        <Text dimColor>Subagent "{subagentTask}" requests:</Text>
      )}
      <Text bold color="yellow" wrap="truncate-end">
        Allow {label}?
        {/* Preserve queue position and server identity before the counts when space runs out. */}
        {queuePosition && queuePosition.total > 1 ? <Text dimColor bold={false}>{` (${queuePosition.position} of ${queuePosition.total})`}</Text> : null}
        {mcpServer ? <Text dimColor bold={false}>{` (MCP: ${mcpServer})`}</Text> : null}
        {added > 0 ? <>{" "}<Text backgroundColor={theme.diffAddBg} color={theme.diffAddFg}>{`+${added}`}</Text></> : null}
        {removed > 0 ? <>{" "}<Text backgroundColor={theme.diffRemoveBg} color={theme.diffRemoveFg}>{`−${removed}`}</Text></> : null}
      </Text>
      {summary && <Text dimColor>  {summary}</Text>}
      {shellCommand === undefined ? (
        details.length > 0 && <Text dimColor>{details.map(({ text }) => text).join("\n")}</Text>
      ) : details.map(({ key, text, truncated, warn }) => key !== "command" ? <Text key={key} dimColor={!warn} color={warn ? "red" : undefined}>{text}</Text> : (
        <React.Fragment key={key}>
            <HoverText dimColor onClick={clickCommand}>{commandExpanded ? "  command:" : text}</HoverText>
            {(commandExpanded || truncated) && <Text dimColor>{commandExpanded ? "  [E] Collapse" : "  [E]xpand"}</Text>}
          {commandExpanded && (
            <>
              <ScrollBox height={Math.min(commandRows, maxDetailRows)} controls={detailScroll} scrollOffset={detailOffset} onScrollChange={updateDetailOffset}>
                <Text wrap="hard">{commandText}</Text>
              </ScrollBox>
              {commandRows > maxDetailRows && <Text dimColor>  ↑↓: Scroll command</Text>}
            </>
          )}
        </React.Fragment>
      ))}
      {shownWarning ? <Text color="yellow">  ⚠ {shownWarning}</Text> : null}

      {diffLines && diffLines.length > 0 && (diffView.overflows ? (
        <Box flexDirection="column" marginTop={1}>
          <ScrollBox height={diffView.rows} controls={diffScroll} scrollOffset={diffOffset} onScrollChange={updateDiffOffset}>
            {diffLines.map(renderDiffLine)}
          </ScrollBox>
          <Text dimColor>  ↑↓: Scroll diff ({diffLinesShown} of {diffLines.length} lines)</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {diffLines.map(renderDiffLine)}
        </Box>
      ))}

      <Box marginTop={1}>
        {isFeedbackMode ? (
          <Box flexDirection="column">
            <Box
              ref={lineRef}
              onClick={handleClick}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
            >
              <Text bold color="yellow">Feedback for agent: </Text>
              {(() => {
                const text = liveRef.current.value;
                const cursorPos = Math.min(liveRef.current.cursor, text.length);
                const sel = getSelectionRange();
                if (sel) {
                  const [start, end] = sel;
                  const before = text.slice(0, start);
                  const selected = text.slice(start, end);
                  const after = text.slice(end);
                  return (
                    <Text>
                      <Text color="cyan">{before}</Text>
                      <Text inverse color="cyan">{selected}</Text>
                      <Text color="cyan">{after}</Text>
                    </Text>
                  );
                }
                const before = text.slice(0, cursorPos);
                const { grapheme: ch, length: chLen } = cursorPos < text.length
                  ? graphemeAt(text, cursorPos)
                  : { grapheme: " ", length: 1 };
                const after = cursorPos < text.length ? text.slice(cursorPos + chLen) : "";
                return (
                  <Text>
                    <Text color="cyan">{before}</Text>
                    <Text inverse color="cyan">{ch}</Text>
                    <Text color="cyan">{after}</Text>
                  </Text>
                );
              })()}
            </Box>
            <Box flexWrap="wrap" key={surface.revision}>
              <ConfirmControl label={`[${formatKeys("enter")}] Submit denial`} color="red" surface={surface} onActivate={submitFeedback} />
              <ConfirmControl label={`[${formatKeys("escape")}] Cancel`} color="gray" surface={surface} onActivate={cancelFeedback} />
              <Text dimColor> max {MAX_FEEDBACK_LENGTH} characters</Text>
            </Box>
          </Box>
        ) : (
          <Box flexWrap="wrap" key={surface.revision}>
            <ConfirmControl label="[Y]es" color="green" surface={surface} onActivate={approve} />
            <ConfirmControl label="[N]o" color="red" surface={surface} onActivate={deny} />
            <ConfirmControl label="[D]eny with feedback" color="yellow" surface={surface} onActivate={startFeedback} />
            {!explicitApprovalOnly && (
              <ConfirmControl label={alwaysApprovesOnce ? "[A]lways (this call only: org policy)" : "[A]lways (auto-accept this session)"} color="cyan" surface={surface} onActivate={approveAlways} />
            )}
          </Box>
        )}
      </Box>
    </Box>
  );
}
