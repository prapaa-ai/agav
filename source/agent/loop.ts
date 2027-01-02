import { createHash } from "node:crypto";
import type {
  LLMProvider,
  StreamEvent,
  StreamParams,
  ContentBlock,
  Message,
} from "../providers/types.js";
import { leanFeatureEnabled, resolveOptimizationPolicy, type OptimizationPolicy } from "./optimization.js";
import { LeanContextCache, type LeanContextSignal } from "./lean-context.js";
import { captureLeanRoutingSnapshot, resolveLeanCachePricing } from "./lean-routing.js";
import {
  AttemptLedger,
  type AttemptHandle,
  type AttemptLedgerRecorder,
  type AttemptPhase,
  type PriceLookup,
} from "./attempt-ledger.js";
import type { ConversationState } from "./conversation.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { InflightTextReadMap } from "../tools/file-read.js";
import type { ToolDefinition } from "../tools/types.js";
import { clampPermissionMode } from "../config/org-config.js";
import { isMutatingFetchCall } from "../utils/http-method.js";
import { invalidateProjectFileIndex } from "../utils/project-files.js";
import { attributeRequest, type PromptSegment, type TextClaim, type UsageComponents } from "../utils/usage-attribution.js";
import { estimateConversationTokens, estimateMessageTokens, estimateTokens, getContextLimits } from "../utils/tokens.js";
import {
  MAX_STEPS_PROMPT,
  NEEDS_VERIFY_PROMPT,
  VERIFY_FAILED_PROMPT,
  STEER_DIRECTIVE_PREFIX,
  testsFailedPrompt,
  repeatedFailurePrompt,
} from "./internal-prompts.js";

/** A final drain keeps admission open only when steering can trigger another inference. */
export interface SteerDrainOptions {
  final?: boolean;
  canContinue?: boolean;
  hasLocalSteers?: boolean;
}

// Shared by loops using the same allowance; reservations are not spent until
// provider dispatch. Waiters must distinguish refundable slots from exhaustion.
const budgetReservations = new WeakMap<object, { count: number; waiters: Set<() => void> }>();

export type AgentEvent =
  | Extract<StreamEvent, { type: "retry" }>
  | Extract<StreamEvent, { type: "failover" }>
  | { type: "planning"; plan: string }
  | { type: "thinking"; text: string }
  | { type: "streaming_text"; text: string }
  | { type: "compacted"; droppedCount: number }
  | { type: "tool_call_start"; toolName: string; toolCallId: string }
  | { type: "tool_call_input_delta"; toolCallId: string; argsJson: string }
  | { type: "tool_output"; toolCallId: string; output: string }
  | { type: "tool_confirmation_request"; toolName: string; toolCallId: string; input: Record<string, unknown>; diffLines?: import("../utils/diff.js").DiffLine[]; warning?: string }
  | { type: "tool_result"; toolName: string; toolCallId?: string; output: string; isError: boolean; diffLines?: import("../utils/diff.js").DiffLine[] }
  | { type: "hook_start"; hook: string; toolName: string; toolCallId: string }
  | { type: "hook_end"; hook: string; toolName: string; toolCallId: string; hasOutput: boolean; output?: string }
  | { type: "assistant_message_complete"; text: string }
  | { type: "turn_complete"; stepLimit?: number }
  | { type: "steer_applied"; directives: string[] }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  | { type: "error"; error: Error; reason?: "iterations_exhausted" | "provider_idle_timeout" };

/** Minimum interval between live `tool_output` events per running tool call. */
export const TOOL_OUTPUT_THROTTLE_MS = 200;

/**
 * Coalesces high-frequency `onOutput` callbacks per tool call so the loop emits
 * at most one update every `throttleMs`, keeping only the latest line.
 */
function createThrottledOutputForwarder(
  push: (toolCallId: string, output: string) => void,
  throttleMs = TOOL_OUTPUT_THROTTLE_MS,
): {
  forCall: (toolCallId: string) => (line: string) => void;
  dispose: () => void;
} {
  let disposed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const forCall = (toolCallId: string) => {
    let lastEmitAt = 0;
    let pending: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    return (line: string) => {
      if (disposed || !line) return;
      const now = Date.now();
      const elapsed = now - lastEmitAt;
      if (elapsed >= throttleMs) {
        if (timer !== null) {
          clearTimeout(timer);
          timers.delete(timer);
          timer = null;
        }
        pending = null;
        lastEmitAt = now;
        push(toolCallId, line);
        return;
      }

      pending = line;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timers.delete(timer!);
        timer = null;
        if (disposed || pending === null) return;
        const next = pending;
        pending = null;
        lastEmitAt = Date.now();
        push(toolCallId, next);
      }, throttleMs - elapsed);
      timers.add(timer);
    };
  };

  const dispose = () => {
    disposed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };

  return { forCall, dispose };
}

export class ProviderIdleTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`Provider response idle timeout after ${timeoutMs}ms`);
    this.name = "ProviderIdleTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Shared idle-watchdog lifecycle for provider streams. Both the main response
 * loop and summarize() stream from the provider and must abort an attempt that
 * stalls past `timeoutMs` of inactivity, while forwarding parent cancellation,
 * suspending the watchdog across retry backoffs, and always cleaning up timers
 * and listeners. Consolidated here so the two paths cannot drift (see #619).
 *
 * Path-specific behavior stays with the caller: the main loop records that the
 * abort was a timeout (so it can preserve partial text and emit
 * `provider_idle_timeout`), while summarize() just aborts and falls back. The
 * `onTimeout` callback lets each path run its own bookkeeping before the
 * attempt is aborted with a `ProviderIdleTimeoutError`.
 */
function createIdleWatchdog(options: {
  /** Idle timeout in ms; `undefined` or non-positive disables the watchdog. */
  timeoutMs: number | undefined;
  /** Attempt controller aborted on idle timeout or parent cancellation. */
  controller: AbortController;
  /** Parent signal whose cancellation is forwarded to the attempt controller. */
  signal?: AbortSignal;
  /** Caller bookkeeping run immediately before an idle-timeout abort. */
  onTimeout?: () => void;
}): {
  /** Clears any armed timer and re-arms it; no-op when disabled or aborted. */
  reset: () => void;
  /** Suspends the watchdog for `backoffMs`, then re-arms via reset(). */
  suspendForBackoff: (backoffMs: number) => void;
  /** Clears the timer and removes the parent-abort listener. Idempotent. */
  cleanup: () => void;
} {
  const { controller, signal, onTimeout } = options;
  const enabled = typeof options.timeoutMs === "number" && options.timeoutMs > 0;
  const timeoutMs = enabled ? (options.timeoutMs as number) : 0;
  let idleTimer: NodeJS.Timeout | null = null;

  const clearTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const reset = () => {
    if (!enabled || controller.signal.aborted) return;
    clearTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      onTimeout?.();
      controller.abort(new ProviderIdleTimeoutError(timeoutMs));
    }, timeoutMs);
  };

  const suspendForBackoff = (backoffMs: number) => {
    // Suspend the watchdog while the provider backs off: a retry wait is not an
    // idle stall. Re-arm after the backoff so a stall after the retry still trips.
    clearTimer();
    if (!enabled || controller.signal.aborted) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      reset();
    }, backoffMs);
  };

  const onParentAbort = () => {
    clearTimer();
    controller.abort(signal?.reason ?? new Error("Aborted"));
  };

  let listenerAttached = false;
  if (signal?.aborted) {
    controller.abort(signal.reason ?? new Error("Aborted"));
  } else if (signal) {
    signal.addEventListener("abort", onParentAbort, { once: true });
    listenerAttached = true;
  }

  const cleanup = () => {
    clearTimer();
    if (listenerAttached && signal) {
      signal.removeEventListener("abort", onParentAbort);
      listenerAttached = false;
    }
  };

  return { reset, suspendForBackoff, cleanup };
}

import type { DiffLine } from "../utils/diff.js";
import { computeEditDiffAt, computeDiff, findEditOccurrence, replaceAllMatches } from "../utils/diff.js";
import { canEncode, decodeEditableText } from "../utils/editable-text.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export const MAX_FEEDBACK_LENGTH = 500;

const loopGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Counts visible grapheme clusters in a string. */
export function countGraphemes(text: string): number {
  let count = 0;
  for (const _ of loopGraphemeSegmenter.segment(text)) {
    count++;
  }
  return count;
}

/** Truncates text to at most `maxGraphemes` clusters without splitting composite characters. */
export function truncateGraphemes(text: string, maxGraphemes: number): string {
  if (maxGraphemes <= 0) return "";
  let count = 0;
  let end = 0;
  for (const { segment, index } of loopGraphemeSegmenter.segment(text)) {
    if (count >= maxGraphemes) break;
    count++;
    end = index + segment.length;
  }
  return text.slice(0, end);
}

export interface ConfirmDenial {
  choice: "no";
  feedback?: string;
}

export type ConfirmResult = "yes" | "no" | "always" | ConfirmDenial;

export type ConfirmToolFn = (
  toolName: string,
  input: Record<string, unknown>,
  diffLines?: DiffLine[],
  mcpServerName?: string,
  /** Informational one-line warning (e.g. write target outside the project). */
  warning?: string,
) => Promise<ConfirmResult>;

import type { PermissionMode } from "../config/config.js";
import { runHook, getHookForTool } from "./hooks.js";
import { isDestructiveCommand } from "../utils/sandbox.js";
import { resolveShellCwd } from "../utils/shell-cwd.js";
import { boundToolResult } from "../utils/tool-output.js";
import { checkWrite, formatWorkspaceWarning } from "../utils/workspace-guard.js";

