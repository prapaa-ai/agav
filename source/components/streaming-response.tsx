import React, { useMemo, useState } from "react";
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
}

/** Displays streaming output, including thinking and typing states. */
export default function StreamingResponse({ text, thinkingText, isLoading, showThinking, isPaused, thinkingShortcut }: Props) {
  // Hooks run before any early return — bailing out first would change the hook
  // count between renders and crash the reconciler.
  const [renderReply] = useState(createStreamingMarkdown);
  const rendered = useMemo(() => {
    if (!text) return "";
    return renderReply(terminalRelativePaths(text));
  }, [text]);

  const renderedThinking = useMemo(() => {
    if (!thinkingText) return "";
    const truncated = thinkingText.length > 500
      ? thinkingText.slice(-500).trimStart()
      : thinkingText;
    return renderMarkdown(terminalRelativePaths(truncated));
  }, [thinkingText]);

  if (!isLoading && !text && !thinkingText) {
    return null;
  }

  const isThinking = isLoading && thinkingText && !text;
  const thinkingSuffix = thinkingShortcut ? ` · ${thinkingShortcut} to ${showThinking ? "hide" : "show"}` : "...";

  return (
    <Box flexDirection="column">
      {isLoading && !text && !thinkingText ? (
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
      {rendered ? <Text>{"  "}{rendered}</Text> : null}
      {isLoading && text ? (
        <Text dimColor>{"  "}{isPaused ? "[PAUSED]" : "▊"}</Text>
      ) : null}
    </Box>
  );
}
