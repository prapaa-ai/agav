import React, { useState, useEffect } from "react";
import { Box, Text, Spinner, subscribeToAnimationClock } from "../ink/index.js";
import { getRandomHint } from "../utils/hints.js";
import { formatOutputSpeed } from "../utils/output-speed.js";
import { terminalRelativePaths } from "../utils/display-path.js";
import type { ClipboardNotice } from "../ink/termio/clipboard.js";
import type { PermissionMode } from "../config/config.js";
import {
  defaultStatusBarLayout,
  enabledStatusBarItems,
  isStatusBarItemEnabled,
  normalizeStatusBarLayout,
  INLINE_STATUS_BAR_ITEMS,
  type StatusBarItemId,
  type StatusBarLayout,
} from "../config/status-bar-layout.js";

/** Props for the status bar footer. */
interface Props {
  copyNotice?: ClipboardNotice | null;
  queuedCommandNotice?: string | null;
  model: string;
  provider: string;
  effort: string;
  messageCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  hint?: string;
  psResponse?: string;
  psLoading?: boolean;
  /** Builds the loop line, countdown included, for the current moment; undefined without an active loop. */
  loopStatus?: () => string | undefined;
  /** Builds the active /watch line, last-run age included; undefined without an active watcher. */
  watchStatus?: () => string | undefined;
  /** Background workflow activity, e.g. "workflows: 1 running · 2 need approval" (omitted when idle). */
  workflowStatus?: string;
  sandboxBackend?: string;
  /** Effective session permission mode, after org-floor clamping. */
  permissionMode?: PermissionMode;
  /** Context window fill as a whole percentage; omitted when unknown. */
  contextPercent?: number;
  /** Pre-formatted workspace segment, e.g. "agav (feat/footer)". */
  workspace?: string;
  branchName?: string;
  turnStartTime?: number | null;
  lastTurnDurationMs?: number | null;
  /** Output tokens per second for the most recent model response, when measured. */
  outputSpeed?: number | null;
  isLoading?: boolean;
  isPaused?: boolean;
  agentLock?: { name: string; full: boolean };
  /** Customized footer layout; omitted/invalid falls back to the default. */
  layout?: StatusBarLayout;
}

export const LOOP_STATUS_REFRESH_MS = 5_000;

/** Formats token counts into a compact display string. */
function fmt(n: number): string {
  if (n === 0) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  return `${(n / 1_000_000_000).toFixed(1)}b`;
}

