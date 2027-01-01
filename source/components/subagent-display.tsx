import React from "react";
import { Box, Text, Spinner } from "../ink/index.js";
import type { SubagentProgress } from "../agent/subagent-types.js";
import { getToolLabel, getToolSummary, isBookkeepingTool } from "../utils/tool-labels.js";
import { terminalRelativePaths, terminalToolValue } from "../utils/display-path.js";
import { renderMarkdown } from "./markdown-text.js";
import { DiffView } from "./message-list.js";
import { formatDuration } from "./status-bar.js";

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** Whole seconds under a minute ("42s"), then the footer's turn timer format ("12m 34s", "1h 5m"). */
export function formatSubagentElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
}

/** Props for rendering subagent execution progress. */
interface Props {
  progress: SubagentProgress;
  mode?: "compact" | "detail";
  index?: number;
  active?: boolean;
}

/** Displays subagent progress in compact or detailed form. */
export default function SubagentDisplay({ progress, mode = "compact", index, active }: Props) {
  const elapsed = formatSubagentElapsed((progress.endedAt ?? Date.now()) - progress.startedAt);
  const totalTools = progress.totalToolCalls;
  const prefix = index != null ? `[${index + 1}] ` : "";

  if (mode === "compact") {
    return <CompactView progress={progress} elapsed={elapsed} totalTools={totalTools} prefix={prefix} active={active} />;
  }

  return <DetailView progress={progress} elapsed={elapsed} />;
}

/** Renders a one-line summary of subagent progress. */
function CompactView({ progress, elapsed, totalTools, prefix, active }: {
  progress: SubagentProgress;
  elapsed: string;
  totalTools: number;
  prefix: string;
  active?: boolean;
}) {
  const { inputTokens, outputTokens, cacheReadTokens } = progress.tokenUsage;
  const hasTokens = inputTokens > 0 || outputTokens > 0;
  const tokenSummary = hasTokens
    ? ` · ${formatTokens(inputTokens)} ↑ ${formatTokens(outputTokens)} ↓${cacheReadTokens > 0 ? ` ${formatTokens(cacheReadTokens)} ⇢` : ""}`
    : "";

  if (progress.status === "done") {
    return (
      <Box>
        <Text dimColor>{"  "}{prefix}</Text>
        <Text color="green">{"✓ "}</Text>
        <Text bold color="cyan" inverse={active}>{progress.title}</Text>
        {progress.model && <Text dimColor> · {progress.model}</Text>}
        <Text dimColor> ({totalTools} tool{totalTools !== 1 ? "s" : ""}, {elapsed}{tokenSummary})</Text>
      </Box>
    );
  }

  if (progress.status === "error") {
    const errorTokenSummary = tokenSummary || (cacheReadTokens > 0 ? ` · ${formatTokens(cacheReadTokens)} ⇢` : "");
    return (
      <Box flexShrink={1} minWidth={0}>
        <Text wrap="wrap">
          <Text dimColor>{"  "}{prefix}</Text>
          <Text color="red">{"✗ "}</Text>
          <Text bold color="cyan" inverse={active}>{progress.title}</Text>
          {progress.model && <Text dimColor> · {progress.model}</Text>}
          <Text dimColor> ({elapsed}{totalTools > 0 ? ` · ${totalTools} tool${totalTools !== 1 ? "s" : ""}` : ""}{errorTokenSummary})</Text>
          <Text dimColor> — {terminalRelativePaths(progress.error ?? "error")}</Text>
        </Text>
      </Box>
    );
  }

  return (
    <Box>
      <Text dimColor>{"  "}{prefix}</Text>
      <Text color="cyan"><Spinner />{" "}</Text>
      <Text bold color="cyan" inverse={active}>{progress.title}</Text>
      <Text dimColor> ({elapsed}{totalTools > 0 ? ` · ${totalTools} tool${totalTools !== 1 ? "s" : ""}` : ""}{tokenSummary})</Text>
    </Box>
  );
}

