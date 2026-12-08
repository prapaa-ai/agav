import type { ToolCallInfo } from "../components/tool-call-display.js";

export interface SubagentProgress {
  id: string;
  title: string;
  task: string;
  model?: string;
  status: "running" | "done" | "error";
  toolCalls: ToolCallInfo[];
  thinkingText: string;
  streamingText: string;
  result?: string;
  error?: string;
  startedAt: number;
  /** Set when the subagent finishes or fails, so its elapsed time stops growing. */
  endedAt?: number;
  totalToolCalls: number;
  tokenUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
}
