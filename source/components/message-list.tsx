import React from "react";
import { homedir } from "node:os";
import { basename, sep } from "node:path";
import type { Plan } from "../agent/planner.js";
import type { DOMElement } from "../ink/index.js";
import { Box, Text } from "../ink/index.js";
import { renderMarkdown, wrapStyled } from "./markdown-text.js";
import ClickableLine from "./clickable-line.js";
import { getMcpServerName, getToolLabel, getToolSummary, isBookkeepingTool } from "../utils/tool-labels.js";
import { getTheme, promptAccents } from "../config/theme.js";
import { noColorRequested } from "../utils/color.js";
import type { DiffLine } from "../utils/diff.js";
import type { InvocationReason } from "../providers/types.js";
import { projectRelativePath, terminalRelativePaths, toolPathValues } from "../utils/display-path.js";
import { stripAnsi, visualLen, wrapToWidth } from "../utils/wrap-text.js";
import { VERSION } from "../version.js";
import { useDetectedTargets } from "../hooks/use-detected-targets.js";
import { buildClickableLines } from "../utils/render-clickable.js";
import { targetToRefId, wrapTextToRuns } from "../utils/wrap-runs.js";
import { decodeOpenRef, encodeOpenRef, type OpenRef } from "../utils/open-ref.js";
import { completeFencedBlocks } from "../commands/copy.js";
import { locateCodeBlockRows } from "../utils/code-block-rows.js";
import { HoverText, usePointerMotion } from "./hover-text.js";
import { formatDuration } from "./status-bar.js";
import { ELAPSED_SHOW_AFTER_MS } from "./tool-call-display.js";

/** Normalized message shape used for terminal rendering. */
export interface DisplayMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool" | "banner";
  content: string;
  plan?: Plan;
  sourceText?: string;
  invocationReason?: InvocationReason;
  toolName?: string;
  toolDisplayName?: string;
  toolInput?: Record<string, unknown>;
  /** Active execution duration in ms for tool calls that met ELAPSED_SHOW_AFTER_MS. */
  toolDurationMs?: number;
  isError?: boolean;
  diffLines?: DiffLine[];
  /**
   * Skip terminal path collapsing when rendering this message. Used by commands
   * like /status whose output intentionally shows the absolute working
   * directory, which terminalRelativePaths() would otherwise rewrite to ".".
   */
  skipPathFormatting?: boolean;
  /** Render the content verbatim, never as Markdown (see CommandResult.plainText). */
  plainText?: boolean;
  /** Banner only: project directory captured at launch. */
  projectDir?: string;
}

/** Active transcript search query and 0-based active match index. */
export interface TranscriptHighlight {
  query: string;
  occurrence: number;
}

interface Props {
  messages: DisplayMessage[];
  renderPlan?: (plan: Plan) => React.ReactNode;
  toolDetailKey: string;
  columns: number;
  /** Opens/previews whatever a clickable run in the transcript resolved to. */
  onOpenRef?: (ref: OpenRef) => void;
  /** Opens the tool detail panel focused on one tool result (clicking its row). */
  onOpenToolDetail?: (id: string) => void;
  /** Copies the raw text of a fenced code block; enables the `copy` control on assistant code blocks. */
  onCopyCode?: (text: string) => void;
  /** Active transcript search highlight, when the find bar is open. */
  highlight?: TranscriptHighlight;
  /** Reports total visible match count and the active match's row offset from top of MessageList. */
  onMatchLayout?: (info: { count: number; activeRow: number | null }) => void;
}

