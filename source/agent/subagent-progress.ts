/**
 * Shared helper for tracking named-agent and subagent progress in the UI.
 * Used by both the built-in `subagent` tool and named agents registered via agentToTool().
 */

import type { SubagentProgress } from "./subagent-types.js";
import type { AgentEvent } from "./loop.js";

/**
 * Creates a progress tracker for a single agent invocation.
 *
 * Returns an `onEvent` function that should be called for every AgentEvent
 * emitted by the child runAgentLoop. It maintains a SubagentProgress entry
 * in the provided state setter, creating it on first call.
 *
 * @param id       Unique ID for this agent invocation
 * @param title    Display name (agent manifest name or subagent title)
 * @param task     Task description (shown in detail view)
 * @param setState React state setter for the SubagentProgress[] array
 */
export function makeAgentProgressTracker(
  id: string,
  title: string,
  task: string,
  setState: (updater: (prev: SubagentProgress[]) => SubagentProgress[]) => void,
): (event: AgentEvent) => void {
  let seeded = false;

  function seed() {
    if (seeded) return;
    seeded = true;
    const entry: SubagentProgress = {
      id,
      title,
      task,
      status: "running",
      toolCalls: [],
      streamingText: "",
      thinkingText: "",
      startedAt: Date.now(),
      totalToolCalls: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    };
    setState((prev) => [...prev, entry]);
  }

  // Throttle state updates to ~15 fps.  High-frequency events like
  // streaming_text accumulate updaters that are flushed on a timer;
  // terminal events (turn_complete, error, assistant_message_complete)
  // flush immediately so the UI reflects completion without delay.
  const THROTTLE_MS = 66; // ~15 fps
  let pendingUpdaters: Array<(entry: SubagentProgress) => SubagentProgress> = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleFlush() {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(flushUpdates, THROTTLE_MS);
  }

  function flushUpdates() {
    flushTimer = null;
    if (pendingUpdaters.length === 0) return;
    const updaters = pendingUpdaters;
    pendingUpdaters = [];
    setState((prev) =>
      prev.map((e) => {
        if (e.id !== id) return e;
        let result = e;
        for (const fn of updaters) result = fn(result);
        return result;
      })
    );
  }

  /** Queue an update — flushed on the next throttle tick. */
  function update(updater: (entry: SubagentProgress) => SubagentProgress) {
    pendingUpdaters.push(updater);
    scheduleFlush();
  }

  /** Queue an update and flush everything immediately. */
  function updateNow(updater: (entry: SubagentProgress) => SubagentProgress) {
    pendingUpdaters.push(updater);
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    flushUpdates();
  }

  return (event: AgentEvent) => {
    seed();

    switch (event.type) {
      case "thinking":
        update((e) => ({ ...e, thinkingText: e.thinkingText + event.text }));
        break;

      case "streaming_text":
        update((e) => ({ ...e, streamingText: e.streamingText + event.text }));
        break;

      case "tool_call_start":
        update((e) => ({
          ...e,
          totalToolCalls: e.totalToolCalls + 1,
          toolCalls: [...e.toolCalls, { toolName: event.toolName, toolCallId: event.toolCallId, input: {}, argsJson: "", status: "running" as const }].slice(-10),
        }));
        break;

      case "tool_call_input_delta":
        update((e) => ({
          ...e,
          toolCalls: e.toolCalls.map((tc) => {
            if (tc.toolCallId !== event.toolCallId) return tc;
            const argsJson = (tc.argsJson ?? "") + event.argsJson;
            if (!argsJson.trimEnd().endsWith("}")) return { ...tc, argsJson };
            try {
              return { ...tc, argsJson, input: JSON.parse(argsJson) as Record<string, unknown> };
            } catch {
              return { ...tc, argsJson };
            }
          }),
        }));
        break;

      case "tool_confirmation_request":
        update((e) => ({
          ...e,
          toolCalls: e.toolCalls.map((tc) => tc.toolCallId === event.toolCallId
            ? { ...tc, input: event.input, diffLines: event.diffLines } : tc),
        }));
        break;

      case "tool_result":
        update((e) => {
          const index = event.toolCallId
            ? e.toolCalls.findIndex((tc) => tc.toolCallId === event.toolCallId)
            : e.toolCalls.map((tc, i) => ({ tc, i })).reverse()
              .find(({ tc }) => tc.toolName === event.toolName && tc.status === "running")?.i ?? -1;
          return {
            ...e,
            toolCalls: e.toolCalls.map((tc, i) => {
              if (i !== index) return tc;
              let input = tc.input;
              if (tc.argsJson && (!input || Object.keys(input).length === 0)) {
                try { input = JSON.parse(tc.argsJson) as Record<string, unknown>; } catch { }
              }
              return { ...tc, input, status: event.isError ? "error" : "done", result: event.output, diffLines: event.diffLines };
            }),
          };
        });
        break;

      case "assistant_message_complete":
        updateNow((e) => ({ ...e, streamingText: "" }));
        break;

      case "turn_complete":
        updateNow((e) => ({ ...e, status: "done", streamingText: "", endedAt: e.endedAt ?? Date.now() }));
        break;

      case "error":
        updateNow((e) => ({ ...e, status: "error", error: event.error.message, streamingText: "", endedAt: e.endedAt ?? Date.now() }));
        break;

      case "usage":
        update((e) => ({
          ...e,
          tokenUsage: {
            inputTokens: e.tokenUsage.inputTokens + event.inputTokens,
            outputTokens: e.tokenUsage.outputTokens + event.outputTokens,
            cacheReadTokens: e.tokenUsage.cacheReadTokens + (event.cacheReadTokens ?? 0),
          },
        }));
        break;
    }
  };
}