/** Renders detailed subagent progress with tool activity and output. */
function DetailView({ progress, elapsed }: {
  progress: SubagentProgress;
  elapsed: string;
}) {
  const recentTools = progress.toolCalls;

  return (
    <Box flexDirection="column">
      <Box>
        {progress.status === "running" ? (
          <Text color="cyan"><Spinner />{" "}</Text>
        ) : progress.status === "done" ? (
          <Text color="green">{"✓ "}</Text>
        ) : (
          <Text color="red">{"✗ "}</Text>
        )}
        <Text bold color="cyan">{progress.title}</Text>
        {progress.model && <Text dimColor> · {progress.model}</Text>}
        <Text dimColor> ({elapsed})</Text>
      </Box>

      <Box flexDirection="column" paddingLeft={2} marginTop={1}>
        <Text dimColor>Task</Text>
        <Text>{terminalRelativePaths(progress.task)}</Text>
      </Box>

      {progress.thinkingText ? (
        <Box flexDirection="column" paddingLeft={2} marginTop={1}>
          <Text dimColor>Reasoning summary</Text>
          <Text dimColor>{renderMarkdown(terminalRelativePaths(progress.thinkingText.length > 200
            ? progress.thinkingText.slice(-200).trimStart()
            : progress.thinkingText))}</Text>
        </Box>
      ) : recentTools.length === 0 && progress.status === "running" ? (
        <Text dimColor>{"  Waiting for model activity..."}</Text>
      ) : null}

      {recentTools.length > 0 && (
        <Text dimColor>  Recent actions (up to 10)</Text>
      )}

      {recentTools.map((tc, i) => {
        const isLast = i === recentTools.length - 1 && !progress.streamingText;
        const branch = isLast ? "└─" : "├─";
        const label = tc.toolName === "save_memory"
          ? tc.status === "running" ? "Remembering" : tc.status === "error" ? "Memory" : getToolLabel(tc.toolName)
          : getToolLabel(tc.toolName);
        const summary = getToolSummary(tc.toolName, tc.input);
        const bookkeeping = isBookkeepingTool(tc.toolName);

        return (
          <Box key={`${tc.toolName}-${i}`} flexDirection="column">
            <Box>
              <Text dimColor>{"  "}{branch} </Text>
              {tc.status === "running" ? (
                <Text color="cyan"><Spinner />{" "}</Text>
              ) : tc.status === "error" ? (
                <Text color="red">{"✗ "}</Text>
              ) : (
                <Text color="green">{"✓ "}</Text>
              )}
              <Text bold={!bookkeeping} color={bookkeeping ? undefined : "yellow"} dimColor={bookkeeping}>{label}</Text>
              {summary ? <Text dimColor> {summary}</Text> : null}
            </Box>
            {tc.toolName === "save_memory" ? (
              tc.status === "error" && tc.result ? (
                <Text color="red">{"     "}{terminalRelativePaths(tc.result.split("\n")[0] ?? "")}</Text>
              ) : tc.status === "done" && typeof tc.input.name === "string" && tc.input.name.trim() ? (
                <Text dimColor>{"     "}/forget {tc.input.name.trim()} to remove</Text>
              ) : null
            ) : (
              <ToolInput input={tc.input} argsJson={tc.argsJson} />
            )}
            {tc.diffLines && tc.diffLines.length > 0 ? (
              <Box paddingLeft={5}>
                <DiffView diffLines={tc.diffLines} moreLabel="more diff lines" />
              </Box>
            ) : null}
          </Box>
        );
      })}

      {progress.streamingText && (
        <Box flexDirection="column" marginTop={recentTools.length > 0 ? 1 : 0} paddingLeft={2}>
          <Text>
            {terminalRelativePaths(progress.streamingText.length > 500
              ? progress.streamingText.slice(-500).trimStart()
              : progress.streamingText)}
            <Text dimColor>{"▊"}</Text>
          </Text>
        </Box>
      )}

      {progress.error && (
        <Box paddingLeft={2} marginTop={1}>
          <Text color="red">{terminalRelativePaths(progress.error)}</Text>
        </Box>
      )}
    </Box>
  );
}

function ToolInput({ input, argsJson }: { input: Record<string, unknown>; argsJson?: string }) {
  const entries = Object.entries(input);
  const content = entries.length > 0
    ? entries.map(([key, value]) => `${key}: ${terminalToolValue(key, value)}`).join(" · ")
    : argsJson || "waiting for input...";

  return (
    <Text dimColor>{"     input: "}{terminalRelativePaths(content.length > 400 ? `${content.slice(0, 400)}...` : content)}</Text>
  );
}

