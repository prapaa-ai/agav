import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import type { InvocationReason } from "../providers/types.js";
import { formatDuration } from "../components/status-bar.js";

const MAX_LOOP_INTERVAL_MS = 2_147_483_647;

/**
 * Tracks the state of the currently running automated prompt loop.
 *
 * A loop repeatedly re-submits the same prompt through the normal submit handler
 * on a fixed interval until it is replaced or stopped.
 */
interface ActiveLoop {
  /** Timer handle for the currently scheduled interval tick. */
  timer: ReturnType<typeof setInterval>;
  /** Prompt text submitted on each loop iteration. */
  prompt: string;
  /** Interval between submissions, in milliseconds. */
  intervalMs: number;
  /** Unix timestamp captured when the loop was started. */
  startedAt: number;
  /** Unix timestamp at which the next tick is due. */
  nextRunAt: number;
  /** Number of prompt submissions triggered so far. */
  tickCount: number;
  skippedCount: number;
  /** Callback used to submit the prompt back into the app. */
  submitFn: (text: string, invocationReason?: InvocationReason) => void;
}

/** Singleton state for the currently active loop, if any. */
let activeLoop: ActiveLoop | null = null;

/** Stop the active loop and release its timer so it cannot keep Agav alive. */
export function stopActiveLoop(): number | null {
  if (!activeLoop) return null;
  const ticks = activeLoop.tickCount;
  clearInterval(activeLoop.timer);
  activeLoop = null;
  return ticks;
}

type IntervalUnit = "s" | "m" | "h" | "d";

type ParsedInterval =
  | { kind: "non-interval" }
  | { kind: "zero" }
  | { kind: "valid"; ms: number };

const INTERVAL_UNIT_MS: Record<IntervalUnit, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Parse a short interval token into a discriminated interval result.
 *
 * Accepted formats are a positive integer optionally followed by:
 * - `s` for seconds
 * - `m` for minutes
 * - `h` for hours
 * - `d` for days
 *
 * If no suffix is provided, minutes are assumed.
 *
 * @param token Interval token such as `30s`, `5m`, `1h`, or `10`.
 * @returns Parsed interval status (`valid`, `zero`, or `non-interval`).
 */
function parseInterval(token: string): ParsedInterval {
  const match = token.match(/^(\d+)(s|m|h|d)?$/);
  if (!match) return { kind: "non-interval" };
  const value = parseInt(match[1]!, 10);
  if (value <= 0) return { kind: "zero" };
  const unit = (match[2] as IntervalUnit | undefined) ?? "m";
  return { kind: "valid", ms: value * INTERVAL_UNIT_MS[unit] };
}

/**
 * Format an interval in milliseconds as a short human-readable token.
 *
 * @param ms Interval length in milliseconds.
 * @returns A compact string such as `30s`, `5m`, or `1h`.
 */
function formatInterval(ms: number): string {
  if (ms < 60_000) return `${ms / 1000}s`;
  if (ms < 3_600_000) return `${ms / 60_000}m`;
  return `${ms / 3_600_000}h`;
}

/** Whole seconds under a minute ("42s"), then the footer's turn timer format ("3m 12s", "1h 15m"). */
function formatLoopTime(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
}

/**
 * Return status information for the current automated prompt loop.
 *
 * @returns A summary of the active loop, or `null` when no loop is running.
 */
export function getLoopStatus(): { active: true; prompt: string; interval: string; tickCount: number; skippedCount: number; nextIn: string } | null {
  if (!activeLoop) return null;
  return {
    active: true,
    prompt: activeLoop.prompt,
    interval: formatInterval(activeLoop.intervalMs),
    tickCount: activeLoop.tickCount,
    skippedCount: activeLoop.skippedCount,
    nextIn: formatLoopTime(activeLoop.nextRunAt - Date.now()),
  };
}