export interface LoopParams {
  readonly optimizationPolicy?: OptimizationPolicy;
  /**
   * Optional per-attempt ledger (F03). When supplied, every actual
   * `provider.stream` attempt (main loop, verification reprompts, summaries,
   * and retries) is recorded into this ledger. When omitted and
   * `optimizationPolicy.mode === "lean"`, a bounded per-loop ledger is created
   * automatically.
   */
  attemptLedger?: AttemptLedgerRecorder;
  /** Optional trusted runtime instrumentation for Lean context; never populated from tool/user text. */
  leanContext?: {
    /** Overrides host pricing; return rates only for this exact route and billing scope. */
    exactRoutePricing?: PriceLookup;
    /** Decisions and reconciled usage only, never request content. */
    onSignal?: (signal: LeanContextSignal) => void;
  };
  /**
   * Explicit phase for main-loop provider attempts (defaults to the ledger
   * scope's `defaultPhase` or `"execution"`). Summaries always record
   * `"summary"`, verification reprompts `"verification"`, and retries `"retry"`.
   */
  attemptPhase?: AttemptPhase;
  provider: LLMProvider;
  conversation: ConversationState;
  toolRegistry: ToolRegistry;
  model: string;
  systemPrompt?: string;
  effort?: import("../config/config.js").EffortLevel;
  maxTokens?: number;
  signal?: AbortSignal;
  confirmTool?: ConfirmToolFn;
  permissionMode?: PermissionMode;
  /**
   * Org-managed permission floor. Interactive "Always" may not widen the mode
   * past this; set from the resolved config's orgPermissionFloor.
   */
  permissionFloor?: PermissionMode;
  /** Host's background permission, independent of generic session Always. */
  backgroundPermissionMode?: PermissionMode;
  /** Host is non-interactive (print/run mode); background actions then need an explicit headless grant. */
  headless?: boolean;
  /** Emit `tool_output` events with run_command's latest output line, for hosts that show it live. */
  liveToolOutput?: boolean;
  allowedTools?: string[];
  /**
   * Strict gate for embedded callers (workflow agent nodes): `allowedTools` then only restricts which tools may
   * run and never pre-approves, and every call to a tool outside `safeTools` goes through `confirmTool`
   * (auto-accept still skips confirmation for non-destructive calls).
   */
  toolGate?: { safeTools: ReadonlySet<string> };
  hooks?: import("../config/config.js").AgavHooks;
  /**
   * Drains /steer directives queued mid-turn. The main conversation drains
   * its queue; subagents supply independent recipient queues so no child
   * consumes another recipient's directives. When unset, the loop receives
   * no mid-turn steers.
   */
  drainSteers?: (options?: SteerDrainOptions) => string[] | Promise<string[]>;
  iterationsBudget?: { remaining: number, total: number }
  /** Explicit skill dispatch shares the normal tool permission/history path. */
  initialToolCall?: { name: "activate_skill"; input: Record<string, unknown> };
  /**
   * Asks the user for a model's context window when the provider has
   * confirmed it cannot report one — an OpenRouter stealth model being the
   * motivating case, deliberately excluded from the public catalog. Resolve
   * with a positive token count, or `undefined`/0 to fall back to
   * `DEFAULT_UNKNOWN_CONTEXT_WINDOW`. Omitted entirely in non-interactive
   * contexts (subagents, skills, pipe mode), which just take the default.
   */
  requestManualContextWindow?: (model: string, signal?: AbortSignal) => Promise<number | undefined>;
  /**
   * Idle timeout in milliseconds waiting for provider stream activity.
   * Clock starts when an attempt begins and resets on stream activity.
   * On expiry, the attempt is aborted with ProviderIdleTimeoutError.
   * When unset or <= 0, no timer is set and SDK defaults stay unchanged.
   */
  providerIdleTimeout?: number;
  /**
   * `/usage` attribution. When set, every model request this loop sends —
   * including compaction summaries — is estimated by component and reported
   * to `onRequest` as it is sent. Only numbers leave the loop.
   */
  usageAttribution?: {
    onRequest: (components: UsageComponents) => void;
    /** Component spans of `systemPrompt`; text outside them counts as the base prompt. */
    systemPromptSegments?: PromptSegment[];
    /** Assign known text blocks to components (a skill's instructions and arguments, for example). */
    claimText?: TextClaim;
  };
}

export type FailoverEvent = Extract<StreamEvent, { type: "failover" }>;

/**
 * Adopt the route a failover actually dispatched to. ConversationState caches
 * windows by model, so changing the route without changing its model leaves a
 * primary-sized window applied to a much smaller fallback (and vice versa).
 * One resolution path serves loop start, route changes, compact summaries and
 * the manual `/compact` command.
 */
export async function resolveRouteContextWindow(options: {
  provider: LLMProvider;
  conversation: ConversationState;
  model: string;
  signal?: AbortSignal;
  requestManualContextWindow?: LoopParams["requestManualContextWindow"];
}): Promise<number | undefined> {
  const { provider, conversation, model, signal } = options;
  conversation.setModel?.(model);
  const manual = conversation.getManualContextWindow?.(model);
  if (manual !== undefined) {
    conversation.setContextWindow(manual);
    return manual;
  }
  if (!provider.getContextWindow) return conversation.getContextWindow?.();
  let resolved: number | undefined;
  try {
    resolved = await provider.getContextWindow(model, signal);
  } catch {
    // Non-fatal — the name-based estimate stays in place.
  }
  if (signal?.aborted) return conversation.getContextWindow?.();
  const assumed = conversation.hasAssumedContextWindow?.(model);
  if (resolved === undefined && (assumed || provider.isContextWindowConfirmedMissing?.(model))) {
    let supplied: number | undefined;
    if (!assumed && options.requestManualContextWindow) {
      try {
        supplied = await options.requestManualContextWindow(model, signal);
      } catch {
        supplied = undefined;
      }
    }
    if (signal?.aborted) return conversation.getContextWindow?.();
    if (supplied && supplied > 0) {
      resolved = supplied;
      conversation.setManualContextWindow?.(model, supplied);
    } else {
      resolved = DEFAULT_UNKNOWN_CONTEXT_WINDOW;
      conversation.setAssumedContextWindow?.(model);
    }
  }
  conversation.setContextWindow(resolved);
  return resolved;
}

/** Refresh Lean pricing when a request moves to a different provider/model. */
export function createRouteLeanContext(options: {
  params: LoopParams;
  optimizationPolicy: OptimizationPolicy;
  providerName: string;
  model: string;
  effort: import("../config/config.js").EffortLevel | undefined;
}): LeanContextCache | undefined {
  const { params, optimizationPolicy, providerName, model, effort } = options;
  if (optimizationPolicy.mode !== "lean" || !leanFeatureEnabled(optimizationPolicy, "context")) return undefined;
  const contextOptions = params.leanContext;
  const pricing = contextOptions?.exactRoutePricing
    ? contextOptions.exactRoutePricing(providerName, model)
    : resolveLeanCachePricing(providerName, model, effort);
  return new LeanContextCache(pricing, contextOptions?.onSignal);
}

/** Instruction for compaction summaries; shared with the manual `/compact` command. */
export const SUMMARY_SYSTEM_PROMPT =
  "Summarize this conversation concisely. Structure your summary as:\n\n" +
  "## Task\nWhat the user asked for (1 sentence)\n\n" +
  "## Changes Made\n- File paths modified and what was changed\n\n" +
  "## Key Findings\n- Bugs found, errors encountered, important observations\n\n" +
  "## Current State\n- What has been completed vs what remains\n- Last approach tried and whether it worked\n\n" +
  "Be brief but preserve ALL file paths, function names, and specific error messages. " +
  "This summary replaces earlier messages — anything not included here is lost.";

/**
 * The summary instruction, with optional user guidance on what to keep (from
 * `/compact <instructions>`). Blank guidance yields `SUMMARY_SYSTEM_PROMPT`
 * unchanged. The guidance shapes the summary only; it does not change which
 * messages are dropped.
 */
export const buildSummarySystemPrompt = (keepInstructions?: string): string => {
  const guidance = keepInstructions?.trim();
  if (!guidance) return SUMMARY_SYSTEM_PROMPT;
  return `${SUMMARY_SYSTEM_PROMPT}\n\nThe user also asked that the summary specifically keep the following:\n${guidance}`;
};

/** Assumed window for a model no catalog can report and the user declined to specify. */
export const DEFAULT_UNKNOWN_CONTEXT_WINDOW = 200_000;

/** Maximum output reserve for compaction summaries. */
export const SUMMARY_OUTPUT_RESERVE = 2048;

/**
 * Output reserve for a compaction summary on a route with the given window.
 * Small windows need a proportionally smaller cap so summaries stay possible.
 */
export function summaryOutputReserve(contextWindow?: number): number {
  return Math.min(SUMMARY_OUTPUT_RESERVE, Math.max(1, Math.floor(getContextLimits("summary", contextWindow).maxTokens * 0.25)));
}

/**
 * Estimate the full request cost against a route's context window: messages,
 * system instructions, tool schemas and the reserved output tokens.
 */
export function estimateRequestTokens(options: {
  messages: Message[];
  systemPrompt?: string;
  tools?: unknown[];
  outputReserve?: number;
}): number {
  return estimateConversationTokens(options.messages)
    + estimateTokens(options.systemPrompt ?? "")
    + (options.tools?.length ? estimateTokens(JSON.stringify(options.tools)) : 0)
    + (options.outputReserve ?? 0);
}

/** Whether a full request (including instructions, schemas and output reserve) fits the route's window. */
export function requestFitsWindow(options: {
  model: string;
  contextWindow?: number;
  messages: Message[];
  systemPrompt?: string;
  tools?: unknown[];
  outputReserve?: number;
}): boolean {
  const limits = getContextLimits(options.model, options.contextWindow);
  return estimateRequestTokens(options) <= limits.maxTokens;
}

/**
 * Return the newest messages that fit within `budget` tokens, preserving message
 * boundaries. Used to bound a dropped-history summary on a smaller fallback route.
 */
export function boundMessagesToBudget(messages: Message[], budget: number): Message[] | undefined {
  if (budget < 0) return undefined;
  if (messages.length === 0) return [];
  let tokens = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const next = estimateMessageTokens(messages[i]!);
    if (tokens + next > budget) break;
    tokens += next;
    start = i;
  }
  return start < messages.length ? messages.slice(start) : undefined;
}

// Tools that never need confirmation because they cannot modify the working
// tree or reach outside the session. `save_memory` and `update_plan` write only
// to Agav's own state — the plan is in-memory scratch space the model rewrites
// constantly, so prompting for it would make every turn unusable.
const SAFE_TOOLS = new Set(["read_file", "grep_search", "find_files", "list_directory", "web_search", "lsp_query", "read_notebook", "fetch_url", "overview", "activate_skill", "save_memory", "update_plan"]);

