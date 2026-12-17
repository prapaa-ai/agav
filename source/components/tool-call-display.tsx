import React, { useEffect, useRef, useState } from "react";
import { Box, Text, Spinner, useStdout } from "../ink/index.js";
import { getToolLabel, getToolSummary, isBookkeepingTool, getMcpServerName } from "../utils/tool-labels.js";
import type { DiffLine } from "../utils/diff.js";
import { sanitizeLiveOutputLine, wrapCells } from "../utils/session-preview.js";
import { formatDuration } from "./status-bar.js";

/** Describes a tool invocation shown in the UI. */
export interface ToolCallInfo {
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
  argsJson?: string;
  status: "running" | "done" | "error";
  result?: string;
  diffLines?: DiffLine[];
  /** Epoch ms when the call started running; drives the elapsed-time label. */
  startedAt?: number;
  /** Latest sanitized single-line output emitted while the tool is running. */
  latestOutput?: string;
}

interface Props {
  toolCall: ToolCallInfo;
  /** True while a confirmation is pending; the elapsed timer freezes. */
  paused?: boolean;
}

/** Elapsed time is only shown once a call has run this long, so quick calls look unchanged. */
export const ELAPSED_SHOW_AFTER_MS = 3000;

const OUTPUT_INDENT = "     ";

/**
 * Milliseconds a running call has been active, excluding time spent paused.
 * Returns undefined while the timer is not shown.
 */
function useElapsedMs(startedAt: number | undefined, running: boolean, paused: boolean): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  const pausedTotal = useRef(0);
  const pausedAt = useRef<number | undefined>(undefined);
  const trackedStart = useRef<number | undefined>(startedAt);

  // The instance can be reused for a later call in the same slot; that call must
  // not inherit the previous call's paused time.
  if (trackedStart.current !== startedAt) {
    trackedStart.current = startedAt;
    pausedTotal.current = 0;
    pausedAt.current = undefined;
  }
  // Stamp the freeze instant during render so the paused frame is exact, not the last tick.
  if (paused && running && startedAt !== undefined && pausedAt.current === undefined) {
    pausedAt.current = Date.now();
  }

  useEffect(() => {
    if (!running || startedAt === undefined) return;
    if (paused) return;
    if (pausedAt.current !== undefined) {
      pausedTotal.current += Date.now() - pausedAt.current;
      pausedAt.current = undefined;
    }
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running, startedAt, paused]);

  if (!running || startedAt === undefined) return undefined;
  const reference = paused && pausedAt.current !== undefined ? pausedAt.current : now;
  const elapsed = reference - startedAt - pausedTotal.current;
  return elapsed >= ELAPSED_SHOW_AFTER_MS ? elapsed : undefined;
}

/** Renders a single tool call with status, label, summary, and elapsed time while it runs. */
export default function ToolCallDisplay({ toolCall, paused = false }: Props) {
  const label = toolCall.toolName === "save_memory"
    ? toolCall.status === "running" ? "Remembering" : toolCall.status === "error" ? "Memory" : getToolLabel(toolCall.toolName)
    : getToolLabel(toolCall.toolName);
  const summary = getToolSummary(toolCall.toolName, toolCall.input);
  const mcpServer = getMcpServerName(toolCall.toolName);
  // A progress tick carries the same bold yellow as an edit or a shell command,
  // which is what makes it look like the agent doing something to the project.
  const bookkeeping = isBookkeepingTool(toolCall.toolName);
  const elapsedMs = useElapsedMs(toolCall.startedAt, toolCall.status === "running", paused);
  const { stdout } = useStdout();
  const columns = stdout.columns || 80;
  const cleanedOutput = toolCall.status === "running" && toolCall.latestOutput
    ? sanitizeLiveOutputLine(toolCall.latestOutput)
    : "";
  const liveOutput = cleanedOutput
    ? wrapCells(cleanedOutput, Math.max(1, columns - OUTPUT_INDENT.length), 1)[0] ?? ""
    : "";

  const memoryName = toolCall.toolName === "save_memory" && typeof toolCall.input.name === "string" ? toolCall.input.name.trim() : "";
  const memoryHint = toolCall.status === "done" && memoryName ? `/forget ${memoryName} to remove` : "";
  const memoryDetail = memoryHint ? (
    <Text dimColor>{OUTPUT_INDENT}{memoryHint}</Text>
  ) : toolCall.toolName === "save_memory" && toolCall.status === "error" && toolCall.result ? (
    <Text color="red">{OUTPUT_INDENT}{toolCall.result.split("\n")[0]}</Text>
  ) : null;
  const detail = memoryDetail ?? (liveOutput ? (
    <Text dimColor>{OUTPUT_INDENT}{liveOutput}</Text>
  ) : null);

  const row = (
    <Box>
      <Text dimColor>{"  └─ "}</Text>
      {toolCall.status === "running" ? (
        <Text color="yellow">
          <Spinner />
          {" "}
        </Text>
      ) : toolCall.status === "error" ? (
        <Text color="red">{"✗ "}</Text>
      ) : (
        <Text color="green">{"✓ "}</Text>
      )}
      <Text bold={!bookkeeping} color={bookkeeping ? undefined : "yellow"} dimColor={bookkeeping}>{label}</Text>
      {mcpServer ? <Text dimColor>{` (MCP: ${mcpServer})`}</Text> : null}
      {summary ? <Text dimColor> {summary}</Text> : null}
      {elapsedMs !== undefined ? <Text dimColor>{` (${formatDuration(elapsedMs)})`}</Text> : null}
    </Box>
  );

  return detail ? <Box flexDirection="column">{row}{detail}</Box> : row;
}