/** Format milliseconds into a human-readable duration (e.g. "1.2s", "2m 15s"). */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) {
    const tenths = Math.floor((ms % 1000) / 100);
    return `${totalSeconds}.${tenths}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

/**
 * The already-formatted text for each footer segment. The renderer and the
 * `/customize` preview both turn this into a single line via the shared layout,
 * so the preview is always faithful to the real footer.
 */
export type StatusBarSegments = Partial<Record<StatusBarItemId, string>>;

/** Empty in the default `ask` mode, so ordinary footers do not grow. */
export function formatPermissionSegment(mode?: PermissionMode): string {
  return mode && mode !== "ask" ? mode : "";
}

/** Empty while the fill is unknown. */
export function formatContextSegment(percent?: number): string {
  return percent === undefined ? "" : `ctx ${percent}%`;
}

/**
 * Join the enabled segments in the layout's order with the footer's separator,
 * skipping any segment that has no text for the current session (e.g. no
 * sandbox or no session name). Exported so the customization preview reuses the
 * exact rendering the footer uses.
 */
export function buildStatusBarText(segments: StatusBarSegments, layout?: StatusBarLayout): string {
  return statusBarPieces(segments, layout).map((piece) => piece.text).join(" · ");
}

function statusBarPieces(segments: StatusBarSegments, layout?: StatusBarLayout): { id: StatusBarItemId; text: string }[] {
  const resolved = normalizeStatusBarLayout(layout ?? defaultStatusBarLayout());
  const inline = new Set<StatusBarItemId>(INLINE_STATUS_BAR_ITEMS);
  const pieces: { id: StatusBarItemId; text: string }[] = [];
  for (const id of enabledStatusBarItems(resolved)) {
    // The hint is a separate line, never an inline segment, so it can never
    // join the comma-separated list even if its text is supplied.
    if (!inline.has(id)) continue;
    const text = segments[id];
    if (text) pieces.push({ id, text });
  }
  return pieces;
}

/** Renders model, token, and hint status information. */
export default function StatusBar({
  copyNotice,
  queuedCommandNotice,
  model,
  provider,
  effort,
  messageCount,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  hint,
  psResponse,
  psLoading,
  loopStatus,
  watchStatus,
  workflowStatus,
  sandboxBackend,
  permissionMode,
  contextPercent,
  workspace,
  branchName,
  turnStartTime,
  lastTurnDurationMs,
  outputSpeed,
  isLoading,
  isPaused,
  agentLock,
  layout,
}: Props) {
  const total = inputTokens + outputTokens;
  const parts = [];
  if (total > 0) {
    parts.push(`${fmt(inputTokens)} ↑ ${fmt(outputTokens)} ↓ ${fmt(cacheReadTokens)} ⇢`);
    if (cacheWriteTokens > 0) {
      parts.push(`${fmt(cacheWriteTokens)} ⇠`);
    }
  } else {
    parts.push("0 tokens");
  }

  // Live elapsed timer while the agent is active.
  // Freezes when paused (HITL confirmation pending) and resumes when the user
  // responds — at which point turnStartTime is reset so the timer restarts.
  const [elapsed, setElapsed] = useState(0);
  const frozenElapsedRef = React.useRef(0);
  useEffect(() => {
    if (!turnStartTime) {
      setElapsed(0);
      frozenElapsedRef.current = 0;
      return;
    }
    if (isPaused) {
      // Freeze: capture the current value and stop ticking.
      frozenElapsedRef.current = Date.now() - turnStartTime;
      setElapsed(frozenElapsedRef.current);
      return;
    }
    // The value is only shown while loading, so an idle session doesn't tick.
    if (!isLoading) return;
    // Under a minute, ride the spinners' clock (one update for both) and
    // re-render only when the shown tenth changes. After that, tick once per
    // shown unit (second, then minute after an hour) on its boundary.
    let shown: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const update = () => {
      const elapsedMs = Date.now() - turnStartTime;
      if (elapsedMs < 60_000) {
        const next = elapsedMs < 1000 ? elapsedMs : elapsedMs - (elapsedMs % 100);
        if (next !== shown) setElapsed((shown = next));
        unsubscribe ??= subscribeToAnimationClock(update);
        return;
      }
      unsubscribe?.();
      unsubscribe = undefined;
      setElapsed(elapsedMs);
      const unit = elapsedMs < 3_600_000 ? 1000 : 60_000;
      timer = setTimeout(update, unit - (elapsedMs % unit));
    };
    update();
    return () => {
      unsubscribe?.();
      clearTimeout(timer);
    };
  }, [turnStartTime, isPaused, isLoading]);

  // The timer exists only while a loop is active; rendering re-reads the loop line.
  const loopLine = loopStatus?.();
  const watchLine = watchStatus?.();
  const needsRefresh = Boolean(loopLine) || Boolean(watchLine);
  const [, refreshLoopLine] = useState(0);
  useEffect(() => {
    if (!needsRefresh) return;
    const timer = setInterval(() => refreshLoopLine((n) => n + 1), LOOP_STATUS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [needsRefresh]);

  // Build the turn duration segment (without a leading separator; the layout
  // joiner inserts separators between enabled segments).
  let durationText = "";
  if (isLoading && turnStartTime) {
    durationText = `⏱ ${formatDuration(elapsed)}`;
  } else if (lastTurnDurationMs != null) {
    durationText = `⏱ ${formatDuration(lastTurnDurationMs)}`;
  }

  const displayHint = hint ?? getRandomHint();
  const hintEnabled = isStatusBarItemEnabled(normalizeStatusBarLayout(layout ?? defaultStatusBarLayout()), "hint");

  // Each segment's formatted text, keyed by its layout id. Empty strings are
  // skipped by statusBarPieces, so an absent sandbox/session/duration leaves
  // no dangling separator — identical to the historical footer.
  const statusPieces = statusBarPieces({
    workspace: workspace || "",
    model: `${provider}/${model}`,
    effort: `effort: ${effort}`,
    messages: `${messageCount} msgs`,
    usage: parts.join(" "),
    context: formatContextSegment(contextPercent),
    duration: durationText,
    speed: formatOutputSpeed(outputSpeed),
    permission: formatPermissionSegment(permissionMode),
    sandbox: sandboxBackend || "",
    session: branchName ? `session: ${branchName}` : "",
  }, layout);

  const contextColor = contextPercent === undefined ? undefined
    : contextPercent > 90 ? "red" : contextPercent > 75 ? "yellow" : undefined;
  const segmentColor = (id: StatusBarItemId) =>
    id === "permission" && permissionMode === "auto-accept" ? "yellow" : id === "context" ? contextColor : undefined;

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text dimColor>
        {statusPieces.map(({ id, text }, index) => (
          <React.Fragment key={id}>
            {index > 0 ? " · " : ""}
            {segmentColor(id) ? <Text color={segmentColor(id)}>{text}</Text> : text}
          </React.Fragment>
        ))}
      </Text>
      {agentLock && (
        <Text color={agentLock.full ? "red" : "yellow"} dimColor>
          {"🔒 agent: "}{agentLock.name}{agentLock.full ? " (full)" : " (read-only)"}
        </Text>
      )}
      {loopLine && (
        <Text color="yellow" dimColor>{loopLine}</Text>
      )}
      {watchLine && (
        <Text color="yellow" dimColor wrap="truncate-end">{watchLine}</Text>
      )}
      {workflowStatus && (
        <Text color="yellow" dimColor>{workflowStatus}</Text>
      )}
      {psLoading ? (
        <Text color="cyan" dimColor><Spinner />{" ps: thinking..."}</Text>
      ) : psResponse ? (
        <Text color="cyan" dimColor>{"↪ ps: "}{terminalRelativePaths(psResponse)}</Text>
      ) : copyNotice ? (
        <Text color={copyNotice === "Copied to clipboard" ? "green" : "cyan"}>
          {copyNotice === "Copied to clipboard" ? "✓ " : ""}{copyNotice}
        </Text>
      ) : queuedCommandNotice ? (
        <Text color="yellow" wrap="truncate-end">{queuedCommandNotice}</Text>
      ) : hintEnabled ? (
        <Text dimColor italic>
          {"💡 "}{displayHint}
        </Text>
      ) : (
        // Reserve this row even when nothing fills it. The copy notice, ps
        // response and hint all share this single slot; letting it collapse to
        // zero rows would change the dynamic frame's height the moment a copy
        // notice appears, shifting every content row by one. The global
        // selection highlight is keyed by absolute frame-row index, so that
        // shift leaves the top selected line rendered unhighlighted until the
        // notice clears and the frame height returns. Keeping the row present
        // makes the notice replace content on a stable row instead of adding
        // one, so the selection stays correct throughout.
        <Text> </Text>
      )}
    </Box>
  );
}