function invertAnsi(text: string): string {
  if (noColorRequested() || !text) return text;
  return text
    .split(/(\x1b\[[0-9;]*m)/)
    .map((part, i) => (i % 2 === 1 || !part ? part : `\x1b[7m${part}\x1b[27m`))
    .join("");
}

function formatToolDuration(durationMs?: number): string {
  return durationMs !== undefined && durationMs >= ELAPSED_SHOW_AFTER_MS
    ? ` (${formatDuration(durationMs)})`
    : "";
}

function getToolVisibleLines(message: DisplayMessage, columns: number): string[] {
  const isMemoryTool = message.toolName === "save_memory";
  const label = message.toolDisplayName ?? (isMemoryTool && message.isError ? "Memory" : message.toolName ? getToolLabel(message.toolName) : "Tool");
  const mcpServer = message.toolName ? getMcpServerName(message.toolName) : undefined;
  const summary = message.toolName && message.toolInput ? getToolSummary(message.toolName, message.toolInput) : "";
  const displayContent = terminalRelativePaths(message.content, toolPathValues(message.toolInput));
  const durationSuffix = formatToolDuration(message.toolDurationMs);

  if (message.toolName === "shell") {
    const header = `${message.isError ? "✗ " : "✓ "}Shell output${message.toolDisplayName ? ` · ${message.toolDisplayName}` : ""}`;
    return [header, ...wrapToWidth(message.content || "(no output)", Math.max(10, columns))];
  }
  if (message.toolName === "image" && message.content) {
    return [`  └─ Image ${projectRelativePath(message.content)}${durationSuffix}`];
  }
  if (message.diffLines && message.diffLines.length > 0) {
    const added = message.diffLines.filter((line) => line.type === "add").length;
    const removed = message.diffLines.filter((line) => line.type === "remove").length;
    const header = `  └─ ${label}${mcpServer ? ` (MCP: ${mcpServer})` : ""}${added > 0 ? ` +${added}` : ""}${removed > 0 ? ` −${removed}` : ""}${summary ? ` ${summary}` : ""} ${displayContent}${durationSuffix}`;
    const visible = message.diffLines.slice(0, 40).map((line) => (line.type === "separator" ? "..." : line.text));
    return [header, ...visible];
  }

  const lines = displayContent.split("\n");
  const memoryName = isMemoryTool && !message.isError && typeof message.toolInput?.name === "string" ? message.toolInput.name.trim() : "";
  const memoryHint = memoryName ? `/forget ${memoryName} to remove` : "";
  const preview = memoryHint || (lines[0]?.slice(0, 120) ?? "");
  const lineCount = memoryHint ? 1 : lines.length;
  const suffix = lineCount > 1 ? ` (${lineCount} lines)` : "";
  const header = `  └─ ${label}${mcpServer ? ` (MCP: ${mcpServer})` : ""}${summary ? ` ${summary}` : ""}${suffix}${durationSuffix}`;
  if (!preview) return [header];
  const previewLine = `     ${preview}${!memoryHint && (lines.length > 1 || preview.length >= 120) ? "..." : ""}`;
  return [header, previewLine];
}

function getVisibleSearchLines(
  message: DisplayMessage,
  prevMessage: DisplayMessage | undefined,
  toolDetailKey: string,
  columns: number,
  expanded: boolean,
): { lines: string[]; rowOffset: number } {
  if (message.plan || message.role === "banner") return { lines: [], rowOffset: 0 };
  if (message.role === "user" && message.content.startsWith("▸ Plan step")) {
    return { lines: wrapToWidth(message.content, Math.max(10, columns - 2)), rowOffset: 0 };
  }
  if (message.role === "user") {
    const allLines = wrapToWidth(message.content, columns - 2);
    const collapsible = allLines.length > USER_PROMPT_COLLAPSED_ROWS + 1;
    const lines = collapsible && !expanded ? allLines.slice(0, USER_PROMPT_COLLAPSED_ROWS) : allLines;
    return { lines, rowOffset: message.invocationReason ? 2 : 1 };
  }
  if (message.role === "tool") {
    return { lines: getToolVisibleLines(message, columns), rowOffset: 0 };
  }
  if (message.role === "assistant") {
    const hadTools = prevMessage?.role === "tool" && prevMessage.toolName !== "shell";
    const displayContent = terminalRelativePaths(message.content);
    const styledText = renderMarkdown(displayContent);
    const width = Math.max(10, columns - 2);
    return {
      lines: wrapStyled(styledText, width).map(stripAnsi),
      rowOffset: hadTools && toolDetailKey ? 1 : 0,
    };
  }
  if (message.role === "system") {
    const isLong = message.content.length > 200 && !message.plainText;
    const displayContent = terminalRelativePaths(message.content);
    const styledText = isLong ? renderMarkdown(displayContent) : displayContent;
    const width = Math.max(10, columns - 2);
    return { lines: wrapStyled(styledText, width).map(stripAnsi), rowOffset: 0 };
  }
  return { lines: [], rowOffset: 0 };
}

/** Label of the clickable control shown on the first line of a fenced code block. */
export const COPY_CODE_LABEL = "copy";

/**
 * Renders markdown-rendered text as a column of `ClickableLine` rows, making
 * every detected URL/file path in it clickable. Falls back to plain
 * `renderMarkdown` output with no per-run splitting while detection is still
 * pending or found nothing — indistinguishable from today's rendering.
 */
const ClickableMarkdown = React.memo(function ClickableMarkdown({
  rawText, styledText, messageId, columns, indent, onOpenRef, dimColor, copySource, onCopyCode, activeRow,
}: { rawText: string; styledText: string; messageId: string; columns: number; indent: string; onOpenRef?: (ref: OpenRef) => void; dimColor?: boolean; copySource?: string; onCopyCode?: (text: string) => void; activeRow?: number }) {
  const theme = getTheme();
  const targets = useDetectedTargets(rawText, messageId, Boolean(onOpenRef));
  const width = Math.max(10, columns - visualLen(indent));

  // Copy text comes from the unrewritten message, numbered like `/copy code`.
  const copyBlocks = React.useMemo(() => {
    if (!onCopyCode || copySource === undefined) return [];
    const texts = completeFencedBlocks(copySource);
    return locateCodeBlockRows(rawText, styledText, width).flatMap(({ row, index }) => {
      const text = texts[index - 1];
      return text === undefined ? [] : [{ row, text }];
    });
  }, [onCopyCode, copySource, rawText, styledText, width]);
  // Hover highlighting needs pointer motion; only messages with a control ask for it.
  usePointerMotion(copyBlocks.length > 0);

  if ((targets.length === 0 || !onOpenRef) && copyBlocks.length === 0) {
    if (activeRow === undefined) {
      return <Text dimColor={dimColor}>{indent}{styledText}</Text>;
    }
    const wrapped = wrapStyled(styledText, width);
    const padIndent = " ".repeat(visualLen(indent));
    return (
      <Box flexDirection="column">
        {wrapped.map((line, i) => (
          <Text key={i} dimColor={dimColor}>
            {i === 0 ? indent : padIndent}
            {i === activeRow ? invertAnsi(line) : line}
          </Text>
        ))}
      </Box>
    );
  }

  const lines = buildClickableLines(styledText, width, onOpenRef ? targets : [], (t) => targetToRefId(t, encodeOpenRef), {
    color: theme.linkColor,
    underline: true,
  }, { dimColor });

  const handleOpen = (targetId: string) => {
    const ref = decodeOpenRef(targetId);
    if (ref) onOpenRef?.(ref);
  };

  return (
    <Box flexDirection="column">
      {lines.map((runs, i) => {
        const block = copyBlocks.find((candidate) => candidate.row === i);
        // Right-aligned on the block's first row, and only where it fits.
        const room = block ? width - visualLen(runs.map((run) => stripAnsi(run.text)).join("")) - COPY_CODE_LABEL.length : 0;
        const showCopy = block !== undefined && room >= 2;
        const baseRuns = [{ text: " ".repeat(visualLen(indent)) }, ...runs];
        if (i === 0) baseRuns[0] = { text: indent };
        const lineRuns = i === activeRow
          ? baseRuns.map((r, ri) => (ri === 0 ? r : { ...r, text: invertAnsi(r.text) }))
          : baseRuns;
        if (!showCopy) return <ClickableLine key={i} runs={lineRuns} onOpen={handleOpen} />;
        return (
          <Box key={i} flexDirection="row">
            <ClickableLine runs={[...lineRuns, { text: " ".repeat(room), copyExclude: true }]} onOpen={handleOpen} />
            <HoverText
              dimColor
              copyExclude
              onClick={(event) => {
                event.stopPropagation?.();
                onCopyCode?.(block.text);
              }}
            >{COPY_CODE_LABEL}</HoverText>
          </Box>
        );
      })}
    </Box>
  );
});

/** Rows of a user prompt shown before it collapses behind a `… N more lines` toggle. */
export const USER_PROMPT_COLLAPSED_ROWS = 12;

/**
 * Renders a user message inside its padded background band, making every
 * detected URL/file path in it clickable.
 *
 * The band is painted by writing each line followed by enough spaces to reach
 * the right edge (`wrapToWidth` guarantees each line fits in one row), so a
 * clickable run's padding must land on the SAME row it was measured for — the
 * padding is appended as a final plain run on that row rather than as a
 * separate `<Text>` sibling measured against the whole message.
 */
const UserMessage = React.memo(function UserMessage({ message, columns, onOpenRef, expanded, onToggleExpand, activeRow, boxRef }: { message: DisplayMessage; columns: number; onOpenRef?: (ref: OpenRef) => void; expanded: boolean; onToggleExpand: (id: string) => void; activeRow?: number; boxRef?: React.Ref<DOMElement> }) {
  const cols = columns;
  const usable = cols - 2;
  const targets = useDetectedTargets(message.content, message.id, Boolean(onOpenRef));

  const theme = getTheme();
  const useColor = !noColorRequested();
  const accents = promptAccents(theme);
  const backgroundColor = useColor ? theme.userBg : undefined;
  const color = useColor ? theme.userFg : undefined;
  const band = { color, backgroundColor };
  const emptyLine = " ".repeat(cols);
  const invocationText = message.invocationReason
    ? `AUTOMATION  /${message.invocationReason.source} · ${message.invocationReason.detail}`
    : undefined;

  const handleOpen = (targetId: string) => {
    const ref = decodeOpenRef(targetId);
    if (ref) onOpenRef?.(ref);
  };

  // Every line is padded out to the full width below, which only paints a
  // clean band while each one fits on a single row — `wrapToWidth` (used
  // inside `wrapTextToRuns`) guarantees that.
  const allRunLines = wrapTextToRuns(message.content, usable, onOpenRef ? targets : [], (t) => targetToRefId(t, encodeOpenRef), { color: useColor ? theme.linkColor : undefined, underline: true }, { color });
  const collapsible = allRunLines.length > USER_PROMPT_COLLAPSED_ROWS + 1;
  const hiddenCount = allRunLines.length - USER_PROMPT_COLLAPSED_ROWS;
  const runLines = collapsible && !expanded ? allRunLines.slice(0, USER_PROMPT_COLLAPSED_ROWS) : allRunLines;
  const toggleLabel = expanded ? "  … show less" : `  … ${hiddenCount} more lines`;

  return (
    <Box ref={boxRef} flexDirection="column" marginTop={1} marginBottom={1}>
      <Text {...band}>{emptyLine}</Text>
      {invocationText ? (
        <Text {...band}>
          <Text color={useColor ? accents.heading : undefined} bold>{"  AUTOMATION"}</Text>
          <Text dimColor>{`  /${message.invocationReason!.source} · ${message.invocationReason!.detail}`}</Text>
          {" ".repeat(Math.max(0, cols - visualLen(invocationText) - 2))}
        </Text>
      ) : null}
      {runLines.map((runs, i) => {
        const prefix = i === 0 ? "❯ " : "  ";
        const lineText = runs.map((r) => r.text).join("");
        const pad = Math.max(0, cols - prefix.length - visualLen(lineText));
        const prefixRun = i === 0
          ? { text: prefix, bold: true, ...band, color: useColor ? accents.marker : undefined }
          : { text: prefix, dimColor: true, ...band };
        const styledRuns = runs.map((r) => ({
          ...r,
          text: i === activeRow ? invertAnsi(r.text) : r.text,
          backgroundColor,
        }));
        const padRun = { text: " ".repeat(pad), ...band, copyExclude: true };
        return <ClickableLine key={i} runs={[prefixRun, ...styledRuns, padRun]} onOpen={handleOpen} />;
      })}
      {collapsible ? (
        <HoverText
          dimColor
          copyExclude
          {...band}
          onClick={(event) => {
            event.stopPropagation?.();
            onToggleExpand(message.id);
          }}
        >{toggleLabel}{" ".repeat(Math.max(0, cols - visualLen(toggleLabel)))}</HoverText>
      ) : null}
      <Text {...band}>{emptyLine}</Text>
    </Box>
  );
});

/** How many of the most recent tool results the tool detail panel shows. */
export const TOOL_DETAIL_RECENT_COUNT = 5;

/** Renders a diff with a capped preview in the transcript and a full view in the detail panel. */
export const DiffView = React.memo(function DiffView({ diffLines, maxLines = 40, expandKey, moreLabel = "more lines", actionLabel, activeRow }: { diffLines: DiffLine[]; maxLines?: number; expandKey?: string; moreLabel?: string; actionLabel?: string; activeRow?: number }) {
  const theme = getTheme();
  const truncated = diffLines.length > maxLines;
  const visible = truncated ? diffLines.slice(0, maxLines) : diffLines;

  const maxNum = visible.reduce(
    (max, l) => (l.lineNo != null && l.lineNo > max ? l.lineNo : max),
    0,
  );
  const pad = Math.max(3, String(maxNum).length);

  return (
    <Box flexDirection="column">
      {visible.map((line, i) => {
        const hl = (s: string) => (i === activeRow ? invertAnsi(s) : s);
        if (line.type === "separator") {
          return <Text key={i} dimColor>{" ".repeat(pad)}   {hl("...")}</Text>;
        }

        const num = line.lineNo != null
          ? String(line.lineNo).padStart(pad)
          : " ".repeat(pad);

        if (line.type === "remove") {
          return (
            <Text key={i} backgroundColor={theme.diffRemoveBg} color={theme.diffRemoveFg}>
              {num} {"- "}{hl(line.text)}
            </Text>
          );
        }

        if (line.type === "add") {
          return (
            <Text key={i} backgroundColor={theme.diffAddBg} color={theme.diffAddFg}>
              {num} {"+ "}{hl(line.text)}
            </Text>
          );
        }

        return (
          <Text key={i} dimColor>
            {num} {"  "}{hl(line.text)}
          </Text>
        );
      })}
      {truncated && (
        <Text dimColor>{"     ... "}{diffLines.length - maxLines} {moreLabel}{expandKey ? ` · ${expandKey} to view all` : actionLabel ? ` · ${actionLabel}` : ""}</Text>
      )}
    </Box>
  );
});

/** Renders a single summarized tool result entry. */
const ToolResultLine = React.memo(function ToolResultLine({ message, diffExpandKey, onOpenDetail, columns, activeRow, boxRef }: { message: DisplayMessage; diffExpandKey?: string; onOpenDetail?: () => void; columns: number; activeRow?: number; boxRef?: React.Ref<DOMElement> }) {
  const isMemoryTool = message.toolName === "save_memory";
  const label = message.toolDisplayName ?? (isMemoryTool && message.isError ? "Memory" : message.toolName ? getToolLabel(message.toolName) : "Tool");
  const mcpServer = message.toolName ? getMcpServerName(message.toolName) : undefined;
  const summary = message.toolName && message.toolInput ? getToolSummary(message.toolName, message.toolInput) : "";
  const displayContent = terminalRelativePaths(message.content, toolPathValues(message.toolInput));
  const durationSuffix = formatToolDuration(message.toolDurationMs);
  const hl = (row: number, text: string) => (activeRow === row ? invertAnsi(text) : text);

  // Direct user shell commands are terminal output, not summarized agent tools.
  // Keep their bytes literal: no markdown, path rewriting, or one-line preview.
  if (message.toolName === "shell") {
    const header = `${message.isError ? "✗ " : "✓ "}Shell output${message.toolDisplayName ? ` · ${message.toolDisplayName}` : ""}`;
    const bodyLines = activeRow !== undefined && activeRow > 0 ? wrapToWidth(message.content || "(no output)", Math.max(10, columns)) : null;
    return (
      <Box ref={boxRef} flexDirection="column" marginBottom={1}>
        <HoverText bold color={message.isError ? "red" : "yellow"} onClick={onOpenDetail}>
          {hl(0, header)}
        </HoverText>
        {bodyLines ? (
          bodyLines.map((line, i) => <Text key={i}>{hl(i + 1, line || " ")}</Text>)
        ) : (
          <Text>{message.content || "(no output)"}</Text>
        )}
      </Box>
    );
  }

  // Image reference. Plain text rather than an OSC 8 hyperlink — this
  // renderer corrupts OSC 8 (the URL leaks into visible text) and emitting it
  // on a row we also handle clicks for causes terminals to double-open. The
  // path itself is picked up by the same file-path detection the rest of the
  // transcript uses, so it is still clickable.
  if (message.toolName === "image" && message.content) {
    const filePath = message.content;
    return (
      <Box ref={boxRef} flexDirection="column">
        <HoverText onClick={onOpenDetail}>
          <Text dimColor>{"  └─ "}</Text>
          <Text bold color="magenta">{hl(0, "Image")}</Text>
          <Text>{hl(0, ` ${projectRelativePath(filePath)}`)}</Text>
          {durationSuffix ? <Text dimColor>{hl(0, durationSuffix)}</Text> : null}
        </HoverText>
      </Box>
    );
  }

  if (message.diffLines && message.diffLines.length > 0) {
    const theme = getTheme();
    // Counted over the whole diff; DiffView only previews the first lines.
    const added = message.diffLines.filter((line) => line.type === "add").length;
    const removed = message.diffLines.filter((line) => line.type === "remove").length;
    return (
      <Box ref={boxRef} flexDirection="column">
        <HoverText onClick={onOpenDetail}>
          <Text dimColor>{"  └─ "}</Text>
          <Text bold color="yellow">{hl(0, label)}</Text>
          {mcpServer ? <Text dimColor>{hl(0, ` (MCP: ${mcpServer})`)}</Text> : null}
          {added > 0 ? <>{" "}<Text backgroundColor={theme.diffAddBg} color={theme.diffAddFg}>{hl(0, `+${added}`)}</Text></> : null}
          {removed > 0 ? <>{" "}<Text backgroundColor={theme.diffRemoveBg} color={theme.diffRemoveFg}>{hl(0, `−${removed}`)}</Text></> : null}
          {summary ? <Text dimColor>{hl(0, ` ${summary}`)}</Text> : null}
          <Text dimColor>{hl(0, ` ${displayContent}`)}</Text>
          {durationSuffix ? <Text dimColor>{hl(0, durationSuffix)}</Text> : null}
        </HoverText>
        <DiffView diffLines={message.diffLines} expandKey={diffExpandKey} actionLabel={!diffExpandKey && onOpenDetail ? "click to view all" : undefined} activeRow={activeRow !== undefined && activeRow > 0 ? activeRow - 1 : undefined} />
      </Box>
    );
  }

  const lines = displayContent.split("\n");

  const memoryName = isMemoryTool && !message.isError && typeof message.toolInput?.name === "string" ? message.toolInput.name.trim() : "";
  const memoryHint = memoryName ? `/forget ${memoryName} to remove` : "";

  const preview = memoryHint || (lines[0]?.slice(0, 120) ?? "");
  const lineCount = memoryHint ? 1 : lines.length;
  const suffix = lineCount > 1 ? ` (${lineCount} lines)` : "";
  // Progress ticks stay in the scrollback for the rest of the session, so this
  // is where they most need to read as notes rather than as work. A failed one
  // still goes red — that one is worth stopping on.
  const muted = !message.isError && !!message.toolName && isBookkeepingTool(message.toolName);

  return (
    <Box ref={boxRef} flexDirection="column">
      <HoverText onClick={onOpenDetail}>
        <Text dimColor>{"  └─ "}</Text>
        <Text bold={!muted} color={message.isError ? "red" : muted ? undefined : "yellow"} dimColor={muted}>{hl(0, label)}</Text>
        {mcpServer ? <Text dimColor>{hl(0, ` (MCP: ${mcpServer})`)}</Text> : null}
        {summary ? <Text dimColor>{hl(0, ` ${summary}`)}</Text> : null}
        <Text dimColor>{hl(0, suffix)}</Text>
        {durationSuffix ? <Text dimColor>{hl(0, durationSuffix)}</Text> : null}
      </HoverText>
      {preview ? (
        <Text>
          <Text dimColor>{"     "}</Text>
          <Text dimColor={!message.isError} color={message.isError ? "red" : undefined}>
            {hl(1, `${preview}${!memoryHint && (lines.length > 1 || preview.length >= 120) ? "..." : ""}`)}
          </Text>
        </Text>
      ) : null}
    </Box>
  );
});

/** Shortest shortened path worth showing: `…` plus a few characters. */
const MIN_BANNER_PATH = 8;

/**
 * Banner context line: `provider/model · ~/project`. The home directory is
 * shown as `~`, and the path is shortened from the left with `…` so the line
 * fits `width` columns. With little room the path falls back to the folder
 * name, or is dropped; a model wider than `width` is cut with `…`.
 */
export function formatBannerContext(model: string, projectDir: string | undefined, width: number, home = homedir()): string {
  if (visualLen(model) > width) {
    let chars = Array.from(model);
    while (chars.length && visualLen(chars.join("")) > width - 1) chars = chars.slice(0, -1);
    return chars.join("") + "…";
  }
  if (!projectDir) return model;
  let path = projectDir;
  if (home && (path === home || path.startsWith(home + sep))) path = "~" + path.slice(home.length);
  const room = width - visualLen(model) - 3;
  if (visualLen(path) > room) {
    if (room < MIN_BANNER_PATH) {
      const folder = basename(projectDir);
      if (!folder || visualLen(folder) > room) return model;
      path = folder;
    } else {
      let chars = Array.from(path);
      while (chars.length && visualLen(chars.join("")) > room - 1) chars = chars.slice(1);
      path = "…" + chars.join("");
    }
  }
  return `${model} · ${path}`;
}

/** Renders the appropriate terminal bubble for a message role. */
const MessageBubble = React.memo(function MessageBubble({ message, prevMessage, toolDetailKey, diffExpandKey, columns, onOpenRef, onCopyCode, onOpenToolDetail, expanded, onToggleExpand, activeRow, boxRef }: { message: DisplayMessage; prevMessage?: DisplayMessage; toolDetailKey: string; diffExpandKey?: string; columns: number; onOpenRef?: (ref: OpenRef) => void; onCopyCode?: (text: string) => void; onOpenToolDetail?: (id: string) => void; expanded: boolean; onToggleExpand: (id: string) => void; activeRow?: number; boxRef?: React.Ref<DOMElement> }) {
  if (message.role === "banner") {
    // Windows fonts may lack Braille: area-resample its 24×20 mask to 16×14
    // at 30% coverage, then pack pixel pairs into half/full blocks (16×7).
    // See deriveBlockLogo in message-list-banner.test.ts for reproduction.
    const logo = process.platform === "win32" ? [
      "  ▄█▀▀▀▀▄▄▄▄▄▄▄ ",
      "▄█ ▀█▄▄  █▄   ▀█",
      "█▀▀ ▄█▀█  █    █",
      "█   █▀ ▀▀█▀█▄ ▄█",
      "█▄▄▀▀▀██▀▀█▄▀ █▀",
      " ▀█▄ █  █▄  ▄█▀ ",
      "   ▀██▄▄▄▄█▀▀   ",
    ] : [
      "⠀⡠⢞⡋⠉⠙⠢⡤⠴⠦⢤⡀",
      "⡾⠤⡄⢡⠟⣆⠀⢹⠀⠀⠀⢸",
      "⡇⠀⠀⣞⠀⠘⢂⡞⠰⣄⠀⡞",
      "⠹⣔⠉⠈⡍⠋⣍⠘⠆⢀⡼⠁",
      "⠀⠈⠳⢬⣅⣀⣈⣤⠔⠋⠀⠀",
    ];
    // Keep layout coupled to the artwork, including when previewing another logo.
    const logoWidth = Math.max(...logo.map(visualLen));
    // Row layout: 3 padding + logo + 2 gap; column layout uses the full width.
    const textWidth = columns >= 48 ? columns - 5 - logoWidth : columns;
    return (
      <Box flexDirection={columns >= 48 ? "row" : "column"} marginTop={1} marginBottom={1} paddingLeft={columns >= 48 ? 3 : 0}>
        <Box flexDirection="column" flexShrink={0} width={logoWidth}>
          <Text color="#0891B2">{logo.join("\n")}</Text>
        </Box>
        <Box flexDirection="column" justifyContent="center" marginLeft={columns >= 48 ? 2 : 0}>
          <Text><Text bold>Agav</Text><Text dimColor>{` v${VERSION}`}</Text></Text>
          <Text color="#0891B2">Stay in the Shell.</Text>
          {message.content ? <Text dimColor>{formatBannerContext(message.content, message.projectDir, textWidth)}</Text> : null}
        </Box>
      </Box>
    );
  }

  if (message.role === "user" && message.content.startsWith("▸ Plan step")) {
    if (activeRow === undefined) {
      return (
        <Box ref={boxRef} flexDirection="column" marginBottom={1}>
          <Text dimColor>{"  "}{message.content}</Text>
        </Box>
      );
    }
    const wrapped = wrapToWidth(message.content, Math.max(10, columns - 2));
    return (
      <Box ref={boxRef} flexDirection="column" marginBottom={1}>
        {wrapped.map((line, i) => (
          <Text key={i} dimColor>{"  "}{i === activeRow ? invertAnsi(line) : line}</Text>
        ))}
      </Box>
    );
  }

  if (message.role === "user") {
    return (
      <UserMessage
        message={message}
        columns={columns}
        onOpenRef={onOpenRef}
        expanded={expanded}
        onToggleExpand={onToggleExpand}
        activeRow={activeRow}
        boxRef={boxRef}
      />
    );
  }

  if (message.role === "tool") {
    return <ToolResultLine message={message} diffExpandKey={diffExpandKey} onOpenDetail={onOpenToolDetail ? () => onOpenToolDetail(message.id) : undefined} columns={columns} activeRow={activeRow} boxRef={boxRef} />;
  }

  if (message.role === "assistant") {
    const hadTools = prevMessage?.role === "tool" && prevMessage.toolName !== "shell";
    const displayContent = terminalRelativePaths(message.content);
    return (
      <Box ref={boxRef} flexDirection="column" marginBottom={1}>
        {hadTools && toolDetailKey ? <Text dimColor>  ({toolDetailKey} to expand tools)</Text> : null}
        <ClickableMarkdown
          rawText={displayContent}
          styledText={renderMarkdown(displayContent)}
          messageId={message.id}
          columns={columns}
          indent="  "
          onOpenRef={onOpenRef}
          copySource={message.content}
          onCopyCode={onCopyCode}
          activeRow={activeRow}
        />
      </Box>
    );
  }

  if (message.role === "system") {
    const isLong = message.content.length > 200 && !message.plainText;
    const displayContent = terminalRelativePaths(message.content);
    const styled = isLong ? renderMarkdown(displayContent) : displayContent;
    if (message.isError) {
      if (activeRow === undefined) {
        return (
          <Box ref={boxRef} flexDirection="column" marginBottom={1}>
            <Text color="red">
              {"  "}{styled}
            </Text>
          </Box>
        );
      }
      const wrapped = wrapStyled(styled, Math.max(10, columns - 2));
      return (
        <Box ref={boxRef} flexDirection="column" marginBottom={1}>
          {wrapped.map((line, i) => (
            <Text key={i} color="red">{"  "}{i === activeRow ? invertAnsi(line) : line}</Text>
          ))}
        </Box>
      );
    }
    return (
      <Box ref={boxRef} flexDirection="column" marginBottom={1}>
        <ClickableMarkdown
          rawText={displayContent}
          styledText={styled}
          messageId={message.id}
          columns={columns}
          indent="  "
          onOpenRef={onOpenRef}
          dimColor
          activeRow={activeRow}
        />
      </Box>
    );
  }

  return null;
});

/**
 * Renders the conversation transcript at its natural height.
 *
 * There is no viewport here on purpose. The transcript is one section of a
 * single scrolling document owned by `App`; giving it its own would freeze it
 * to a fixed band of the screen while everything below — a streaming reply, a
 * plan, a detail panel — slid around inside bands of their own.
 */
const MessageList = React.memo(function MessageList({ messages, toolDetailKey, columns, onOpenRef, onCopyCode, renderPlan, onOpenToolDetail, highlight, onMatchLayout }: Props) {
  usePointerMotion(Boolean(onOpenToolDetail) && messages.some(message => message.role === "tool"));
  const [expandedIds, setExpandedIds] = React.useState<Set<string>>(() => new Set());
  const toggleExpanded = React.useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const listRef = React.useRef<DOMElement | null>(null);
  const activeMessageRef = React.useRef<DOMElement | null>(null);

  // Build each message's visible lines once per search session, not per keystroke:
  // renderMarkdown does not cache long replies, so redoing this on every query change is costly.
  const searching = Boolean(highlight?.query);
  const searchLines = React.useMemo(() => {
    if (!searching) return [] as Array<{ lines: string[]; rowOffset: number }>;
    return messages.map((message, messageIndex) => {
      const prevMessage = messageIndex > 0 ? messages[messageIndex - 1] : undefined;
      const { lines, rowOffset } = getVisibleSearchLines(message, prevMessage, toolDetailKey, columns, expandedIds.has(message.id));
      return { lines: lines.map((line) => line.toLowerCase()), rowOffset };
    });
  }, [searching, messages, columns, toolDetailKey, expandedIds]);

  // Count matching rows (one entry per row) so every step visibly moves the row highlight.
  const searchLayout = React.useMemo(() => {
    const query = highlight?.query ? highlight.query.toLowerCase() : "";
    const entries: Array<{ messageIndex: number; rowInMessage: number; rowOffset: number }> = [];
    if (!query) return { totalCount: 0, entries };
    searchLines.forEach(({ lines, rowOffset }, messageIndex) => {
      for (let rowInMessage = 0; rowInMessage < lines.length; rowInMessage++) {
        if (lines[rowInMessage]!.includes(query)) {
          entries.push({ messageIndex, rowInMessage, rowOffset });
        }
      }
    });
    return { totalCount: entries.length, entries };
  }, [searchLines, highlight?.query]);

  const activeMatch = React.useMemo(() => {
    if (searchLayout.totalCount === 0 || highlight === undefined) return null;
    const target = Math.max(0, Math.min(highlight.occurrence, searchLayout.totalCount - 1));
    return searchLayout.entries[target] ?? null;
  }, [searchLayout, highlight?.occurrence]);

  React.useEffect(() => {
    if (!onMatchLayout) return;
    if (!highlight?.query) {
      onMatchLayout({ count: 0, activeRow: null });
      return;
    }
    if (!activeMatch || !activeMessageRef.current || !listRef.current) {
      onMatchLayout({ count: searchLayout.totalCount, activeRow: null });
      return;
    }
    let top = 0;
    let node: DOMElement | null = activeMessageRef.current;
    while (node && node !== listRef.current) {
      top += node.yogaNode?.getComputedTop() ?? 0;
      node = node.parentNode ?? null;
    }
    onMatchLayout({
      count: searchLayout.totalCount,
      activeRow: top + activeMatch.rowOffset + activeMatch.rowInMessage,
    });
  }, [onMatchLayout, highlight?.query, searchLayout.totalCount, activeMatch]);

  // Recent tool diffs use the keyboard shortcut; older rows use their click target.
  const panelToolIds = React.useMemo(
    () => new Set(messages.filter((m) => m.role === "tool").slice(-TOOL_DETAIL_RECENT_COUNT).map((m) => m.id)),
    [messages],
  );
  return (
    <Box ref={listRef} flexDirection="column" flexShrink={0}>
      {messages.map((message, index) => {
        const isActive = activeMatch?.messageIndex === index;
        return message.plan
          ? <React.Fragment key={message.id}>{renderPlan?.(message.plan)}</React.Fragment>
          : <MessageBubble key={message.id} message={message} prevMessage={index > 0 ? messages[index - 1] : undefined} toolDetailKey={toolDetailKey} diffExpandKey={panelToolIds.has(message.id) ? toolDetailKey : undefined} columns={columns} onOpenRef={onOpenRef} onCopyCode={onCopyCode} onOpenToolDetail={onOpenToolDetail} expanded={expandedIds.has(message.id)} onToggleExpand={toggleExpanded} activeRow={isActive ? activeMatch.rowInMessage : undefined} boxRef={isActive ? activeMessageRef : undefined} />;
      })}
    </Box>
  );
});

export default MessageList;
