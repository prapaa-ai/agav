import type { ToolSchema } from "../providers/types.js";
import type { ContentBlock } from "../providers/types.js";
import type { DiffLine } from "../utils/diff.js";

export interface ToolResult {
  output: string;
  isError: boolean;
  diffLines?: DiffLine[];
  contentBlocks?: ContentBlock[];
  /** Structured test evidence; absent metadata is not verification. */
  verification?: {
    status: "passed" | "failed" | "inconclusive";
    /** Explicit runner startup failure, not evidence of a source defect. */
    failureKind?: "runner_unavailable";
    passed: number;
    failed: number;
    errors: number;
    /** Null when the process did not exit normally (spawn error, signal, etc.). */
    exitCode: number | null;
  };
}

export interface ToolContext {
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Trusted host policy; never populated from model arguments. */
  backgroundPolicy?: import("../background-jobs/types.js").SessionPolicySnapshot;
  /** True when no human can be asked (print/run mode). Host-supplied, never from model arguments. */
  headless?: boolean;
  /** Parent context for an explicitly dispatched skill, separate from arguments. */
  conversation?: import("../providers/types.js").Message[];
  systemPrompt?: string;
  /** `/usage` component spans of `systemPrompt`; only meaningful alongside it. */
  systemPromptSegments?: import("../utils/usage-attribution.js").PromptSegment[];
  permissionMode?: import("../config/config.js").PermissionMode;
  /** Optional live output callback; receives the latest cleaned non-empty output line while running. */
  onOutput?: (line: string) => void;
}

export interface ToolDefinition {
  schema: ToolSchema;
  mcpServerName?: string;
  execute(input: Record<string, unknown>, context?: ToolContext): Promise<ToolResult>;
}