/**
 * Start, inspect, replace, or stop an automated prompt loop.
 *
 * Supported forms:
 * - `/loop` shows the current loop status
 * - `/loop stop` stops the active loop
 * - `/loop <interval> <prompt>` starts a loop with an explicit interval
 * - `/loop <prompt>` starts a loop using the default 10 minute interval
 *
 * Starting a new loop automatically replaces any existing loop.
 */
export const loopCommand: SlashCommand = {
  name: "loop",
  description: "Repeat a prompt on an interval",
  argumentHint: "<interval> <prompt>",
  usage: "Usage: /loop <interval> <prompt>\n\n  /loop 5m check git status     Run every 5 minutes\n  /loop 30s run tests           Run every 30 seconds\n  /loop stop                    Stop the active loop\n\nIntervals: Ns (seconds), Nm (minutes). The prompt runs as a normal\nagent turn each interval.",
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const trimmed = args.trim();

    if (!trimmed) {
      if (!activeLoop) {
        return { type: "message", text: "No active loop. Usage: /loop 5m <prompt>" };
      }
      const now = Date.now();
      const skipped = activeLoop.skippedCount ? ` · Skipped: ${activeLoop.skippedCount}` : "";
      return {
        type: "message",
        text: `Loop active: "${activeLoop.prompt}" every ${formatInterval(activeLoop.intervalMs)}\n` +
          `  Ticks: ${activeLoop.tickCount}${skipped} · Running for: ${formatLoopTime(now - activeLoop.startedAt)}` +
          ` · Next in: ${formatLoopTime(activeLoop.nextRunAt - now)}`,
      };
    }

    if (trimmed === "stop") {
      const ticks = stopActiveLoop();
      if (ticks === null) {
        return { type: "message", text: "No active loop to stop." };
      }
      return { type: "message", text: `Loop stopped after ${ticks} ticks.` };
    }

    // Split off only the leading interval token so the prompt keeps its
    // internal whitespace and line breaks.
    const firstToken = trimmed.split(/\s/, 1)[0]!;
    const remainder = trimmed.slice(firstToken.length).trimStart();
    const hasPrompt = remainder.length > 0;
    let intervalMs: number;
    let prompt: string;

    const parsed = parseInterval(firstToken);
    if (hasPrompt && parsed.kind === "zero") {
      return {
        type: "message",
        text: "Loop interval must be greater than 0 (e.g. 30s, 5m, 1h).",
      };
    }
    if (hasPrompt && parsed.kind === "valid") {
      if (parsed.ms > MAX_LOOP_INTERVAL_MS) {
        return {
          type: "message",
          text: `Loop interval must be at most ${MAX_LOOP_INTERVAL_MS.toLocaleString("en-US")} ms (about 24.9 days).`,
        };
      }
      intervalMs = parsed.ms;
      prompt = remainder;
    } else {
      intervalMs = 10 * 60_000;
      prompt = trimmed;
    }

    stopActiveLoop();

    const { handleSubmit: submitFn, isLoopPending } = context;

    const timer = setInterval(() => {
      if (!activeLoop) return;
      activeLoop.nextRunAt = Date.now() + activeLoop.intervalMs;
      if (isLoopPending?.()) {
        activeLoop.skippedCount++;
        return;
      }
      activeLoop.tickCount++;
      activeLoop.submitFn(activeLoop.prompt, {
        source: "loop",
        detail: `tick #${activeLoop.tickCount} · every ${formatInterval(activeLoop.intervalMs)}`,
      });
    }, intervalMs);
    timer.unref();

    const startedAt = Date.now();
    activeLoop = {
      timer,
      prompt,
      intervalMs,
      startedAt,
      nextRunAt: startedAt + intervalMs,
      tickCount: 0,
      skippedCount: 0,
      submitFn,
    };

    return {
      type: "message",
      text: `Loop started: "${prompt}" every ${formatInterval(intervalMs)}. Use /loop stop to cancel.`,
    };
  },
};
