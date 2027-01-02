import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, Spinner } from "../ink/index.js";
import { createStreamingMarkdown, renderMarkdown } from "./markdown-text.js";
import { terminalRelativePaths } from "../utils/display-path.js";

/** Props for the streaming assistant response view. */
interface Props {
  text: string;
  thinkingText: string;
  isLoading: boolean;
  showThinking?: boolean;
  isPaused?: boolean;
  thinkingShortcut?: string;
  retry?: RetryStatus | null;
}

/** A provider retry in progress: the failed request's reason and when the next attempt starts. */
export interface RetryStatus {
  reason: string;
  /** The attempt being waited for, counting the first request as attempt 1. */
  attempt: number;
  maxAttempts: number;
  /** Epoch ms when the backoff ends. */
  retryAt: number;
}

/**
 * One line for a pending retry, counting down to the next attempt. The reason
 * comes last so a long provider error is what gets cut in a narrow terminal.
 */
export function formatRetryStatus(retry: RetryStatus, now: number): string {
  const reason = retry.reason.split("\n").map(line => line.trim()).find(Boolean) ?? "Unknown error";
  const seconds = Math.max(0, Math.ceil((retry.retryAt - now) / 1000));
  const wait = seconds > 0 ? `Retrying in ${seconds}s...` : "Retrying...";
  return `${wait} (attempt ${retry.attempt}/${retry.maxAttempts}) · Request failed: ${reason}`;
}

function RetryLine({ retry, isPaused }: { retry: RetryStatus; isPaused?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (retry.retryAt <= Date.now()) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retry.retryAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retry]);
  return (
    <Box>
      <Text dimColor>{"  "}</Text>
      <Text color="yellow">{isPaused ? "⏸" : <Spinner />}</Text>
      <Text dimColor wrap="truncate-end"> {formatRetryStatus(retry, now)}</Text>
    </Box>
  );
}

/** Displays streaming output, including thinking and typing states. */
export default function StreamingResponse({ text, thinkingText, isLoading, showThinking, isPaused, thinkingShortcut, retry }: Props) {
  // Hooks run before any early return — bailing out first would change the hook
  // count between renders and crash the reconciler.
  const [renderReply] = useState(createStreamingMarkdown);
  // App rerenders on resize; both Markdown renderers read stdout.columns internally.
  const columns = process.stdout.columns;
  const rendered = useMemo(() => {
    if (!text) return "";
    return renderReply(terminalRelativePaths(text));
  }, [text, columns, renderReply]);

  const isThinking = isLoading && thinkingText && !text;
  const previewText = isThinking && showThinking ? thinkingText : "";
  const renderedThinking = useMemo(() => {
    if (!previewText) return "";
    const truncated = previewText.length > 500
      ? previewText.slice(-500).trimStart()
      : previewText;
    return renderMarkdown(terminalRelativePaths(truncated));
  }, [previewText, columns]);

  if (!isLoading && !text && !thinkingText) {
    return null;
  }

  const thinkingSuffix = thinkingShortcut ? ` · ${thinkingShortcut} to ${showThinking ? "hide" : "show"}` : "...";

  return (
    <Box flexDirection="column">
      {retry ? <RetryLine key={`${retry.attempt}:${retry.retryAt}`} retry={retry} isPaused={isPaused} /> : null}
      {isLoading && !retry && !text && !thinkingText ? (
        <Box>
          <Text dimColor>{"  "}</Text>
          <Text color={isPaused ? "yellow" : "cyan"}>
            {isPaused ? "⏸" : <Spinner />}
          </Text>
          <Text dimColor> {isPaused ? "Paused..." : "Thinking..."}</Text>
        </Box>
      ) : null}
      {isThinking ? (
        <Box flexDirection="column">
          <Box>
            <Text dimColor>{"  "}</Text>
            <Text color={isPaused ? "yellow" : "cyan"}>
              {isPaused ? "⏸" : <Spinner />}
            </Text>
            <Text dimColor> {isPaused ? `Paused (${thinkingText.length} chars)...` : `Thinking (${thinkingText.length.toLocaleString("en-US")} chars)${thinkingSuffix}`}</Text>
          </Box>
          {showThinking ? (
            <Box paddingLeft={2} marginTop={1}>
              <Text dimColor wrap="wrap">
                {renderedThinking}
              </Text>
            </Box>
          ) : null}
        </Box>
      ) : null}
      {rendered ? <Box paddingLeft={2}><Text>{rendered}</Text></Box> : null}
      {isLoading && text ? (
        <Text dimColor>{"  "}{isPaused ? "[PAUSED]" : "▊"}</Text>
      ) : null}
    </Box>
  );
}