// Only trusted built-ins with local, read-only behavior. SAFE_TOOLS is a
// permission list, not a guarantee that execution is local or side-effect-free.
const LEAN_LOCAL_LOOKUPS = new Set(["read_file", "find_files", "grep_search", "list_directory", "overview"]);
const LEAN_LOOKUP_FAILURE_LIMIT = 2;

/** Tools that perform file mutations — always blocked in deny-writes mode. */
const WRITE_TOOLS = new Set(["edit_file", "write_file", "edit_notebook"]);

function isAllowed(
  toolName: string,
  input: Record<string, unknown>,
  allowedTools?: string[],
  /**
   * When set, a bare `run_command` rule no longer matches — only a rule that
   * names the input, such as `run_command:rm -rf build/*`. Used so a blanket
   * grant cannot quietly authorise a destructive command.
   */
  options: { requirePattern?: boolean } = {},
): boolean {
  if (!allowedTools || allowedTools.length === 0) return false;
  // Rules are written for the workspace; a run_command elsewhere, or in a directory that does not exist yet, always needs its own decision.
  if (toolName === "run_command" && typeof input.cwd === "string") {
    const start = resolveShellCwd(input.cwd);
    if (start.outside || !start.exists) return false;
  }

  const primaryInput =
    toolName === "run_command" ? String(input.command ?? "")
      : toolName === "edit_file" || toolName === "write_file" || toolName === "read_file"
        ? String(input.path ?? "")
        : "";

  for (const rule of allowedTools) {
    if (!rule.includes(":")) {
      if (!options.requirePattern && rule === toolName) return true;
      continue;
    }
    const colonIdx = rule.indexOf(":");
    const ruleToolName = rule.slice(0, colonIdx);
    const pattern = rule.slice(colonIdx + 1);
    if (ruleToolName !== toolName) continue;
    if (matchGlob(pattern, primaryInput)) return true;
  }
  return false;
}

/**
 * A stable fingerprint of a failing tool call's error, used to tell a repeated
 * identical failure apart from a new or changed one. Volatile substrings —
 * timestamps, hex addresses, line/column numbers, PIDs, temp paths — are
 * stripped so the same underlying error still matches across retries, while a
 * genuinely different error (which signals progress) does not.
 */
function errorSignature(output: string): string {
  // Diagnostics (stack traces, error codes) usually trail long progress output,
  // so keep both ends: a prefix for the leading message and a larger tail for
  // the actual failure. A simple head slice would compare only build progress.
  const HEAD = 500;
  const TAIL = 2000;
  const sampled = output.length > HEAD + TAIL
    ? output.slice(0, HEAD) + "\n…\n" + output.slice(-TAIL)
    : output;
  return sampled
    // Only identifiable volatile fields are normalised — never bare numbers,
    // which carry meaning (HTTP 401 vs 503, exit codes, counts).
    .replace(/0x[0-9a-fA-F]+/g, "0x#")                                   // hex addresses
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>") // ISO timestamps
    .replace(/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, "<time>")             // clock times
    .replace(/\b(pid|PID)[=: ]+\d+/g, "$1=#")                            // explicit PIDs
    // Stop at structured-data delimiters (quote, comma, colon, bracket, space)
    // so a path inside JSON does not swallow the following "error" field.
    .replace(/\/tmp\/[^\s,"':;)\]}]+|\/var\/folders\/[^\s,"':;)\]}]+|[A-Za-z]:\\[^\s"',;)\]}]*[Tt]emp\\[^\s"',;)\]}]+/g, "<tmp>") // temp paths
    .replace(/:\d+:\d+(?=[:\s)]|$)/g, ":#:#")                            // file:line:col
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Order-independent JSON for keying a tool call. `JSON.stringify` preserves
 * property order, so `{a,b}` and `{b,a}` would otherwise be treated as different
 * calls — letting a model dodge failure detection by reordering its arguments.
 * Keys are sorted recursively; arrays keep their order (it is meaningful).
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

/** Convert a simple glob rule into a regex so allowlist path checks stay lightweight. */
function matchGlob(pattern: string, text: string): boolean {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${regex}$`).test(text);
}

export async function* runAgentLoop(
  params: LoopParams,
): AsyncGenerator<AgentEvent> {
  const { provider, conversation, toolRegistry, model, systemPrompt, effort, maxTokens, signal, confirmTool } = params;
  if (!params.iterationsBudget) {
      throw new Error("iterationsBudget is required");
  }
  // A failover-capable provider projects the requested model onto the route it
  // will actually dispatch. Keep that route in sync for bookkeeping, context
  // windows, and attempts without changing the caller's requested model.
  const initialRoute = provider.projectRoute?.(model) ?? { provider: provider.name, model };
  let activeProviderName = initialRoute.provider;
  let activeModel = initialRoute.model;
  let contextWindowRoute = `${activeProviderName}/${activeModel}`;
  const optimizationPolicy = params.optimizationPolicy ?? resolveOptimizationPolicy({});
  // Freeze the subagent schema choice for the loop, without freezing the rest
  // of the registry. A later host change can revoke routing, not enable it.
  const subagent = toolRegistry.get("subagent");
  const routingSnapshot = !params.headless && subagent?.getLeanRoutingSchema
    ? captureLeanRoutingSnapshot(activeProviderName, activeModel, effort, optimizationPolicy)
    : undefined;
  const routedSubagentSchema = routingSnapshot && subagent?.getLeanRoutingSchema?.(routingSnapshot);
  const attemptLedger: AttemptLedgerRecorder | undefined =
    params.attemptLedger ?? (optimizationPolicy.mode === "lean" ? new AttemptLedger() : undefined);
  let leanContext: LeanContextCache | undefined = createRouteLeanContext({
    params, optimizationPolicy, providerName: activeProviderName, model: activeModel, effort,
  });
  const defaultAttemptPhase: AttemptPhase =
    params.attemptPhase ?? attemptLedger?.scope.defaultPhase ?? "execution";
  let nextMainAttemptPhase: AttemptPhase = defaultAttemptPhase;
  const startStreamAttempt = (
    phase: AttemptPhase,
    retry?: { originPhase: AttemptPhase; retryNumber: number },
  ): AttemptHandle | undefined => attemptLedger?.startAttempt({
    phase,
    ...(retry ? { originPhase: retry.originPhase, retryNumber: retry.retryNumber } : {}),
    provider: activeProviderName,
    model: activeModel,
    effort,
    cachedInputReportedSeparately: provider.reportsCachedInputSeparately?.(activeModel) ?? false,
    optimizationMode: optimizationPolicy.mode,
    policyVersion: optimizationPolicy.version,
  });
  const inflightTextReads: InflightTextReadMap | undefined = optimizationPolicy.mode === "lean"
    && leanFeatureEnabled(optimizationPolicy, "reads") ? new Map() : undefined;
  const lookupRecoveryEnabled = optimizationPolicy.mode === "lean" && leanFeatureEnabled(optimizationPolicy, "recovery");
  let permissionMode = params.permissionMode ?? "ask";
  let testRepairAttempts = 0;
  const MAX_REPAIR_ATTEMPTS = 3;
  let madeEdits = false;
  let ranShellAfterEdit = false;
  let lastShellFailed = false;
  let verifyReprompts = 0;
  const MAX_VERIFY_REPROMPTS = 2;

  const iterationsBudget = params.iterationsBudget;
  // Leave two shared steps for the parent to request a check and report its result.
  // This is a child admission floor, not a held slot or a limit on parent tools.
  const parentStepReserve = optimizationPolicy.mode === "lean"
    && leanFeatureEnabled(optimizationPolicy, "reserve")
    && (attemptLedger?.scope.defaultPhase === "delegation" || params.attemptPhase === "delegation") ? 2 : 0;
  const hasIteration = () => iterationsBudget.remaining > parentStepReserve;

  // Calls the user has already refused, keyed by name + arguments. Scoped to
  // the full loop invocation (not per-turn) so the model cannot retry a denied
  // call later in the same session. This is intentionally conservative: if the
  // user changes their mind, they can say so in a new message and the submit()
  // call starts a fresh loop with an empty set.
  const deniedCalls = new Set<string>();
  // Consecutive identical failures per tool call, keyed by name + arguments.
  // Scoped to the whole loop invocation so a stuck retry pattern is caught
  // across turns, not just within one batch. A success, a change of arguments,
  // or a different error for the same key all count as progress and reset it.
  const failureStreaks = new Map<string, { errorSig: string; count: number; redirected: boolean }>();
  // After this many consecutive identical failures, inject one redirect.
  const REPEATED_FAILURE_THRESHOLD = 3;
  let lookupFailure: { key: string; tool: ToolDefinition; cwd: string; output: string; count: number } | undefined;
  // Recipient-specific directives are collected only at protocol-safe boundaries.
  const drainSteers = params.drainSteers;
  const collectSteers = async (options: SteerDrainOptions = {}) => {
    const directives = drainSteers ? await drainSteers(options) : [];
    return options.canContinue === false ? [] : directives;
  };

  let pendingSummarizeUsage: Record<string, number> | null = null;
  // A failover inside summarization adopts the new route without going through
  // the main stream's fallback gate; remember it for the next main request.
  let summaryFailoverOccurred = false;

  const attribution = params.usageAttribution;
  // MCP tools are told apart by registry metadata, matching `/context`.
  const mcpToolMatcher = (): ((name: string) => boolean) => {
    const names = new Set(toolRegistry.list().filter((tool) => tool.mcpServerName !== undefined).map((tool) => tool.schema.name));
    return (name) => name === "mcp_read_resource" || names.has(name);
  };

  const summarize = async (msgs: Message[]): Promise<string> => {
    let result = "";
    pendingSummarizeUsage = null;
    if (parentStepReserve) {
      // A child compaction request also spends a step, but optional summaries
      // don't wait for a reservation. Fall back to local compaction instead.
      if (signal?.aborted || !hasIteration()) return "";
      iterationsBudget.remaining--;
    }
    const timeoutMs =
      typeof params.providerIdleTimeout === "number" && params.providerIdleTimeout > 0
        ? params.providerIdleTimeout
        : undefined;

    let summarizeTimedOut = false;
    const summarizeController = new AbortController();
    const watchdog = createIdleWatchdog({
      timeoutMs,
      controller: summarizeController,
      signal,
      onTimeout: () => { summarizeTimedOut = true; },
    });

    let summarizeAttempt: AttemptHandle | undefined;
    let summarizeRetryNumber = 0;
    let summaryMessages = msgs;
    let switchedRoute = false;
    try {
      // A provider emits `failover` immediately before dispatching its fallback
      // with the original params. Stop the stream at that event, adopt the new
      // route's window, and re-budget the summary before the next request.
      for (let routeAttempt = 0; routeAttempt < 3; routeAttempt++) {
        const limits = getContextLimits(activeModel, activeWindow);
        const reserve = summaryOutputReserve(activeWindow);
        // Summary requests carry no tools, but system instructions and the
        // output reserve still count against the route's context window. Bound
        // only after a switch: the primary route already sized the compaction.
        if (switchedRoute) {
          const budget = limits.maxTokens - estimateTokens(SUMMARY_SYSTEM_PROMPT) - reserve;
          const bounded = boundMessagesToBudget(summaryMessages, budget);
          // Nothing fits: skip the summary so compaction uses its local placeholder.
          if (!bounded) return "";
          summaryMessages = bounded;
        }
        let failoverEvent: FailoverEvent | undefined;
        let summarizeSawError = false;
        watchdog.reset();
        attribution?.onRequest(attributeRequest({
          systemPrompt: SUMMARY_SYSTEM_PROMPT, systemPromptFallback: "other",
          messages: summaryMessages, claimText: attribution.claimText,
        }));
        summarizeAttempt = switchedRoute
          ? startStreamAttempt("retry", { originPhase: "summary", retryNumber: ++summarizeRetryNumber })
          : startStreamAttempt("summary");
        for await (const event of provider.stream({
          model: activeModel,
          messages: summaryMessages,
          optimizationPolicy,
          systemPrompt: SUMMARY_SYSTEM_PROMPT,
          effort,
          maxTokens: reserve,
          signal: summarizeController.signal,
        })) {
          if (event.type === "retry") {
            const backoffMs = event.delayMs ?? (() => {
              const match = event.message.match(/Retrying in (\d+)s/);
              return match ? parseInt(match[1], 10) * 1000 : 0;
            })();
            watchdog.suspendForBackoff(backoffMs);
            summarizeAttempt?.finish("retry");
            summarizeAttempt = startStreamAttempt("retry", {
              originPhase: "summary",
              retryNumber: ++summarizeRetryNumber,
            });
            continue;
          }
          if (event.type === "failover") {
            failoverEvent = event;
            break;
          }

          watchdog.reset();
          if (summarizeController.signal.aborted) {
            summarizeAttempt?.finish(summarizeTimedOut ? "timeout" : "abort");
            return "";
          }
          if (event.type === "text_delta") result += event.text;
          if (event.type === "error") summarizeSawError = true;
          if (event.type === "usage") {
            summarizeAttempt?.recordUsage(event);
            // Providers may split input/cache and output usage across events.
            pendingSummarizeUsage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
            pendingSummarizeUsage["inputTokens"]! += event.inputTokens;
            pendingSummarizeUsage["outputTokens"]! += event.outputTokens;
            pendingSummarizeUsage["cacheReadTokens"]! += event.cacheReadTokens ?? 0;
            pendingSummarizeUsage["cacheWriteTokens"]! += event.cacheWriteTokens ?? 0;
          }
        }
        if (summarizeController.signal.aborted) {
          summarizeAttempt?.finish(summarizeTimedOut ? "timeout" : "abort");
          return "";
        }
        summarizeAttempt?.finish(failoverEvent ? "retry" : summarizeSawError ? "error" : "ok");
        summarizeAttempt = undefined;
        if (!failoverEvent) break;
        // The summary's route switch is the route for the next main request,
        // too: adopt its window and pricing before the next dispatch.
        await adoptFailoverRoute(failoverEvent.to);
        pendingFailoverEvents.push(failoverEvent);
        summaryFailoverOccurred = true;
        result = "";
        switchedRoute = true;
      }
    } catch (err) {
      if (summarizeTimedOut || err instanceof ProviderIdleTimeoutError || summarizeController.signal.reason instanceof ProviderIdleTimeoutError) {
        summarizeAttempt?.finish("timeout");
      } else if (summarizeController.signal.aborted || signal?.aborted) {
        summarizeAttempt?.finish("abort");
      } else {
        summarizeAttempt?.finish("error");
      }
      return "";
    } finally {
      if (summarizeAttempt && !summarizeAttempt.isFinished()) {
        summarizeAttempt.finish(
          summarizeTimedOut ? "timeout" : (summarizeController.signal.aborted || signal?.aborted) ? "abort" : "error",
        );
      }
      watchdog.cleanup();
    }
    return result || "";
  };

  // Ask the provider for the window it will actually enforce before the first
  // compaction check runs. The same resolution serves start, route changes,
  // compaction summaries and the fallback pre-dispatch gate below.
  if (signal?.aborted) {
    yield { type: "error", error: new Error("Aborted") };
    return;
  }
  const hostWindow = conversation.getContextWindow?.();
  await resolveRouteContextWindow({
    provider, conversation, model: activeModel, signal,
    requestManualContextWindow: params.requestManualContextWindow,
  });
  // A host may have set a window for the requested model before the loop saw
  // the route. Keep it when the route is unprojected and no provider catalog
  // or manual answer supersedes it.
  if (activeModel === model && conversation.getContextWindow?.() === undefined
    && hostWindow !== undefined && conversation.getManualContextWindow?.(activeModel) === undefined
    && !provider.getContextWindow) {
    conversation.setContextWindow(hostWindow);
  }
  if (signal?.aborted) {
    yield { type: "error", error: new Error("Aborted") };
    return;
  }
  let activeWindow = conversation.getContextWindow?.();
  let lastReportedInputTokens = conversation.getReportedInputTokens?.();
  // Summary streams can fail over too. Those transitions are collected here
  // and published with the compaction result, once per concrete route switch.
  const pendingFailoverEvents: FailoverEvent[] = [];
  const reportedFailoverRoutes = new Set<string>();
  const publishFailover = function* (event: FailoverEvent): Generator<AgentEvent, void, unknown> {
    const key = `${event.from.provider}/${event.from.model}->${event.to.provider}/${event.to.model}`;
    if (reportedFailoverRoutes.has(key)) return;
    reportedFailoverRoutes.add(key);
    yield event;
  };
  const adoptFailoverRoute = async (route: { provider: string; model: string }) => {
    activeProviderName = route.provider;
    activeModel = route.model;
    contextWindowRoute = `${route.provider}/${route.model}`;
    activeWindow = await resolveRouteContextWindow({
      provider, conversation, model: route.model, signal,
      requestManualContextWindow: params.requestManualContextWindow,
    });
    // The previous route's reported usage no longer describes this request.
    conversation.setReportedInputTokens?.(undefined);
    lastReportedInputTokens = undefined;
    leanContext = createRouteLeanContext({
      params, optimizationPolicy, providerName: route.provider, model: route.model, effort,
    });
  };
  conversation.setSystemPrompt?.(systemPrompt ?? "", params.usageAttribution?.systemPromptSegments);
  let reservations = budgetReservations.get(iterationsBudget);
  if (!reservations) {
    reservations = { count: 0, waiters: new Set() };
    budgetReservations.set(iterationsBudget, reservations);
  }
  const sharedReservations = reservations;
  const maxIterations = Math.min(iterationsBudget.total, iterationsBudget.remaining + sharedReservations.count);
  const settleReservation = () => {
    sharedReservations.count--;
    for (const wake of sharedReservations.waiters) wake();
  };
  const initialToolCall = params.initialToolCall;
  // Own the next iteration before a durable drain can consume steering. Keep
  // ownership across awaits/yields, then spend it at the next provider request.
  let continuationReserved = false;
  const releaseContinuation = () => {
    if (continuationReserved) {
      iterationsBudget.remaining++;
      continuationReserved = false;
      settleReservation();
    }
  };
  // Check and acquire synchronously; only a genuinely contended acquisition
  // yields. On waking, retry acquisition rather than trusting stale availability.
  const acquireIteration = (reserve: boolean): boolean | Promise<boolean> => {
    if (signal?.aborted) return false;
    if (hasIteration()) {
      iterationsBudget.remaining--;
      if (reserve) {
        continuationReserved = true;
        sharedReservations.count++;
      }
      return true;
    }
    // Wait only if a refund could make a step available above the floor.
    if (iterationsBudget.remaining + sharedReservations.count <= parentStepReserve) return false;
    return new Promise<void>(resolve => {
      const wake = () => {
        sharedReservations.waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      sharedReservations.waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    }).then(() => acquireIteration(reserve));
  };
  const reserveContinuation = (iteration: number) =>
    iteration + 1 < maxIterations ? acquireIteration(true) : false;
  try {
  for (let iteration = initialToolCall ? -1 : 0; iteration < maxIterations; iteration++) {
    const seededCall = iteration === -1 ? initialToolCall : undefined;
    if (signal?.aborted) {
      yield { type: "error", error: new Error("Aborted") };
      return;
    }
    const iterationRoute = provider.projectRoute?.(model) ?? { provider: provider.name, model };
    activeProviderName = iterationRoute.provider;
    activeModel = iterationRoute.model;
    const routeKey = `${activeProviderName}/${activeModel}`;
    if (routeKey !== contextWindowRoute) {
      contextWindowRoute = routeKey;
      activeWindow = await resolveRouteContextWindow({
        provider, conversation, model: activeModel, signal,
        requestManualContextWindow: params.requestManualContextWindow,
      });
      leanContext = createRouteLeanContext({
        params, optimizationPolicy, providerName: activeProviderName, model: activeModel, effort,
      });
    } else {
      // A host rerender can reapply the configured primary model. Restore the
      // route this loop is actually using, including its window and reported
      // usage, before the next request is prepared.
      conversation.setModel?.(activeModel);
      conversation.setContextWindow?.(activeWindow);
      if (conversation.getReportedInputTokens?.() === undefined && lastReportedInputTokens !== undefined) {
        conversation.setReportedInputTokens?.(lastReportedInputTokens);
      }
    }
    if (signal?.aborted) {
      yield { type: "error", error: new Error("Aborted") };
      return;
    }
    // Reserve the shared request budget before an asynchronous steering drain
    // lets another delegated loop claim the same remaining iteration.
    if (!seededCall && !continuationReserved) {
      const acquired = acquireIteration(false);
      if (!(typeof acquired === "boolean" ? acquired : await acquired)) break;
    }
    // Deliver already accepted startup directives before constructing the first
    // task request. Seeded tool dispatches drain after their paired results.
    if (iteration === 0 && !initialToolCall) {
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return;
      }
      const startupSteers = await collectSteers();
      for (const steer of startupSteers) conversation.injectUserMessage(STEER_DIRECTIVE_PREFIX + steer);
      if (startupSteers.length) yield { type: "steer_applied", directives: startupSteers };
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return;
      }
    }
    // Auto-compact if conversation is getting long
    const { compacted, droppedCount } = await conversation.compactIfNeeded(false, summarize);
    if (compacted) {
      lookupFailure = undefined;
      yield { type: "compacted", droppedCount };
      if (pendingSummarizeUsage) {
        yield { type: "usage", inputTokens: pendingSummarizeUsage["inputTokens"]!, outputTokens: pendingSummarizeUsage["outputTokens"]!, cacheReadTokens: pendingSummarizeUsage["cacheReadTokens"], cacheWriteTokens: pendingSummarizeUsage["cacheWriteTokens"] };
        pendingSummarizeUsage = null;
      }
    }
    for (const event of pendingFailoverEvents.splice(0)) yield* publishFailover(event);

    if (parentStepReserve && signal?.aborted) {
      yield { type: "error", error: new Error("Aborted") };
      return;
    }
    // Graceful shutdown: on the last step, ask for a summary instead of hard-erroring
    const isLastStep = !hasIteration() || iteration === maxIterations - 1;
    if (isLastStep && !seededCall) {
      conversation.addInternalUserMessage(MAX_STEPS_PROMPT);
    }

    let textAccum = "";
    let reasoningAccum = "";
    const assistantContent: ContentBlock[] = [];
    const toolCalls = new Map<
      string,
      { name: string; argsJson: string; providerMetadata?: Record<string, unknown> }
    >();
    let stopReason = "";
    let requestInputTokens = 0;

    const dispatchContext = seededCall ? conversation.getMessages() : undefined;
    if (seededCall) {
      const id = `skill-${crypto.randomUUID()}`;
      const argsJson = JSON.stringify(seededCall.input);
      toolCalls.set(id, { name: seededCall.name, argsJson });
      yield { type: "tool_call_start", toolName: seededCall.name, toolCallId: id };
      yield { type: "tool_call_input_delta", toolCallId: id, argsJson };
    }

    let timedOut = false;
    const timeoutMs = params.providerIdleTimeout;
    const hasIdleTimeout = typeof timeoutMs === "number" && timeoutMs > 0;
    const timeoutError = hasIdleTimeout ? new ProviderIdleTimeoutError(timeoutMs) : undefined;
    let attemptController = new AbortController();
    const makeWatchdog = () => {
      const controller = attemptController;
      return createIdleWatchdog({
        timeoutMs,
        controller,
        signal,
        // Record that the abort was an idle timeout so the stream drain below can
        // preserve partial text and emit provider_idle_timeout rather than a
        // generic abort.
        onTimeout: () => { timedOut = true; },
      });
    };
    let watchdog = makeWatchdog();
    let resetIdleTimer = watchdog.reset;

    const commitPartialText = function* (): Generator<AgentEvent, void, unknown> {
      if (textAccum) {
        if (reasoningAccum) conversation.addAssistantMessage([{ type: "text", text: textAccum }], reasoningAccum);
        else conversation.addAssistantMessage([{ type: "text", text: textAccum }]);
        yield { type: "assistant_message_complete", text: textAccum };
      }
    };

    let activeAttempt: AttemptHandle | undefined;
    const finishMainAttempt = (outcome: Parameters<AttemptHandle["finish"]>[0]) => {
      const attempt = activeAttempt?.finish(outcome);
      activeAttempt = undefined;
      leanContext?.observe(attempt);
    };
    // Gate every main request on the active route's full request budget:
    // messages, system instructions, tool schemas and the output reserve.
    const ensureDispatchFits = async function* (
      target?: { provider: string; model: string },
    ): AsyncGenerator<AgentEvent, boolean> {
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return false;
      }
      const limits = getContextLimits(activeModel, activeWindow);
      const tools = routedSubagentSchema && toolRegistry.get("subagent") === subagent
        ? toolRegistry.getSchemas().map(schema => schema.name === "subagent" ? routedSubagentSchema : schema)
        : toolRegistry.getSchemas();
      const requestTokens = () => estimateRequestTokens({
        messages: conversation.getMessages(), systemPrompt, tools, outputReserve: maxTokens,
      });
      for (let round = 0; requestTokens() > limits.maxTokens && round < 3; round++) {
        const { compacted, droppedCount } = await conversation.compactIfNeeded(true, (msgs) => {
          // The dropped history must not itself become an oversized request on
          // the new route; use the local placeholder in that case.
          return requestFitsWindow({
            model: activeModel, contextWindow: activeWindow,
            messages: msgs, systemPrompt: SUMMARY_SYSTEM_PROMPT,
            outputReserve: summaryOutputReserve(activeWindow),
          }) ? summarize(msgs) : Promise.resolve("");
        });
        if (!compacted) break;
        lookupFailure = undefined;
        yield { type: "compacted", droppedCount };
        if (pendingSummarizeUsage) {
          yield { type: "usage", inputTokens: pendingSummarizeUsage["inputTokens"]!, outputTokens: pendingSummarizeUsage["outputTokens"]!, cacheReadTokens: pendingSummarizeUsage["cacheReadTokens"], cacheWriteTokens: pendingSummarizeUsage["cacheWriteTokens"] };
          pendingSummarizeUsage = null;
        }
        for (const transition of pendingFailoverEvents.splice(0)) yield* publishFailover(transition);
      }
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return false;
      }
      const tokens = requestTokens();
      if (tokens > limits.maxTokens) {
        const label = target
          ? `Fallback to ${target.provider}/${target.model}`
          : `Request to ${activeProviderName}/${activeModel}`;
        yield { type: "error", error: new Error(
          `${label} needs ~${tokens} tokens, but its context window is ${limits.maxTokens}. `
          + "Compact the conversation (for example with /compact) before continuing.",
        ) };
        return false;
      }
      return true;
    };
    // A provider can dispatch its fallback from inside the same stream, right
    // after the failover event. Close the stream at that event, make the
    // target's window safe, and only then prepare and send the fallback
    // request. Closing the generator here prevents an oversized dispatch.
    const prepareFallbackDispatch = async function* (
      event: FailoverEvent,
    ): AsyncGenerator<AgentEvent, boolean> {
      await adoptFailoverRoute(event.to);
      return yield* ensureDispatchFits(event.to);
    };
    try {
      // Seeded skill dispatches are synthetic tool calls with no provider stream; the idle timer only arms when a real stream starts.
      if (!seededCall) {
        const attemptOriginPhase = nextMainAttemptPhase;
        nextMainAttemptPhase = defaultAttemptPhase;
        let retryNumber = 0;
        for (let dispatchRound = 0; dispatchRound < 2; dispatchRound++) {
          if (summaryFailoverOccurred) {
            summaryFailoverOccurred = false;
            // A failover inside summarization already adopted the new window;
            // recheck the retained conversation before the next main request.
            if (!(yield* ensureDispatchFits())) return;
          }
          if (dispatchRound > 0) {
            attemptController = new AbortController();
            watchdog = makeWatchdog();
            resetIdleTimer = watchdog.reset;
            timedOut = false;
          }
          let failoverRequested: FailoverEvent | undefined;
          resetIdleTimer();
          const baseRequest: StreamParams = {
          model: activeModel, messages: conversation.getMessages(),
          tools: routedSubagentSchema && toolRegistry.get("subagent") === subagent
            ? toolRegistry.getSchemas().map(schema => schema.name === "subagent" ? routedSubagentSchema : schema)
            : toolRegistry.getSchemas(),
          systemPrompt, effort, maxTokens, signal: attemptController.signal,
          optimizationPolicy,
        };
        conversation.setTools?.(baseRequest.tools ?? []);
        const prefix = provider.getThinkingPrefix?.(baseRequest) ?? createHash("sha256")
          .update(JSON.stringify([activeProviderName, activeModel, systemPrompt ?? "", baseRequest.tools, effort])).digest("hex");
        conversation.prepareThinkingPrefix?.(prefix);
        baseRequest.messages = conversation.getMessages();
        const providerRequest = leanContext?.dispatch(baseRequest, activeProviderName, prefix) ?? baseRequest;
        attribution?.onRequest(attributeRequest({
          systemPrompt, systemPromptSegments: attribution.systemPromptSegments,
          tools: providerRequest.tools, isMcpTool: mcpToolMatcher(),
          messages: providerRequest.messages, claimText: attribution.claimText,
        }));
        if (continuationReserved) {
          continuationReserved = false;
          settleReservation();
        }
        if (dispatchRound === 0) activeAttempt = startStreamAttempt(attemptOriginPhase);
        streamEvents: for await (const event of provider.stream(providerRequest)) {
          resetIdleTimer();

          if (attemptController.signal.aborted) {
            if (timedOut || attemptController.signal.reason instanceof ProviderIdleTimeoutError) {
              finishMainAttempt("timeout");
              yield* commitPartialText();
              yield { type: "error", error: timeoutError!, reason: "provider_idle_timeout" };
              return;
            }
            finishMainAttempt("abort");
            yield { type: "error", error: new Error("Aborted") };
            return;
          }

          switch (event.type) {
            case "text_delta":
              textAccum += event.text;
              const lastBlock = assistantContent.at(-1);
              if (lastBlock?.type === "text") lastBlock.text = (lastBlock.text ?? "") + event.text;
              else assistantContent.push({ type: "text", text: event.text });
              yield { type: "streaming_text", text: event.text };
              break;

            case "thinking_block":
              assistantContent.push(event.block);
              break;

            case "thinking_delta":
              reasoningAccum += event.text;
              yield { type: "thinking", text: event.text };
              break;

            case "tool_call_start":
              assistantContent.push({ type: "tool_use", toolCallId: event.toolCallId });
              toolCalls.set(event.toolCallId, {
                name: event.toolName,
                argsJson: "",
              });
              yield {
                type: "tool_call_start",
                toolName: event.toolName,
                toolCallId: event.toolCallId,
              };
              break;

            case "tool_call_delta": {
              const call = toolCalls.get(event.toolCallId);
              if (call) {
                call.argsJson += event.argsJson;
                if (event.providerMetadata) {
                  call.providerMetadata = { ...call.providerMetadata, ...event.providerMetadata };
                }
                if (event.argsJson) {
                  yield {
                    type: "tool_call_input_delta",
                    toolCallId: event.toolCallId,
                    argsJson: event.argsJson,
                  };
                }
              }
              break;
            }

            case "usage":
              activeAttempt?.recordUsage(event);
              requestInputTokens += event.inputTokens + (provider.reportsCachedInputSeparately?.(activeModel)
                ? (event.cacheReadTokens ?? 0) + (event.cacheWriteTokens ?? 0) : 0);
              if (requestInputTokens > 0) {
                conversation.setReportedInputTokens?.(requestInputTokens);
                lastReportedInputTokens = requestInputTokens;
              }
              yield { type: "usage", inputTokens: event.inputTokens, outputTokens: event.outputTokens, cacheReadTokens: event.cacheReadTokens, cacheWriteTokens: event.cacheWriteTokens };
              break;

            case "message_end":
              stopReason = event.stopReason;
              break;

            case "failover": {
              // Do not pull the next event: the provider dispatches its
              // fallback immediately after this one. Close the stream here,
              // then gate that dispatch on the target's context window.
              failoverRequested = event;
              activeProviderName = event.to.provider;
              activeModel = event.to.model;
              finishMainAttempt("error");
              activeAttempt = startStreamAttempt("retry", {
                originPhase: attemptOriginPhase,
                retryNumber: ++retryNumber,
              });
              requestInputTokens = 0;
              yield* publishFailover(event);
              break streamEvents;
            }

            case "retry": {
              const backoffMs = event.delayMs ?? (() => {
                const match = event.message.match(/Retrying in (\d+)s/);
                return match ? parseInt(match[1], 10) * 1000 : 0;
              })();
              watchdog.suspendForBackoff(backoffMs);
              finishMainAttempt("retry");
              activeAttempt = startStreamAttempt("retry", {
                originPhase: attemptOriginPhase,
                retryNumber: ++retryNumber,
              });
              // The retried attempt reports its input again.
              requestInputTokens = 0;
              yield event;
              break;
            }

            case "error":
              finishMainAttempt("error");
              yield { type: "error", error: event.error };
              return;
          }
        }
        if (failoverRequested) {
          watchdog.cleanup();
          // Belt and braces: the stream is already closed, and this abort also
          // stops adapters that start eagerly when the provider is resumed.
          attemptController.abort();
          if (!(yield* prepareFallbackDispatch(failoverRequested))) return;
          continue;
        }
        if (attemptController.signal.aborted || signal?.aborted) {
          if (timedOut || attemptController.signal.reason instanceof ProviderIdleTimeoutError) {
            finishMainAttempt("timeout");
            yield* commitPartialText();
            yield {
              type: "error",
              error: timeoutError!,
              reason: "provider_idle_timeout",
            };
            return;
          }
          finishMainAttempt("abort");
          yield { type: "error", error: new Error("Aborted") };
          return;
        }
        finishMainAttempt("ok");
        break;
        }
      }
    } catch (err) {
      if (timedOut || attemptController.signal.reason instanceof ProviderIdleTimeoutError || err instanceof ProviderIdleTimeoutError) {
        finishMainAttempt("timeout");
        yield* commitPartialText();
        yield {
          type: "error",
          error: timeoutError!,
          reason: "provider_idle_timeout",
        };
        return;
      }
      if (signal?.aborted) {
        finishMainAttempt("abort");
        yield { type: "error", error: new Error("Aborted") };
        return;
      }
      finishMainAttempt("error");
      const msg = err instanceof Error ? err.message : String(err);
      if (/context.*(length|window|limit|overflow)|too many tokens|maximum.*token/i.test(msg)) {
        const { compacted: recovered, droppedCount: recoveredCount } = await conversation.compactIfNeeded(true, summarize);
        if (recovered) {
          lookupFailure = undefined;
          yield { type: "compacted", droppedCount: recoveredCount };
          if (pendingSummarizeUsage) {
            yield { type: "usage", inputTokens: pendingSummarizeUsage["inputTokens"]!, outputTokens: pendingSummarizeUsage["outputTokens"]!, cacheReadTokens: pendingSummarizeUsage["cacheReadTokens"], cacheWriteTokens: pendingSummarizeUsage["cacheWriteTokens"] };
            pendingSummarizeUsage = null;
          }
          for (const transition of pendingFailoverEvents.splice(0)) yield* publishFailover(transition);
          continue;
        }
      }
      yield {
        type: "error",
        error: err instanceof Error ? err : new Error(String(err)),
      };
      return;
    } finally {
      if (activeAttempt && !activeAttempt.isFinished()) {
        finishMainAttempt(timedOut ? "timeout" : "abort");
      }
      watchdog.cleanup();
    }

    // Build assistant message content blocks
    const parsedInputs = new Map<string, Record<string, unknown>>();
    const lookupKeys = new Map<string, string>();
    for (const [id, call] of toolCalls) {
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(call.argsJson);
        // Don't key parse fallbacks or unsupported argument shapes. Lookup
        // schemas use flat string, boolean and numeric options.
        if (lookupRecoveryEnabled && LEAN_LOCAL_LOOKUPS.has(call.name)
          && input && typeof input === "object" && !Array.isArray(input)
          && Object.values(input).every(value => typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))) {
          lookupKeys.set(id, `${call.name}:${canonicalJson(input)}`);
        }
      } catch {
        input = { raw: call.argsJson };
      }
      parsedInputs.set(id, input);
      const toolBlock = assistantContent.find(block => block.type === "tool_use" && block.toolCallId === id);
      const content: ContentBlock = {
        type: "tool_use",
        toolCallId: id,
        toolName: call.name,
        toolInput: input,
        ...(call.providerMetadata ? { providerMetadata: call.providerMetadata } : {}),
      };
      if (toolBlock) Object.assign(toolBlock, content);
      else assistantContent.push(content);
    }
    const reasoning = reasoningAccum
      || assistantContent
        .filter((block) => block.type === "thinking" && block.thinking)
        .map((block) => block.thinking!)
        .join("")
      || undefined;
    if (reasoning) conversation.addAssistantMessage(assistantContent, reasoning);
    else conversation.addAssistantMessage(assistantContent);

    // No tool calls — final response (unless edits are unverified or verification failed)
    if (toolCalls.size === 0) {
      lookupFailure = undefined;
      // A provider can abort while exhausting its iterator without another event.
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return;
      }
      const needsVerify = madeEdits && !ranShellAfterEdit;
      const verifyFailed = madeEdits && ranShellAfterEdit && lastShellFailed;
      if ((needsVerify || verifyFailed) && verifyReprompts < MAX_VERIFY_REPROMPTS) {
        verifyReprompts++;
        nextMainAttemptPhase = "verification";
        conversation.addInternalUserMessage(needsVerify ? NEEDS_VERIFY_PROMPT : VERIFY_FAILED_PROMPT);
        continue;
      }
      yield { type: "assistant_message_complete", text: textAccum };
      // Yielding hands control back to the caller, which may cancel the turn.
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return;
      }
      // Late directives must reach another inference, not a discarded child
      // conversation. The drain atomically retains or closes admission.
      const canContinue = await reserveContinuation(iteration);
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return;
      }
      const lateSteers = await collectSteers({ final: true, canContinue });
      if (!lateSteers.length) releaseContinuation();
      for (const steer of lateSteers) {
        conversation.injectUserMessage(STEER_DIRECTIVE_PREFIX + steer);
      }
      if (lateSteers.length > 0) {
        yield { type: "steer_applied", directives: lateSteers };
      }
      if (signal?.aborted) {
        yield { type: "error", error: new Error("Aborted") };
        return;
      }
      if (lateSteers.length > 0) continue;
      // A first response can finish naturally even when it uses the only step. That
      // ambiguity exists only for a one-step budget: with a larger budget, a turn whose
      // first step is its last (an automatic plan continuation, say) ran out of shared steps.
      const stoppedAtLimit = isLastStep && !canContinue
        && (iteration > 0 || initialToolCall !== undefined || iterationsBudget.total > 1);
      yield { type: "turn_complete", ...(stoppedAtLimit ? { stepLimit: iterationsBudget.total } : {}) };
      return;
    }

    // Execute tools and collect results
    yield { type: "assistant_message_complete", text: textAccum };

    // Phase 1: resolve permissions (sequential — needs user input)
    const approved = new Map<string, { input: Record<string, unknown> }>();
    const toolResults: ContentBlock[] = [];

    for (const [id, call] of toolCalls) {
      if (signal?.aborted) break;
      const input = parsedInputs.get(id) ?? { raw: call.argsJson };
      const mutatingFetch = isMutatingFetchCall(call.name, input);
      // Hard block: mutating fetches cannot inherit the read-only SAFE exemption.
      if (params.allowedTools && params.allowedTools.length > 0
        && (!SAFE_TOOLS.has(call.name) || mutatingFetch)
        && !isAllowed(call.name, input, params.allowedTools)) {
        const start = call.name === "run_command" && typeof input.cwd === "string" ? resolveShellCwd(input.cwd) : undefined;
        // Only when the call would be allowed in the workspace; otherwise the cwd is not what blocks it.
        const cwdBlocks = start !== undefined && (start.outside || !start.exists)
          && isAllowed(call.name, { ...input, cwd: undefined }, params.allowedTools);
        const refusal = cwdBlocks
          ? "run_command with a cwd outside the workspace or one that does not exist is not permitted in this mode."
          : `Tool '${call.name}' is not permitted in this mode.`;
        toolResults.push({ type: "tool_result", toolCallId: id, toolResult: refusal, isError: true });
        yield { type: "tool_result", toolName: call.name, output: refusal, isError: true };
        continue;
      }

      const tool = params.toolRegistry.get(call.name);
      const toolDestructiveFlag = tool?.schema.destructive;

      // Only trust destructive:false from builtin tools (SAFE_TOOLS).
      // Non-builtin tools (agents, MCP) cannot lower their own destructive status.
      let isDestructive: boolean;
      if (mutatingFetch || toolDestructiveFlag === true) {
        isDestructive = true;
      } else if (toolDestructiveFlag === false && SAFE_TOOLS.has(call.name)) {
        isDestructive = false;
      } else {
        isDestructive = call.name === "run_command" && isDestructiveCommand(String(input.command ?? ""));
      }

      const gate = params.toolGate;
      // Under a strict gate the allowlist only restricts (checked above); it never pre-approves a call.
      const approvalRules = gate ? undefined : params.allowedTools;
      const destructiveApproved = isDestructive && !mutatingFetch
        && isAllowed(call.name, input, approvalRules, { requirePattern: true });
      const denyWrites = permissionMode === "deny-writes";
      const trustedSafe = toolDestructiveFlag === false && SAFE_TOOLS.has(call.name);
      const backgroundManaged = !gate && call.name === "run_background_job";
      const needsConfirm = !backgroundManaged && ((isDestructive && !destructiveApproved)
        || (gate
          ? !gate.safeTools.has(call.name) && call.name !== "fetch_url" && permissionMode !== "auto-accept"
          : !SAFE_TOOLS.has(call.name)
            && !trustedSafe
            && permissionMode !== "auto-accept"
            && !isAllowed(call.name, input, params.allowedTools)));
      if ((denyWrites && (isDestructive || WRITE_TOOLS.has(call.name))) || (needsConfirm && (denyWrites || !confirmTool))) {
        const reason = denyWrites
          ? "Write operations are denied (--deny-writes mode)."
          : `Tool '${call.name}' requires confirmation but no confirmation handler is available (headless mode).`;
        toolResults.push({ type: "tool_result", toolCallId: id, toolResult: reason, isError: true });
        yield { type: "tool_result", toolName: call.name, output: reason, isError: true };
        continue;
      }
      const denialKey = `${call.name}:${JSON.stringify(input)}`;
      if (needsConfirm && deniedCalls.has(denialKey)) {
        const reason = `User already denied '${call.name}' with these exact arguments. Do not request it again — take a different approach, or stop and explain what you need.`;
        toolResults.push({ type: "tool_result", toolCallId: id, toolResult: reason, isError: true });
        yield { type: "tool_result", toolName: call.name, toolCallId: id, output: reason, isError: true };
        continue;
      }
      if (needsConfirm && confirmTool) {
        // Compute diff preview for file-modifying tools
        let previewDiff: DiffLine[] | undefined;
        try {
          if (call.name === "edit_file" && input.path && input.old_string && input.new_string !== undefined) {
            const { text: content, encoding } = decodeEditableText(await readFile(resolve(String(input.path))));
            const oldString = String(input.old_string);
            const occurrence = input.occurrence;
            if (!canEncode(String(input.new_string), encoding)) {
              // edit_file refuses this edit, so there is no change to preview
            } else if (input.replace_all === true) {
              if (occurrence === undefined && content.includes(oldString)) {
                previewDiff = computeDiff(content, replaceAllMatches(content, oldString, String(input.new_string)));
              }
            } else if (
              (input.replace_all === undefined || input.replace_all === false) &&
              (occurrence === undefined || (typeof occurrence === "number" && Number.isSafeInteger(occurrence) && occurrence > 0))
            ) {
              const { position, count } = findEditOccurrence(content, oldString, occurrence ?? 1);
              if (position !== -1 && (occurrence !== undefined || count === 1)) {
                previewDiff = computeEditDiffAt(content, oldString, String(input.new_string), position);
              }
            }
          } else if (call.name === "write_file" && input.path && input.content) {
            try {
              const oldContent = await readFile(resolve(String(input.path)), "utf-8");
              previewDiff = computeDiff(oldContent, String(input.content));
            } catch {
              // New file — no diff preview
            }
          }
        } catch { }

        // Warn-only: flag write targets that resolve outside the project.
        // Denial is still checkPathBoundary's job inside the tools.
        let warning: string | undefined;
        if (WRITE_TOOLS.has(call.name) && typeof input.path === "string" && input.path) {
          try {
            warning = formatWorkspaceWarning(await checkWrite(input.path, process.cwd()));
          } catch { }
        }

        if (signal?.aborted) break;
        yield { type: "tool_confirmation_request", toolName: call.name, toolCallId: id, input, diffLines: previewDiff, ...(warning ? { warning } : {}) };
        // Yielding also hands control to the UI, which may cancel the turn.
        if (signal?.aborted) break;
        let choice = warning
          ? await confirmTool(call.name, input, previewDiff, tool?.mcpServerName, warning)
          : await confirmTool(call.name, input, previewDiff, tool?.mcpServerName);
        if (signal?.aborted) break;
        // A blanket queue/session approval is not consent for this HTTP mutation.
        if (mutatingFetch && choice === "always") choice = "no";
        if (choice === "always") {
          // Clamp to the org floor: interactive "Always" must not loosen a
          // managed permission policy below deny-writes/ask.
          permissionMode = clampPermissionMode("auto-accept", params.permissionFloor);
        } else if (choice !== "yes") {
          deniedCalls.add(denialKey);
          const rawFeedback = typeof choice === "object" && choice !== null && "feedback" in choice && typeof choice.feedback === "string"
            ? choice.feedback.trim()
            : undefined;
          const feedback = rawFeedback ? truncateGraphemes(rawFeedback, MAX_FEEDBACK_LENGTH) : undefined;
          const reason = feedback
            ? `User denied this tool call with feedback: ${feedback}\nDo not retry it with the same arguments — take a different approach, or stop and explain what you need.`
            : "User denied this tool call. Do not retry it with the same arguments — take a different approach, or stop and explain what you need.";
          toolResults.push({ type: "tool_result", toolCallId: id, toolResult: reason, isError: true });
          yield { type: "tool_result", toolName: call.name, toolCallId: id, output: reason, isError: true };
          continue;
        }
      }
      approved.set(id, { input });
    }

    if (signal?.aborted) {
      // Preserve every tool_use/result pair, including approved-but-not-run calls.
      const answered = new Set(toolResults.map(result => result.toolCallId));
      for (const [id, call] of toolCalls) {
        if (answered.has(id)) continue;
        toolResults.push({ type: "tool_result", toolCallId: id, toolResult: "Tool cancelled.", isError: true });
        yield { type: "tool_result", toolName: call.name, toolCallId: id, output: "Tool cancelled.", isError: true };
      }
      conversation.addToolResults(toolResults);
      yield { type: "error", error: new Error("Aborted") };
      return;
    }

    // A different call (even in parallel), a refusal, or an ambiguous batch
    // may mean new evidence. Only carry a streak through homogeneous batches.
    let lookupBatch: { key: string; tool: ToolDefinition; cwd: string } | undefined;
    if (lookupKeys.size > 0 && lookupKeys.size === toolCalls.size && approved.size === toolCalls.size
      && assistantContent.filter(block => block.type === "tool_use").length === toolCalls.size) {
      const [[id, key]] = lookupKeys;
      const { name } = toolCalls.get(id)!;
      const tool = toolRegistry.get(name);
      if (tool && toolRegistry.isReserved(name) && !tool.mcpServerName && !tool.schema.destructive
        && [...lookupKeys.values()].every(other => key === other)) {
        lookupBatch = { key, tool, cwd: process.cwd() };
      }
    }
    if (!lookupBatch || lookupFailure?.key !== lookupBatch.key || lookupFailure.tool !== lookupBatch.tool
      || lookupFailure.cwd !== lookupBatch.cwd) lookupFailure = undefined;

    // This is not a retry: every skipped model request still gets its own
    // result, explicitly distinguished from a fresh execution.
    if (lookupFailure && lookupFailure.count >= LEAN_LOOKUP_FAILURE_LIMIT) {
      const output = `Skipped unchanged lookup after repeated failures. Check the active workspace and correct the path or query, or report what is blocking you.\nLast error: ${lookupFailure.output}`;
      for (const [id] of approved) {
        toolResults.push({ type: "tool_result", toolCallId: id, toolResult: output, isError: true });
        yield { type: "tool_result", toolName: toolCalls.get(id)!.name, toolCallId: id, output, isError: true };
      }
      approved.clear();
    }

    // Phase 2: execute approved tools in parallel
    let guideLookupRecovery = false;
    let hasTestRun = false;
    let hasTestFailure = false;
    // Every tool that crossed the repeated-failure threshold this batch, in the
    // order it crossed. At most one redirect is injected per batch, but a
    // candidate may go stale (a later success or changed arguments for the same
    // call deletes its streak), so the injection site picks the first candidate
    // whose streak is still live rather than latching the first crosser. Each
    // carries the streak and its key for that liveness check and to mark it
    // delivered only on actual injection (so a suppressed redirect recurs).
    const repeatedFailureCandidates: { name: string; attempts: number; key: string; streak: { redirected: boolean } }[] = [];
    if (approved.size > 0) {
      const entries = [...approved.entries()].map(([id, { input }]) => {
        const call = toolCalls.get(id)!;
        return { id, name: call.name, input };
      });

      const pendingOutputs = new Map<string, string>();
      let wakeOutputs: (() => void) | null = null;
      let batchDone = false;
      const wakeOutputConsumer = () => {
        if (wakeOutputs) {
          const resolve = wakeOutputs;
          wakeOutputs = null;
          resolve();
        }
      };
      const outputForwarder = createThrottledOutputForwarder((toolCallId, output) => {
        pendingOutputs.set(toolCallId, output);
        wakeOutputConsumer();
      });

      const execPromise = Promise.all(
        entries.map(async (entry) => {
          const result = await toolRegistry.execute(entry.name, entry.input, {
            optimizationPolicy,
            ...(attemptLedger ? { attemptLedger } : {}),
            ...(entry.name === "read_file" && inflightTextReads ? { inflightTextReads } : {}),
            signal,
            ...(entry.name === "run_command" && params.liveToolOutput === true ? { onOutput: outputForwarder.forCall(entry.id) } : {}),
            ...(dispatchContext ? { conversation: dispatchContext, systemPrompt, systemPromptSegments: attribution?.systemPromptSegments, permissionMode } : {}),
            // Host-supplied, never from tool input.
            ...(params.headless === true ? { headless: true } : {}),
            ...(entry.name === "subagent" ? {
              leanRouting: routedSubagentSchema && toolRegistry.get("subagent") === subagent ? routingSnapshot ?? null : null,
            } : {}),
            backgroundPolicy: entry.name === "run_background_job" ? {
              // Background consent is exact-spec: generic Always/allowedTools
              // choices must not widen an ask-mode background grant.
              permissionMode: params.backgroundPermissionMode ?? params.permissionMode ?? "ask",
              headlessApprovedActions: [],
              signal,
              confirmBackgroundAction: confirmTool
                ? async (action, spec, subject) => {
                    const choice = await confirmTool("run_background_job", { action, spec, subject });
                    return choice === "yes" || choice === "always";
                  }
                : undefined,
            } : undefined,
          });
          return { ...entry, result };
        }),
      ).finally(() => {
        batchDone = true;
        outputForwarder.dispose();
        wakeOutputConsumer();
      });

      try {
        while (!batchDone || (!signal?.aborted && pendingOutputs.size > 0)) {
          if (!signal?.aborted && pendingOutputs.size > 0) {
            const [[toolCallId, output]] = pendingOutputs;
            pendingOutputs.delete(toolCallId);
            yield { type: "tool_output", toolCallId, output };
            continue;
          }
          if (batchDone) break;
          await new Promise<void>((resolve) => {
            wakeOutputs = resolve;
          });
        }
      } finally {
        outputForwarder.dispose();
      }

      const execResults = await execPromise;

      if (lookupBatch) {
        const output = execResults[0]?.result.output;
        // Use the full diagnostic, not the generic redirect's lossy signature.
        // Don't carry rich, truncated, denied, or cancelled results forward.
        if (output && output.length <= 2000 && !/denied|not permitted|not allowed|cancelled|truncated/i.test(output)
          && execResults.every(({ result }) => result.isError && result.output === output && !result.contentBlocks?.length)) {
          const count = lookupFailure?.output === output ? lookupFailure.count : 0;
          lookupFailure = { ...lookupBatch, output, count: count + execResults.length };
          guideLookupRecovery = lookupFailure.count >= LEAN_LOOKUP_FAILURE_LIMIT;
        } else {
          lookupFailure = undefined;
        }
      }

      // Promise.all gives no ordering guarantee between edits and checks.
      // Any successful edit invalidates old evidence and all checks in this batch.
      const batchEdited = execResults.some(({ name, result }) =>
        (name === "edit_file" || name === "write_file") && !result.isError,
      );
      if (execResults.some(({ name, result }) => (WRITE_TOOLS.has(name) && !result.isError) || name === "run_command")) {
        invalidateProjectFileIndex(process.cwd());
      }
      if (batchEdited) {
        madeEdits = true;
        ranShellAfterEdit = false;
        lastShellFailed = false;
      } else if (madeEdits) {
        const checks = execResults.filter(({ name, result }) =>
          name === "run_command" || (name === "run_tests"
            && (result.isError || result.verification?.status === "failed" || result.verification?.status === "passed")),
        );
        if (checks.length > 0) {
          ranShellAfterEdit = true;
          // Failure wins regardless of input-array or completion order.
          lastShellFailed = checks.some(({ result }) => result.isError || result.verification?.status === "failed");
        }
      }

      for (const { id, name, input, result: initialResult } of execResults) {
        let result = initialResult;
        if (name === "run_tests") {
          if (result.verification?.failureKind !== "runner_unavailable") {
            hasTestRun = true;
            if (result.isError) hasTestFailure = true;
          }
        }
        const hookDef = getHookForTool(name, input, params.hooks);
        if (hookDef && !result.isError && !signal?.aborted) {
          yield { type: "hook_start", hook: hookDef.hook, toolName: name, toolCallId: id };
          const hookOutput = await runHook(hookDef.hook, hookDef.vars, signal);
          yield {
            type: "hook_end",
            hook: hookDef.hook,
            toolName: name,
            toolCallId: id,
            hasOutput: Boolean(hookOutput),
            ...(hookOutput ? { output: hookOutput } : {}),
          };
          if (hookOutput) {
            const hookText = `\n\n[Hook output]: ${hookOutput}`;
            result = await boundToolResult({
              ...result,
              output: result.output + hookText,
              contentBlocks: result.contentBlocks?.length
                ? [...result.contentBlocks, { type: "text", text: hookText }]
                : result.contentBlocks,
            });
          }
        }
        // Track consecutive identical failures to catch a stuck retry loop.
        // Keyed by tool + arguments; the error signature decides whether this
        // is the *same* failure as last time. Any of a success, changed
        // arguments, or a changed error counts as progress and resets.
        const streakKey = `${name}:${canonicalJson(input)}`;
        // Changing the arguments for a tool is a change of approach — drop every
        // other streak for the same tool so a stale counter (A → A → B → A)
        // cannot resurrect and trigger a false "three in a row".
        for (const key of failureStreaks.keys()) {
          if (key !== streakKey && key.startsWith(`${name}:`)) failureStreaks.delete(key);
        }
        if (result.isError) {
          const errorSig = errorSignature(result.output);
          const prior = failureStreaks.get(streakKey);
          if (prior && prior.errorSig === errorSig) {
            prior.count++;
            // Flag the streak once it crosses the threshold; it is only marked
            // `redirected` when the prompt is actually injected (see below), so
            // a batch that suppresses the redirect still delivers it later.
            if (prior.count >= REPEATED_FAILURE_THRESHOLD && !prior.redirected) {
              repeatedFailureCandidates.push({ name, attempts: prior.count, key: streakKey, streak: prior });
            }
          } else {
            // First failure, or a *different* error for the same call — a
            // changed error means something moved, so start a fresh streak.
            failureStreaks.set(streakKey, { errorSig, count: 1, redirected: false });
          }
        } else {
          // Success for this exact call is progress — forget any prior streak.
          failureStreaks.delete(streakKey);
        }
        yield { type: "tool_result", toolName: name, toolCallId: id, output: result.output, isError: result.isError, diffLines: result.diffLines };
        toolResults.push({
          type: "tool_result",
          toolCallId: id,
          toolResult: result.output,
          toolResultContent: result.contentBlocks,
          isError: result.isError,
        });
      }
    }

    conversation.addToolResults(toolResults);
    // Tool execution and result yields may cancel the turn, even when a child
    // has consumed the last shared iteration. Keep history paired before exiting.
    if (signal?.aborted) {
      yield { type: "error", error: new Error("Aborted") };
      return;
    }

    // Deliver /steer directives typed while this turn was running. This is the
    // safe point: tool results have just been appended, so a user message here
    // never splits an assistant tool_use from its tool_result (which providers
    // reject). Draining before the next provider call means the model sees the
    // directive within the same turn.
    const canContinue = await reserveContinuation(iteration);
    if (signal?.aborted) {
      yield { type: "error", error: new Error("Aborted") };
      return;
    }
    const steers = await collectSteers({ canContinue, final: !canContinue });
    for (const steer of steers) {
      conversation.injectUserMessage(STEER_DIRECTIVE_PREFIX + steer);
    }
    if (steers.length > 0) {
      lookupFailure = undefined;
      yield { type: "steer_applied", directives: steers };
    }

    if (hasTestFailure) {
      testRepairAttempts++;
      if (testRepairAttempts <= MAX_REPAIR_ATTEMPTS) {
        conversation.addInternalUserMessage(testsFailedPrompt(testRepairAttempts, MAX_REPAIR_ATTEMPTS));
      }
    } else if (hasTestRun) {
      testRepairAttempts = 0;
    }

    // A tool has repeated the same failure; nudge once to break the loop. The
    // test-repair path above already covers failing test runs, so skip it when
    // that fired this batch to avoid stacking two redirects on the same turn.
    // Pick the first candidate whose streak is still live: a later result in the
    // same batch (a success, or changed arguments for the same tool) may have
    // deleted a candidate's streak, and a stale candidate must not block a still
    // valid one from a different tool. Mark delivered only on actual injection,
    // so a suppressed redirect is re-offered on the next identical failure.
    if (guideLookupRecovery && lookupFailure) {
      const streak = failureStreaks.get(lookupFailure.key);
      if (streak) streak.redirected = true;
      conversation.addInternalUserMessage(
        "Lean lookup recovery: The same local lookup failed twice or more without new evidence. Check the active workspace and inspect the error; correct the path, range, or search pattern, or use a different authorized lookup to locate the evidence. If you cannot proceed, report the blocker or ask for clarification.",
      );
    } else if (!hasTestFailure) {
      const live = repeatedFailureCandidates.find(
        (candidate) => failureStreaks.get(candidate.key) === candidate.streak,
      );
      if (live) {
        live.streak.redirected = true;
        conversation.addInternalUserMessage(
          repeatedFailurePrompt(live.name, live.attempts),
        );
      }
    }
  }

  // Budget exhaustion must not turn cancellation into normal completion.
  if (signal?.aborted) {
    yield { type: "error", error: new Error("Aborted") };
    return;
  }

  // No inference remains: reject pending durable directives without acknowledging
  // them as delivered or appending them to a soon-to-be-discarded conversation.
  await collectSteers({ final: true, canContinue: false });
  if (parentStepReserve && signal?.aborted) {
    yield { type: "error", error: new Error("Aborted") };
    return;
  }
  // Exhaustion is incomplete work, not an assistant answer or successful turn.
  // Reuse the error path so every loop consumer terminates with error status.
  yield {
    type: "error",
    reason: "iterations_exhausted",
    error: new Error(parentStepReserve && iterationsBudget.remaining > 0 && !hasIteration()
      ? "Delegation stopped: remaining iterations are reserved for parent verification and the final answer"
      : "Agent reached maximum iterations"),
  };
  } finally {
    // Includes empty final drains, cancellation, drain failures and iterator return.
    releaseContinuation();
  }
}
