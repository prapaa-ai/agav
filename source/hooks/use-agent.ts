import { useState, useCallback, useRef, useEffect } from "react";
import { useApp, subscribeToAnimationClock } from "../ink/index.js";
import type { DisplayMessage } from "../components/message-list.js";
import { formatKeyStroke } from "../config/keybindings.js";
import { ELAPSED_SHOW_AFTER_MS, type ToolCallInfo } from "../components/tool-call-display.js";
import type { RetryStatus } from "../components/streaming-response.js";
import type { LLMProvider, ContentBlock, InvocationReason, Message, ToolSchema } from "../providers/types.js";
import type { AgavConfig } from "../config/config.js";
import { ConversationState, type SessionExportContext } from "../agent/conversation.js";
import { leanFeatureEnabled, resolveOptimizationPolicy, type OptimizationPolicy } from "../agent/optimization.js";
import { AttemptLedger, type AttemptHandle, type AttemptPhase } from "../agent/attempt-ledger.js";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import { clampPermissionMode } from "../config/org-config.js";
import { isAuthFailure, rejectedKeyHint } from "../config/startup.js";
import { isInternalUserMessage } from "../agent/internal-prompts.js";
import { createToolRegistry } from "../tools/registry-factory.js";
import type { ToolRegistry } from "../tools/registry.js";
import { saveSession, saveSessionDraft, type SessionRecord } from "../config/history.js";
import { saveSessionState } from "../config/session-state.js";
import { reserveAttachmentIds } from "../utils/attachments.js";
import { clearAttachmentRegistry } from "../utils/attachment-registry.js";
import { addRequestAttribution, attributeRequest, hasRecordedUsage, includesRecordedUsage, offsetPromptSegments, restoreUsageAttribution, type PromptSegment, type UsageAttribution, type UsageComponents } from "../utils/usage-attribution.js";
import {
  shouldAutoPlan,
  shouldBypassPlannerForLookup,
  isExplicitPlanOptOut,
  resolveLeanPlanAction,
  savePlan,
  loadPlan,
  clearPlan,
  isPlanActive,
  setPlanScope,
  adoptPlanScope,
  prunePlans,
  formatPlanForPrompt,
  ensurePlanFile,
  type Plan,
} from "../agent/planner.js";
import { MCPAuthenticationRequiredError } from "../mcp/oauth.js";
import { formatMCPAuthenticationWarning } from "../mcp/auth-status.js";
import { MCPManager, describeStartupFailure, isMCPServerConfig, redactMCPConfigSecrets } from "../mcp/manager.js";
import type { MCPServerStatus } from "../mcp/manager.js";
import { createPromptCommand } from "../mcp/prompt-command.js";
import type { AttemptLedgerReport, SlashCommand } from "../commands/types.js";
import { loadPlugins } from "../plugins/loader.js";
import { createSubagentTool } from "../tools/subagent.js";
import { ConfirmationQueue, type QueuePosition } from "../agent/confirmation-queue.js";
import type { SubagentProgress } from "../agent/subagent-types.js";
import { expandFileMentions } from "../utils/file-mentions.js";
import { outputTokensPerSecond } from "../utils/output-speed.js";
import { TurnActivity, formatTurnSummary, type SessionExitSummary } from "../utils/turn-summary.js";
import { loadSkills, getCachedSkills } from "../skills/loader.js";
import { createSkillTool } from "../skills/tool.js";
import { makeAgentProgressTracker } from "../agent/subagent-progress.js";
import { createSkillSlashCommand } from "../skills/commands.js";
import { maybeRunBackgroundImprovement } from "../skills/improvement.js";
import { drainSteers, queueSteer, queueSubagentSteer } from "../commands/steer.js";
import { computeContextOccupancy, contextFillPercent } from "../commands/context-usage.js";
import { useSessionAttachment } from "./use-session-attachment.js";
import type { PendingSessionApproval } from "../sessions/approvals.js";

/**
 * Whether an event is output from the request being retried, which ends the retry line.
 * A failed attempt can report usage or an empty text delta before its retry event, so those
 * don't count. The switch is exhaustive: a new event type must be classified here.
 */
function endsRetry(event: AgentEvent): boolean {
  switch (event.type) {
    case "streaming_text":
    case "thinking":
      return event.text.length > 0;
    case "retry":
    case "usage":
    case "error":
      return false;
    case "failover":
      return true;
    case "planning":
    case "compacted":
    case "tool_call_start":
    case "tool_call_input_delta":
    case "tool_confirmation_request":
    // Live shell output only arrives while tools run, after the response streamed.
    case "tool_output":
    case "hook_start":
    case "hook_end":
    case "tool_result":
    case "assistant_message_complete":
    case "turn_complete":
    case "steer_applied":
      return true;
    default: {
      const unhandled: never = event;
      return unhandled;
    }
  }
}

function stepLimitNotice(limit: number): string {
  return `Stopped at the ${limit}-step limit. Reply "continue" to keep going, or raise maxIterations.`;
}

let messageId = 0;
/** Generate incremental display ids so transient UI rows have stable React keys. */
function nextId(): string {
  return String(++messageId);
}

/** Plain-JSON deep equality (compares arrays tail-first, zero string allocations). */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = a.length - 1; i >= 0; i--) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (!Object.prototype.hasOwnProperty.call(b, key) ||
        !jsonEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
      return false;
    }
  }
  return true;
}

interface AttachedTranscriptSnapshot {
  generation: string;
  messages: Message[];
  transcriptHead?: string;
  transcriptTailStart?: number;
  transcriptComplete?: boolean;
  compacted?: boolean;
  systemPrompt?: string;
  tools?: ToolSchema[];
  stepLimit?: number;
}

function sameAttachedTranscript(prev: AttachedTranscriptSnapshot | null, next: AttachedTranscriptSnapshot): boolean {
  if (!prev) return false;
  if (prev.generation !== next.generation ||
      prev.transcriptHead !== next.transcriptHead ||
      prev.transcriptTailStart !== next.transcriptTailStart ||
      prev.transcriptComplete !== next.transcriptComplete ||
      prev.compacted !== next.compacted ||
      prev.stepLimit !== next.stepLimit ||
      prev.systemPrompt !== next.systemPrompt) {
    return false;
  }
  return jsonEqual(prev.messages, next.messages) && jsonEqual(prev.tools, next.tools);
}

/**
 * Rebuild the visible transcript from the conversation the model sees — on
 * resume, and whenever the screen is redrawn. The two are not the same list:
 * the conversation also carries prompts the agent wrote to steer itself, and
 * carries the user's turns as they were sent rather than as they were typed.
 */
export function messagesToDisplay(msgs: Message[]): DisplayMessage[] {
  const displayMsgs: DisplayMessage[] = [];
  for (const msg of msgs) {
    // Prompts the agent injected to steer itself are user turns to the model
    // only; rebuilding the transcript from them is what made a resumed session
    // quote its own instructions back at the user.
    if (isInternalUserMessage(msg)) continue;
    // Falling through to the raw blocks would show the text as sent rather
    // than as typed — @mentions expanded, per-turn context appended.
    const rendered = msg.displayText ?? msg.sourceText;
    if (rendered) {
      displayMsgs.push({
        id: nextId(),
        role: msg.role === "user" ? "user" : "assistant",
        content: rendered,
        sourceText: msg.sourceText,
        invocationReason: msg.invocationReason,
      });
      continue;
    }
    for (const block of msg.content) {
      if (block.type === "text" && block.text) {
        displayMsgs.push({
          id: nextId(),
          role: msg.role === "user" ? "user" : "assistant",
          content: block.text,
        });
      }
    }
  }
  return displayMsgs;
}

/** A transcript entry with no conversation message behind it, such as `/watch` or `!cmd` output. */
export interface DisplayOnlyEntry {
  message: DisplayMessage;
  /** The conversation's messages when the entry was added. */
  after: Message[];
}

/**
 * Rebuild the transcript from `messages` with each display-only entry back in place: after
 * the latest message that preceded it and is still in the conversation, either the same
 * object or a copy that compaction kept, matched by what the transcript shows for it. So
 * entries stay put when nothing changed, follow the turns that compaction kept, and stay
 * at the end when later turns were removed. An entry whose earlier messages were all
 * compacted away goes first.
 */
export function messagesWithDisplayOnly(messages: Message[], entries: DisplayOnlyEntry[]): DisplayMessage[] {
  const shown = messages.map((message) => messagesToDisplay([message]));
  const signature = (display: DisplayMessage[]) => display.map((entry) => `${entry.role}\n${entry.content}`).join("\n\n");
  const indexOf = new Map(messages.map((message, index) => [message, index]));
  // Later duplicates overwrite earlier ones, so a repeated text matches its latest copy.
  const indexOfShown = new Map<string, number>();
  shown.forEach((display, index) => { if (display.length > 0) indexOfShown.set(signature(display), index); });
  const placed = new Map<number, DisplayMessage[]>();
  for (const entry of entries) {
    let at = -1;
    for (let i = entry.after.length - 1; i >= 0 && at < 0; i--) {
      const earlier = entry.after[i]!;
      const display = indexOf.has(earlier) ? undefined : messagesToDisplay([earlier]);
      at = indexOf.get(earlier) ?? (display && display.length > 0 ? indexOfShown.get(signature(display)) ?? -1 : -1);
    }
    placed.set(at, [...(placed.get(at) ?? []), entry.message]);
  }
  return [...(placed.get(-1) ?? []), ...shown.flatMap((display, index) => [...display, ...(placed.get(index) ?? [])])];
}

/**
 * How many times the plan auto-continue may resubmit a step that has not moved
 * off `pending`/`in_progress` before it stops and hands control back.
 */
const MAX_PLAN_STEP_ATTEMPTS = 3;

import type { ConfirmResult } from "../agent/loop.js";
import type { DiffLine } from "../utils/diff.js";

export interface PendingConfirmation {
  toolName: string;
  input: Record<string, unknown>;
  diffLines?: DiffLine[];
  mcpServerName?: string;
  resolve: (choice: ConfirmResult) => void;
  subagentId?: string;
  subagentTask?: string;
  explicitApprovalOnly?: boolean;
  warning?: string;
  sessionApproval?: PendingSessionApproval;
}

export interface PendingContextWindowRequest {
  model: string;
  resolve: (tokens: number | undefined) => void;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface UseAgentReturn {
  messages: DisplayMessage[];
  streamingText: string;
  thinkingText: string;
  isLoading: boolean;
  toolCalls: ToolCallInfo[];
  error: string | null;
  errorRetryable: boolean;
  mcpAuthWarning: string | null;
  mcpStartupWarnings: string[];
  pendingConfirmation: PendingConfirmation | null;
  /** The shown prompt's place among the queued ones; null for a worker session's prompt. */
  confirmationPosition: QueuePosition | null;
  pendingContextWindowRequest: PendingContextWindowRequest | null;
  resolveContextWindowRequest: (tokens: number | undefined) => void;
  tokenUsage: TokenUsage;
  loadedPlugins: string[];
  pluginFailures: string[];
  mcpServers: string[];
  getMCPAuthenticationRequired: () => string[];
  getMCPServerStatuses: () => MCPServerStatus[];
  getMCPTools: () => import("../mcp/types.js").MCPTool[];
  logoutMCPServer: (name: string) => Promise<void>;
  authenticateMCPServer: (name: string) => Promise<void>;
  reconnectMCPServer: (name: string) => Promise<number>;
  mcpPromptCommands: SlashCommand[];
  skillCommands: SlashCommand[];
  agentCommands: SlashCommand[];
  mcpResourceCount: number;
  mcpPromptCount: number;
  subagentStates: SubagentProgress[];
  activePlan: Plan | null;
  refreshPlan: () => void;
  submit: (input: string, extraBlocks?: ContentBlock[], displayText?: string, followUpMessages?: DisplayMessage[], invocationReason?: InvocationReason, skillInvocation?: { name: string; arguments: string }) => Promise<boolean>;
  submitToAgent: (agentName: string, query: string, displayText: string, fullAccess?: boolean) => Promise<boolean>;
  refreshAgentCommands: () => Promise<void>;
  addDisplayMessage: (msg: DisplayMessage) => void;
  cancel: () => void | Promise<void>;
  detachSession: () => Promise<string>;
  canDetach: boolean;
  isWorkerAttached: boolean;
  steer: (directive: string, subagentId?: string) => Promise<void>;
  cancelSubagent: (id: string) => void;
  clearMessages: () => void;
  /** `expected` is the prompt the caller rendered; the answer is dropped if a different prompt is displayed by now. Returns the answer delivered. */
  confirmTool: (choice: ConfirmResult, expected?: PendingConfirmation) => ConfirmResult | undefined;
  /**
   * The permission mode in force for the session: the session "Always" override
   * when set, otherwise the config default, clamped to the org floor. Reflects
   * the live decision that `config.permissionMode` does not.
   */
  getEffectivePermissionMode: () => AgavConfig["permissionMode"];
  /** `getEffectivePermissionMode()` as of this render. */
  effectivePermissionMode: AgavConfig["permissionMode"];
  /**
   * Explicitly set the session permission mode (clamped to the org floor).
   * Returns the mode actually applied after clamping.
   */
  setSessionPermissionMode: (mode: AgavConfig["permissionMode"]) => AgavConfig["permissionMode"];
  /** Queue a confirmation outside an agent turn (e.g. from a slash command). */
  requestConfirmation: (toolName: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<ConfirmResult>;
  conversation: ConversationState;
  toolRegistry: ToolRegistry;
  saveNow: (extraUsage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) => void;
  saveDraft: (draft: string | null) => Promise<void>;
  refreshDisplay: () => void;
  addTokenUsage: (usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) => void;
  /** `/usage`: estimated cumulative input by component for this session, if any request was attributed. */
  getUsageAttribution: () => UsageAttribution | undefined;
  /** Record one request's estimate (requests made outside the agent loop, e.g. `/compact`). */
  addUsageAttribution: (components: UsageComponents) => void;
  /** `/cost-efficient`: local Lean attempt ledger summary, or unavailable on worker handoff. */
  getAttemptLedgerReport: () => AttemptLedgerReport;
  loadSession: (session: SessionRecord) => void;
  activateSession: (id: string, name?: string) => void;
  renameSession: (name: string) => void;
  isGenerationPaused: boolean;
  togglePause: () => void;
  interveneWhilePaused: (input: string, extraBlocks?: ContentBlock[], displayText?: string, followUpMessages?: DisplayMessage[], invocationReason?: InvocationReason) => Promise<boolean>;
  sessionId: string | undefined;
  sessionName: string | undefined;
  getExitSummary: () => SessionExitSummary;
  transcriptRevision: number;
  turnStartTime: number | null;
  lastTurnDurationMs: number | null;
  lastTurnOutcome?: { id: number; durationMs: number; cancelled: boolean } | null;
  outputTokensPerSecond: number | null;
  /** The provider retry being waited on, shown as one live line instead of a transcript entry per attempt. */
  retryStatus: RetryStatus | null;
  /** Context window fill as a whole percentage; undefined when the window or the usage is unknown. */
  contextPercent: number | undefined;
  iterationsBudget?: { remaining: number; total: number };
}

/**
 * Wrap a setter so `queue` delivers only the latest value, once per shared
 * animation-clock tick. Calling the setter itself applies at once and drops a queued value.
 */
function clockPaced<T>(apply: (value: T) => void) {
  let queued: { value: T } | undefined;
  let unsubscribe: (() => void) | undefined;
  const cancel = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    queued = undefined;
  };
  const set = (value: T) => {
    cancel();
    apply(value);
  };
  const queue = (value: T) => {
    queued = { value };
    unsubscribe ??= subscribeToAnimationClock(() => set(queued!.value));
  };
  return Object.assign(set, { queue, cancel });
}

export interface UseAgentOptions {
  /** Read the latest selection when a new turn is admitted, not at render time. */
  getOptimizationPolicy?: () => OptimizationPolicy;
}

function endsWithBrace(s: string): boolean {
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    return c === 125;
  }
  return false;
}

/** Own the agent lifecycle, conversation state, tool events, persistence, and confirmations. */
export function useAgent(
  provider: LLMProvider | null,
  config: AgavConfig,
  resumeMessages?: import("../providers/types.js").Message[],
  resumeSessionId?: string,
  resumeTokenUsage?: import("../config/history.js").SessionTokenUsage,
  resumeCompacted?: boolean,
  resumeSessionName?: string,
  resumeRuntime?: SessionRecord["runtime"],
  resumePermissionMode?: AgavConfig["permissionMode"],
  resumeUsageAttribution?: UsageAttribution,
  resumeExportContext?: SessionExportContext,
  options?: UseAgentOptions,
): UseAgentReturn {
  const { resetDisplay } = useApp();
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [streamingText, applyStreamingText] = useState("");
  const [setStreamingText] = useState(() => clockPaced(applyStreamingText));
  useEffect(() => setStreamingText.cancel, [setStreamingText]);
  const [thinkingText, applyThinkingText] = useState("");
  const [setThinkingText] = useState(() => clockPaced(applyThinkingText));
  useEffect(() => setThinkingText.cancel, [setThinkingText]);
  const [isLoading, setIsLoading] = useState(false);
  const [turnStartTime, setTurnStartTime] = useState<number | null>(null);
  const turnStartTimeRef = useRef<number | null>(null);
  const [lastTurnDurationMs, setLastTurnDurationMs] = useState<number | null>(null);
  const turnOutcomeSeqRef = useRef(0);
  const [lastTurnOutcome, setLastTurnOutcome] = useState<{ id: number; durationMs: number; cancelled: boolean } | null>(null);
  const [outputSpeed, setOutputSpeed] = useState<number | null>(null);
  const [retryStatus, setRetryStatus] = useState<RetryStatus | null>(null);
  /** Set turn start time in both state (for UI) and ref (for synchronous reads). */
  const updateTurnStart = useCallback((ts: number | null) => {
    turnStartTimeRef.current = ts;
    setTurnStartTime(ts);
  }, []);
  /** Finalize the turn timer: compute duration from the ref, then clear both. Returns the duration, if the timer was running. */
  const finalizeTurnTimer = useCallback((cancelled = false): number | null => {
    const start = turnStartTimeRef.current;
    const duration = start === null ? null : Date.now() - start;
    if (duration !== null) {
      setLastTurnDurationMs(duration);
      turnOutcomeSeqRef.current += 1;
      setLastTurnOutcome({ id: turnOutcomeSeqRef.current, durationMs: duration, cancelled });
    }
    turnStartTimeRef.current = null;
    setTurnStartTime(null);
    return duration;
  }, []);
  const [toolCalls, setToolCalls] = useState<ToolCallInfo[]>([]);
  const [error, setErrorState] = useState<string | null>(null);
  const [errorRetryable, setErrorRetryable] = useState(false);
  const setError = useCallback((message: string | null, retryable = false) => {
    setErrorState(message);
    setErrorRetryable(Boolean(message) && retryable);
  }, []);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null);
  const pendingConfirmationRef = useRef<PendingConfirmation | null>(null);
  const activeToolCallsRef = useRef<Array<{
    toolName: string;
    toolCallId?: string;
    argsJson: string;
    input?: Record<string, unknown>;
    startedAt: number;
    pausedTotal: number;
    pausedAt?: number;
  }>>([]);
  const [confirmationPosition, setConfirmationPosition] = useState<QueuePosition | null>(null);
  const [pendingContextWindowRequest, setPendingContextWindowRequest] = useState<PendingContextWindowRequest | null>(null);
  const pendingContextWindowRequestRef = useRef<PendingContextWindowRequest | null>(null);
  const [tokenUsage, setTokenUsageState] = useState<TokenUsage>(resumeTokenUsage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  // Mirrors `tokenUsage` synchronously, so a worker launched right after a local
  // request (planning) starts from totals that already include it.
  const tokenUsageRef = useRef<TokenUsage>(tokenUsage);
  const setTokenUsage = useCallback((next: TokenUsage | ((prev: TokenUsage) => TokenUsage)) => {
    tokenUsageRef.current = typeof next === "function" ? next(tokenUsageRef.current) : next;
    setTokenUsageState(tokenUsageRef.current);
  }, []);
  // Read on demand by `/usage` and when saving; changing it needs no re-render.
  const usageAttributionRef = useRef<UsageAttribution | undefined>(restoreUsageAttribution(resumeUsageAttribution, resumeTokenUsage));
  const addUsageAttribution = useCallback((components: UsageComponents) => {
    usageAttributionRef.current = addRequestAttribution(usageAttributionRef.current, components);
  }, []);
  const getUsageAttribution = useCallback(() => usageAttributionRef.current, []);
  const attemptLedgerRef = useRef<AttemptLedger>(new AttemptLedger());
  const workerHandoffRef = useRef<boolean>(Boolean(resumeRuntime));
  const resetAttemptLedger = useCallback((workerOwned = false) => {
    attemptLedgerRef.current = new AttemptLedger();
    workerHandoffRef.current = workerOwned;
  }, []);
  const [loadedPlugins, setLoadedPlugins] = useState<string[]>([]);
  const [pluginFailures, setPluginFailures] = useState<string[]>([]);
  const sessionIdRef = useRef<string | null>(resumeSessionId ?? null);
  const [sessionId, setSessionId] = useState<string | undefined>(resumeSessionId);
  const sessionNameRef = useRef<string | undefined>(resumeSessionName);
  const pendingSessionNameRef = useRef<string | undefined>(resumeSessionId ? undefined : resumeSessionName);
  const [sessionName, setSessionName] = useState<string | undefined>(resumeSessionName);
  const [transcriptRevision, setTranscriptRevision] = useState(0);
  const [mcpServers, setMcpServers] = useState<string[]>([]);
  const [mcpAuthWarning, setMcpAuthWarning] = useState<string | null>(null);
  const [mcpStartupWarnings, setMcpStartupWarnings] = useState<string[]>([]);
  const [mcpPromptCommands, setMcpPromptCommands] = useState<SlashCommand[]>([]);
  const [skillCommands, setSkillCommands] = useState<SlashCommand[]>([]);
  const [agentCommands, setAgentCommands] = useState<SlashCommand[]>([]);
  const [mcpResourceCount, setMcpResourceCount] = useState(0);
  const [mcpPromptCount, setMcpPromptCount] = useState(0);
  const [subagentStates, setSubagentStates] = useState<SubagentProgress[]>([]);
  const [activePlan, setActivePlanState] = useState<Plan | null>(null);
  const setActivePlan = useCallback((plan: Plan | null) => {
    setActivePlanState(plan);
    setMessages((prev) => {
      if (!plan || plan.steps.length === 0) return prev.filter((message) => !message.plan);
      const existing = prev.find((message) => message.plan?.createdAt === plan.createdAt);
      if (existing) {
        return prev.map((message) => message.id === existing.id ? { ...message, plan } : message);
      }
      return [...prev.filter((message) => !message.plan), { id: nextId(), role: "system", content: "", plan }];
    });
  }, []);
  const [flushToolArgUpdates] = useState(() => {
    let dirty = false;
    let unsub: (() => void) | undefined;
    const cancel = () => { unsub?.(); unsub = undefined; dirty = false; };
    const flush = () => {
      cancel();
      const active = activeToolCallsRef.current;
      setToolCalls((prev) => {
        let changed = false;
        const next = prev.map((tc) => {
          const p = tc.toolCallId ? active.find((a) => a.toolCallId === tc.toolCallId) : undefined;
          if (!p || (p.argsJson === (tc.argsJson ?? "") && p.input === tc.input)) return tc;
          changed = true;
          return { ...tc, argsJson: p.argsJson, input: p.input ?? tc.input };
        });
        return changed ? next : prev;
      });
    };
    const queue = () => {
      if (dirty) return;
      dirty = true;
      unsub ??= subscribeToAnimationClock(flush);
    };
    return { queue, cancel, flush };
  });
  useEffect(() => flushToolArgUpdates.cancel, [flushToolArgUpdates]);
  const turnCountRef = useRef(0);
  const sessionTurnCountRef = useRef(0);
  const sessionRunStartedAtRef = useRef(Date.now());
  const baseTokenUsageRef = useRef({
    inputTokens: resumeTokenUsage?.inputTokens ?? 0,
    outputTokens: resumeTokenUsage?.outputTokens ?? 0,
  });
  const sessionEditedFilesRef = useRef(new Set<string>());
  const [planContinueMsg, setPlanContinueMsg] = useState<{ text: string; epoch: number } | null>(null);
  const requestEpochRef = useRef(0);
  const sessionRevisionRef = useRef(0);
  const continuationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interventionPendingRef = useRef(false);
  const invalidateContinuation = useCallback(() => {
    requestEpochRef.current++;
    if (continuationTimerRef.current) clearTimeout(continuationTimerRef.current);
    continuationTimerRef.current = null;
    setPlanContinueMsg(null);
  }, []);
  // Tracks how many times the plan auto-continue has resubmitted the same step
  // without it completing, so a step that can never finish cannot loop forever.
  const planContinueRef = useRef<{ stepId: number; attempts: number }>({ stepId: -1, attempts: 0 });
  // "Always" is a session decision, not a per-turn one; the loop's own
  // permission mode is rebuilt on every turn, so remember it out here.
  // Separate concern from plans — fixes the "always approve" choice not
  // persisting across turns within the same session.
  const sessionPermissionModeRef = useRef<AgavConfig["permissionMode"] | undefined>(
    // Seed the session mode from a resumed session so resuming restores the
    // mode the user was last running under, clamped to the org floor so a saved
    // mode can never loosen a policy tightened since the session was created.
    resumePermissionMode
      ? clampPermissionMode(resumePermissionMode, config.orgPermissionFloor)
      : undefined,
  );
  const localPermissionOverrideRef = useRef(resumePermissionMode !== undefined);
  // Lets callbacks defined before saveNow (e.g. setSessionPermissionMode)
  // persist without a declaration-order dependency on it.
  const saveNowRef = useRef<((extraUsage?: TokenUsage) => void) | null>(null);
  const resetPlanContinue = () => { planContinueRef.current = { stepId: -1, attempts: 0 }; };
  const resumedRef = useRef(false);
  const currentIterationsBudgetRef = useRef<{ remaining: number; total: number } | null>(null);

  const subagentToolRef = useRef<{ cancelSubagent: (id: string) => void } | null>(null);
  const confirmationQueueRef = useRef(new ConfirmationQueue());
  const conversationRef = useRef(new ConversationState(true));
  conversationRef.current.setModel(config.model);
  const previousExecutionRef = useRef<string | undefined>(resumeRuntime?.generation);
  const attachedTranscriptRef = useRef<AttachedTranscriptSnapshot | null>(null);
  const shownFailoverRef = useRef<string | undefined>(undefined);
  const attachment = useSessionAttachment({
    initialId: resumeSessionId, initialRuntime: resumeRuntime,
    onSnapshot: ({ record, transcriptPrefix }) => {
      workerHandoffRef.current = true;
      // Polling observes worker policy, but must not undo a resolved CLI choice
      // or a newer /permission decision for the next turn.
      if (!localPermissionOverrideRef.current) {
        sessionPermissionModeRef.current = clampPermissionMode(record.permissionMode, config.orgPermissionFloor);
      }
      const nextToolCalls = record.toolCalls ?? [];
      setToolCalls(prev => (jsonEqual(prev, nextToolCalls) ? prev : nextToolCalls));
      const nextSubagentStates = record.subagentStates ?? [];
      setSubagentStates(prev => (jsonEqual(prev, nextSubagentStates) ? prev : nextSubagentStates));
      setStreamingText(record.streamingText ?? "");
      setThinkingText(record.thinkingText ?? "");
      currentIterationsBudgetRef.current = record.iterationsBudget ?? null;
      const nextTranscript: AttachedTranscriptSnapshot = {
        generation: record.generation,
        messages: record.messages,
        transcriptHead: record.transcriptHead,
        transcriptTailStart: record.transcriptTailStart,
        transcriptComplete: record.transcriptComplete,
        compacted: record.compacted,
        systemPrompt: record.systemPrompt,
        tools: record.tools,
        stepLimit: record.stepLimit,
      };
      const noticeKey = record.failoverNotice ? `${record.id}:${record.failoverNotice}` : undefined;
      const newNotice = noticeKey !== undefined && shownFailoverRef.current !== noticeKey;
      const transcriptChanged = !sameAttachedTranscript(attachedTranscriptRef.current, nextTranscript);
      if (transcriptChanged) {
        attachedTranscriptRef.current = nextTranscript;
        conversationRef.current.setMessages(record.messages, record.compacted, { ...record, transcriptPrefix });
        const display = messagesToDisplay(record.messages);
        if (record.stepLimit !== undefined) {
          display.push({ id: `step-limit-${record.generation}`, role: "system", content: stepLimitNotice(record.stepLimit) });
        }
        // A transcript replacement must carry the display-only notice with it,
        // whether this poll introduced it or merely repeated the stored snapshot.
        if (record.failoverNotice) {
          display.push({ id: `failover-${record.id}`, role: "system", content: record.failoverNotice });
        }
        setMessages(display);
        if (newNotice) shownFailoverRef.current = noticeKey;
        setTranscriptRevision(revision => revision + 1);
      }
      if (record.tokenUsage) {
        const nextUsage = record.tokenUsage;
        setTokenUsage(prev => (jsonEqual(prev, nextUsage) ? prev : nextUsage));
        usageAttributionRef.current = restoreUsageAttribution(record.usageAttribution, nextUsage);
      }
      if (newNotice && !transcriptChanged) {
        shownFailoverRef.current = noticeKey;
        setMessages(prev => [...prev, { id: `failover-${record.id}`, role: "system", content: record.failoverNotice! }]);
      }
      if (record.error) setError(record.error);
    },
    onError: error => setError(error.message),
  });
  // A worker-owned turn ends when its attachment stops being live with a terminal status
  // (not when the user detaches). Finalize the turn timer as the local paths do, so the
  // turn's duration and outcome (and the attention bell) see it.
  const workerTurnLiveRef = useRef(attachment.live);
  useEffect(() => {
    const wasLive = workerTurnLiveRef.current;
    workerTurnLiveRef.current = attachment.live;
    const status = attachment.snapshot?.record.status;
    if (wasLive && !attachment.live && attachment.attached && status
        && ["completed", "failed", "interrupted", "cancelled"].includes(status) && turnStartTimeRef.current !== null) {
      finalizeTurnTimer(status === "cancelled");
    }
  }, [attachment.live, attachment.attached, attachment.snapshot, finalizeTurnTimer]);
  const attachmentRef = useRef(attachment);
  attachmentRef.current = attachment;
  const getAttemptLedgerReport = useCallback((): AttemptLedgerReport => {
    if (workerHandoffRef.current || attachmentRef.current.live || attachmentRef.current.attached) {
      return { status: "unavailable", reason: "worker_handoff" };
    }
    return {
      status: "available",
      scope: "local_lean_session",
      summary: attemptLedgerRef.current.getSummary(),
    };
  }, []);
  const attachedConfirmationRef = useRef<PendingConfirmation | null>(null);
  if (attachment.approval) {
    if (attachedConfirmationRef.current?.sessionApproval !== attachment.approval) {
      const approval = attachment.approval;
      attachedConfirmationRef.current = { ...approval, sessionApproval: approval,
        resolve: choice => attachment.answer(choice, approval) };
    }
  } else attachedConfirmationRef.current = null;


  /** Entries added with addDisplayMessage, kept across transcript rebuilds for this conversation. */
  const displayOnlyMessagesRef = useRef<DisplayOnlyEntry[]>([]);

  const refreshDisplay = useCallback(() => {
    // Erase the screen through Ink rather than writing RIS ourselves.
    // A hard reset drops the alternate screen buffer, mouse tracking and
    // bracketed paste, and Ink only arms those on mount — so the app fell back
    // to the terminal's native scrollback and lost its own wheel scrolling the
    // first time anything called refreshDisplay().
    resetDisplay();
    setMessages(messagesWithDisplayOnly(conversationRef.current.getMessages(), displayOnlyMessagesRef.current));
    setTranscriptRevision((revision) => revision + 1);
  }, [resetDisplay]);

  // Rehydrate both the LLM conversation and visible transcript when resuming a saved session.
  useEffect(() => {
    if (resumeMessages && !resumedRef.current) {
      resumedRef.current = true;
      conversationRef.current.setMessages(resumeMessages, resumeCompacted, resumeExportContext);
      // Only transcript-facing fields contain attachment tiles. Inspecting all
      // content blocks could reserve an arbitrary `<<... #n>>` sequence found
      // inside attached file content.
      reserveAttachmentIds(resumeMessages.flatMap((message) => [message.displayText, message.sourceText]).filter((text): text is string => typeof text === "string"));
      const displayMsgs = messagesToDisplay(resumeMessages);
      if (displayMsgs.length > 0) {
        setMessages(displayMsgs);
        setError(null);
      }
    }
  }, []);
  const toolRegistryRef = useRef(createToolRegistry(config));
  const registeredMcpToolsRef = useRef(new Set<string>());
  const mcpManagerRef = useRef(new MCPManager());
  const abortRef = useRef<AbortController | null>(null);

  const isPausedRef = useRef(false);
  const pausedDuringResponseRef = useRef(false);
  const pausePromiseRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  const [isGenerationPaused, setIsGenerationPaused] = useState(false);

  const syncToolPause = useCallback(() => {
    const paused = isPausedRef.current || pendingConfirmationRef.current !== null;
    const now = Date.now();
    for (const entry of activeToolCallsRef.current) {
      if (paused) {
        if (entry.pausedAt === undefined) entry.pausedAt = now;
      } else if (entry.pausedAt !== undefined) {
        entry.pausedTotal += now - entry.pausedAt;
        entry.pausedAt = undefined;
      }
    }
  }, []);

  const updatePendingConfirmation = useCallback((next: PendingConfirmation | null) => {
    pendingConfirmationRef.current = next;
    setPendingConfirmation(next);
    syncToolPause();
  }, [syncToolPause]);

  const togglePause = useCallback(() => {
    if (attachmentRef.current.live) return;
    if (isPausedRef.current) {
      isPausedRef.current = false;
      setIsGenerationPaused(false);
      pausePromiseRef.current?.resolve();
      pausePromiseRef.current = null;
      syncToolPause();
    } else {
      isPausedRef.current = true;
      pausedDuringResponseRef.current = true;
      setIsGenerationPaused(true);
      let r!: () => void;
      const p = new Promise<void>((resolve) => { r = resolve; });
      pausePromiseRef.current = { promise: p, resolve: r };
      syncToolPause();
    }
  }, [syncToolPause]);


  const submitPendingRef = useRef(false);
  const configRef = useRef(config);
  configRef.current = config;
  const getOptimizationPolicyRef = useRef(options?.getOptimizationPolicy);
  getOptimizationPolicyRef.current = options?.getOptimizationPolicy;
  const captureOptimizationPolicy = useCallback(() =>
    getOptimizationPolicyRef.current?.() ?? resolveOptimizationPolicy(configRef.current), []);

  // Wire confirmation state to the UI and inject the subagent tool only when a provider exists.
  useEffect(() => {
    confirmationQueueRef.current.bind(updatePendingConfirmation, setConfirmationPosition);

    if (provider) {
      const subagentTool = createSubagentTool({
        provider,
        parentToolRegistry: toolRegistryRef.current,
        getConfig: () => ({
          model: configRef.current.model,
          systemPrompt: configRef.current.systemPrompt ?? "",
          permissionMode: configRef.current.permissionMode,
          effort: configRef.current.effort,
          iterationsBudget: currentIterationsBudgetRef.current ?? { remaining: configRef.current.maxIterations, total: configRef.current.maxIterations },
          orgPermissionFloor: configRef.current.orgPermissionFloor,
          providerIdleTimeout: configRef.current.providerIdleTimeout,
        }),
        getProviderConfig: () => configRef.current,
        confirmationQueue: confirmationQueueRef.current,
        onProgressUpdate: setSubagentStates,
        onSteerApplied: (_id, title, directives) => {
          const count = directives.length;
          setMessages((prev) => [...prev, {
            id: nextId(),
            role: "system",
            content: `Delivered ${count} steer${count === 1 ? "" : "s"} to subagent "${title}".`,
          }]);
        },
        onTokenUsage: (usage) => setTokenUsage((prev) => ({
          inputTokens: prev.inputTokens + usage.inputTokens,
          outputTokens: prev.outputTokens + usage.outputTokens,
          cacheReadTokens: prev.cacheReadTokens + usage.cacheReadTokens,
          cacheWriteTokens: prev.cacheWriteTokens + usage.cacheWriteTokens,
        })),
        getSignal: () => abortRef.current?.signal,
      });
      subagentToolRef.current = subagentTool;
      // Trusted first-party tool occupying the reserved `subagent` name.
      toolRegistryRef.current.registerBuiltin(subagentTool);
    }
  }, [provider]);

  // Re-pulls tools/resources/prompts from the manager and re-syncs the registries.
  const syncMcpState = useCallback(() => {
    const mcpTools = mcpManagerRef.current.getToolDefinitions();
    const names = new Set(mcpTools.map(tool => tool.schema.name));
    for (const name of registeredMcpToolsRef.current) {
      if (!names.has(name)) toolRegistryRef.current.unregister(name);
    }
    registeredMcpToolsRef.current = names;
    for (const tool of mcpTools) {
      toolRegistryRef.current.register(tool);
    }
    toolRegistryRef.current.register(mcpManagerRef.current.getResourceToolDefinition());

    const prompts = mcpManagerRef.current.getAllPrompts();
    setMcpPromptCommands(
      prompts.map((prompt) => createPromptCommand(prompt, mcpManagerRef.current)),
    );
    setMcpResourceCount(mcpManagerRef.current.getAllResources().length);
    setMcpPromptCount(prompts.length);
    setMcpServers(mcpManagerRef.current.getServerNames());
    setMcpAuthWarning(formatMCPAuthenticationWarning(mcpManagerRef.current.getAuthenticationRequired()));
  }, []);

  // Load optional extension points once so plugin and MCP tools become available for later turns.
  useEffect(() => {
    mcpManagerRef.current.setOnChange(syncMcpState);

    (async () => {
      // Restore this session's plan. Resuming a session brings its own plan
      // back; a brand-new session starts on the draft slot, so any plan left
      // there by the previous unsaved session is discarded rather than shown.
      setPlanScope(sessionIdRef.current);
      await ensurePlanFile();
      if (!sessionIdRef.current) {
        await clearPlan();
      } else {
        const existing = await loadPlan();
        if (existing) {
          if (isPlanActive(existing)) {
            setActivePlan(existing);
          } else {
            await clearPlan();
          }
        }
      }
      prunePlans().catch(() => { });

      // Load plugins
      const { tools: pluginTools, failures } = await loadPlugins();
      const loaded: string[] = [];
      const failed = failures.map(({ file, error }) => `${file}: ${error}`);
      for (const tool of pluginTools) {
        if (toolRegistryRef.current.register(tool)) loaded.push(tool.schema.name);
        else failed.push(`${tool.schema.name}: conflicts with a built-in tool`);
      }
      setLoadedPlugins(loaded);
      setPluginFailures(failed);

      // Load skills and register the activate_skill tool
      const skills = await loadSkills();
      if (skills.length > 0 && provider) {
        const skillConfirmCallback = (
          toolName: string,
          toolInput: Record<string, unknown>,
        ): Promise<ConfirmResult> => {
          return confirmationQueueRef.current.enqueue({
            toolName,
            input: toolInput,
          });
        };
        const skillTool = createSkillTool({
          provider,
          parentRegistry: toolRegistryRef.current,
          getConfig: () => ({
            model: configRef.current.model,
            systemPrompt: configRef.current.systemPrompt ?? "",
            permissionMode: configRef.current.permissionMode,
            effort: configRef.current.effort,
            iterationsBudget: currentIterationsBudgetRef.current ?? { remaining: configRef.current.maxIterations, total: configRef.current.maxIterations },
            providerIdleTimeout: configRef.current.providerIdleTimeout,
          }),
          getProviderConfig: () => configRef.current,
          confirmTool: skillConfirmCallback,
          onTokenUsage: (usage) => setTokenUsage((prev) => ({
            inputTokens: prev.inputTokens + usage.inputTokens,
            outputTokens: prev.outputTokens + usage.outputTokens,
            cacheReadTokens: prev.cacheReadTokens + usage.cacheReadTokens,
            cacheWriteTokens: prev.cacheWriteTokens + usage.cacheWriteTokens,
          })),
          onUsageAttribution: addUsageAttribution,
          getSignal: () => abortRef.current?.signal,
          createProgressTracker: (title, task) => makeAgentProgressTracker(
            nextId(), title, task, setSubagentStates,
          ),
        });
        // Trusted first-party tool occupying the reserved `activate_skill` name.
        toolRegistryRef.current.registerBuiltin(skillTool);
      }
      const userSkillCmds = skills
        .filter((s) => s.frontmatter.invocation !== "agav")
        .map((s) => createSkillSlashCommand(s));
      setSkillCommands(userSkillCmds);

      // Load agents — do NOT register as tools yet; registration happens lazily per-turn
      if (provider) {
        await refreshAgentCommands();
      }

      // Start MCP servers
      if (config.mcpServers) {
        await Promise.all(Object.entries(config.mcpServers).map(async ([name, serverConfig]) => {
          // Skip non-server entries: schema metadata keys (description, eg, etc.)
          // and malformed values.
          if (!isMCPServerConfig(serverConfig)) return;
          try {
            await mcpManagerRef.current.startServer(name, serverConfig);
            syncMcpState();
          } catch (err) {
            if (err instanceof MCPAuthenticationRequiredError) return;
            // Same redaction as `/mcp`, so no configured secret reaches the startup notice.
            const warning = `MCP server ${name} failed to start: ${redactMCPConfigSecrets(err instanceof Error ? err.message : String(err), serverConfig)}`;
            setMcpStartupWarnings(previous => previous.includes(warning) ? previous : [...previous, warning]);
          }
        }));
        setMcpAuthWarning(formatMCPAuthenticationWarning(mcpManagerRef.current.getAuthenticationRequired()));
      }
    })();

    return () => {
      mcpManagerRef.current.stopAll();
    };
  }, []);

  /** Abort the active loop and clear any queued confirmations waiting on user input. */
  const cancel = useCallback((stopWorker = true): Promise<void> | void => {
    if (attachmentRef.current.live) {
      const record = attachmentRef.current.target;
      if (!stopWorker || !record) return;
      abortRef.current?.abort();
      const launchingHere = submitPendingRef.current;
      return import("../sessions/client.js").then(async ({ requestSessionCancellation }) => {
        await requestSessionCancellation(record.id, record.generation);
        // If no local launch is in flight and the session is wedged in "starting" without a worker,
        // reconcile it immediately instead of leaving the attached UI stuck forever.
        const current = attachmentRef.current.snapshot?.record;
        if (!launchingHere && current?.id === record.id && current.generation === record.generation &&
            current.status === "starting" && !current.jobId && !current.ownerPid) {
          const [{ SessionRuntimeStore }, { reconcileSession }] = await Promise.all([
            import("../sessions/store.js"),
            import("../sessions/history.js"),
          ]);
          const store = new SessionRuntimeStore();
          const latest = await store.read(record.id);
          if (latest && latest.generation === record.generation) {
            await reconcileSession(store, latest);
          }
        }
      }).catch(error => { setError(error instanceof Error ? error.message : String(error)); });
    }
    mcpManagerRef.current.cancelAuthentication();
    invalidateContinuation();
    abortRef.current?.abort();
    confirmationQueueRef.current.clear();
    // Resolve synchronously: a state updater can run after the metadata fetch
    // finishes and the prompt is queued, leaving the cancelled turn waiting.
    pendingContextWindowRequestRef.current?.resolve(undefined);
    if (pausePromiseRef.current) {
      pausePromiseRef.current.resolve();
      pausePromiseRef.current = null;
    }
    isPausedRef.current = false;
    setIsGenerationPaused(false);
    setRetryStatus(null);
    // The aborted turn may take a while to unwind; its queued reasoning must not show meanwhile.
    setThinkingText("");
    syncToolPause();
  }, [invalidateContinuation, syncToolPause]);

  useEffect(() => () => {
    requestEpochRef.current++;
    if (continuationTimerRef.current) clearTimeout(continuationTimerRef.current);
    abortRef.current?.abort();
    pausePromiseRef.current?.resolve();
    confirmationQueueRef.current.clear();
  }, []);

  const steer = useCallback(async (directive: string, subagentId?: string): Promise<void> => {
    const { live, target } = attachmentRef.current;
    if (live && target) {
      const { id, generation } = target;
      const { requestSessionSteer } = await import("../sessions/client.js");
      await requestSessionSteer(id, generation, directive, subagentId);
    } else if (subagentId !== undefined) {
      queueSubagentSteer(subagentId, directive);
    } else {
      queueSteer(directive);
    }
  }, []);

  /** Cancel a single subagent by its ID while leaving others running. */
  const cancelSubagent = useCallback((id: string) => {
    const target = attachmentRef.current.target;
    if (attachmentRef.current.live && target) {
      void import("../sessions/client.js").then(({ requestSessionSubagentCancellation }) =>
        requestSessionSubagentCancellation(target.id, target.generation, id),
      ).catch(error => setError(error instanceof Error ? error.message : String(error)));
      return;
    }
    subagentToolRef.current?.cancelSubagent(id);
  }, []);

  const addDisplayMessage = useCallback((msg: DisplayMessage) => {
    displayOnlyMessagesRef.current.push({ message: msg, after: conversationRef.current.getMessages() });
    setMessages((prev) => [...prev, msg]);
  }, []);

  /** Reset visible chat state and the underlying conversation history for a fresh session. */
  const clearMessages = useCallback(() => {
    cancel(false);
    activeToolCallsRef.current = [];
    flushToolArgUpdates.cancel();
    attachment.detach();
    attachmentRef.current = { ...attachmentRef.current, attached: false, live: false };
    invalidateContinuation();
    sessionRevisionRef.current++;
    displayOnlyMessagesRef.current = [];
    setMessages([]);
    conversationRef.current = new ConversationState(true);
    conversationRef.current.setModel(configRef.current.model);
    setError(null);
    sessionIdRef.current = null;
    previousExecutionRef.current = undefined;
    setSessionId(undefined);
    pendingSessionNameRef.current = undefined;
    sessionNameRef.current = undefined;
    setSessionName(undefined);
    sessionPermissionModeRef.current = undefined;
    localPermissionOverrideRef.current = false;
    setTokenUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    sessionTurnCountRef.current = 0;
    sessionRunStartedAtRef.current = Date.now();
    baseTokenUsageRef.current = { inputTokens: 0, outputTokens: 0 };
    sessionEditedFilesRef.current.clear();
    usageAttributionRef.current = undefined;
    resetAttemptLedger(false);
    resetPlanContinue();
    // Back to the draft slot, and drop whatever the last unsaved session left
    // there so the new session does not inherit a plan it never made.
    setPlanScope(null);
    setActivePlan(null);
    clearPlan().catch(() => { });
    setTranscriptRevision((revision) => revision + 1);
  }, [cancel]);

  /**
   * Re-read the plan for the current scope into the panel. Slash commands write
   * straight to disk, so without this the panel keeps rendering a plan the user
   * has already cleared or edited.
   */
  const refreshPlan = useCallback(() => {
    loadPlan()
      .then((plan) => setActivePlan(isPlanActive(plan) ? plan : null))
      .catch(() => { });
  }, []);

  /** Resolve the oldest pending tool confirmation with the user's decision. */
  const confirmTool = useCallback((choice: ConfirmResult, expected?: PendingConfirmation): ConfirmResult | undefined => {
    if (attachedConfirmationRef.current) {
      if (expected && expected !== attachedConfirmationRef.current) return;
      attachedConfirmationRef.current.resolve(choice);
      return choice;
    }
    if (expected?.sessionApproval) return;
    // Only the queue's effective generic Always may widen session permission,
    // and never past the org-managed permission floor.
    const resolvedChoice = confirmationQueueRef.current.resolve(choice, expected);
    // A stale answer for a prompt that is no longer displayed changes nothing (not even the turn timer).
    if (expected && resolvedChoice === undefined) return;
    if (resolvedChoice === "always") {
      localPermissionOverrideRef.current = true;
      sessionPermissionModeRef.current = clampPermissionMode(
        "auto-accept",
        configRef.current.orgPermissionFloor,
      );
    }
    // Reset the turn timer so it only counts active agent work, not time
    // spent waiting for the user to approve/deny a tool call.
    updateTurnStart(Date.now());
    return resolvedChoice;
  }, []);

  /**
   * The permission mode actually enforced this session. Mirrors the per-turn
   * loop's own `clampPermissionMode(sessionPermissionModeRef.current ??
   * config.permissionMode, floor)` so UI (e.g. /status) cannot report a mode the
   * loop is not using after an "Always" approval.
   */
  const getEffectivePermissionMode = useCallback(
    () => clampPermissionMode(
      sessionPermissionModeRef.current ?? configRef.current.permissionMode,
      configRef.current.orgPermissionFloor,
    ),
    [],
  );

  /**
   * Explicitly set the permission mode in force for the rest of this session,
   * clamped to the org floor so a user can tighten but never loosen a managed
   * policy. Unlike the "Always" escalation (which only ever widens to
   * auto-accept), this is a deliberate two-way override and is persisted so the
   * mode survives subsequent resumes. Returns the mode actually applied after
   * clamping, so the caller can report the effective result rather than the
   * requested one.
   */
  const setSessionPermissionMode = useCallback(
    (mode: AgavConfig["permissionMode"]): AgavConfig["permissionMode"] => {
      const applied = clampPermissionMode(mode, configRef.current.orgPermissionFloor);
      sessionPermissionModeRef.current = applied;
      localPermissionOverrideRef.current = true;
      // An earlier Always must not keep answering prompts once the mode is tightened.
      if (applied !== "auto-accept") confirmationQueueRef.current.resetAutoAccept();
      // Persist immediately so the updated mode is recorded even if the session
      // ends before the next turn completes.
      saveNowRef.current?.();
      return applied;
    },
    [],
  );

  const requestConfirmation = useCallback(
    (toolName: string, input: Record<string, unknown>, signal?: AbortSignal) => confirmationQueueRef.current.enqueue({ toolName, input }, signal),
    [],
  );

  /**
   * Resolve a pending manual-context-window request. `tokens` is undefined
   * when the user dismissed the prompt without entering a value — the loop
   * falls back to DEFAULT_UNKNOWN_CONTEXT_WINDOW in that case.
   */
  const resolveContextWindowRequest = useCallback((tokens: number | undefined) => {
    pendingContextWindowRequestRef.current?.resolve(tokens);
  }, []);

  /**
   * Shown to runAgentLoop as requestManualContextWindow. Surfaces the modal via
   * state and resolves once the user answers it or dismisses it.
   */
  const requestManualContextWindow = useCallback((model: string, signal?: AbortSignal): Promise<number | undefined> => {
    if (signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const request: PendingContextWindowRequest = {
        model,
        resolve: (tokens) => {
          signal?.removeEventListener("abort", onAbort);
          if (pendingContextWindowRequestRef.current !== request) return;
          pendingContextWindowRequestRef.current = null;
          setPendingContextWindowRequest((current) => current === request ? null : current);
          resolve(tokens);
        },
      };
      const onAbort = () => request.resolve(undefined);
      pendingContextWindowRequestRef.current = request;
      signal?.addEventListener("abort", onAbort, { once: true });
      setPendingContextWindowRequest(request);
    });
  }, []);

  const addTokenUsage = useCallback((usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) => {
    setTokenUsage((prev) => ({
      inputTokens: prev.inputTokens + usage.inputTokens,
      outputTokens: prev.outputTokens + usage.outputTokens,
      cacheReadTokens: prev.cacheReadTokens + usage.cacheReadTokens,
      cacheWriteTokens: prev.cacheWriteTokens + usage.cacheWriteTokens,
    }));
  }, []);

  // Usage added here after a worker finished (`/compact`, skills) must reach its
  // record, or resuming would drop it. Writes numbers only, never this transcript.
  const saveCompletedWorkerUsage = useCallback((extraUsage?: TokenUsage) => {
    const { attached, live, snapshot } = attachmentRef.current;
    const record = snapshot?.record;
    if (!attached || live || !record) return;
    const current = tokenUsageRef.current;
    const tokenUsage = extraUsage ? {
      inputTokens: current.inputTokens + extraUsage.inputTokens,
      outputTokens: current.outputTokens + extraUsage.outputTokens,
      cacheReadTokens: current.cacheReadTokens + extraUsage.cacheReadTokens,
      cacheWriteTokens: current.cacheWriteTokens + extraUsage.cacheWriteTokens,
    } : current;
    const local = { tokenUsage, usageAttribution: usageAttributionRef.current };
    // Unchanged since the worker's final snapshot: nothing to write.
    if (includesRecordedUsage(record, local) && includesRecordedUsage(local, record)) return;
    void import("../config/history.js").then(({ saveSessionUsage }) =>
      saveSessionUsage(record.id, record.generation, tokenUsage, local.usageAttribution),
    ).catch(error => setError(error instanceof Error ? error.message : String(error)));
  }, []);

  const saveNow = useCallback((extraUsage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) => {
    // The worker is the sole transcript writer; a presentation exit must not overwrite it.
    if (attachmentRef.current.attached) {
      const record = attachmentRef.current.snapshot?.record;
      if (record && !attachmentRef.current.live && localPermissionOverrideRef.current) {
        const mode = getEffectivePermissionMode();
        void import("../config/history.js").then(({ saveSessionPermissionMode }) =>
          saveSessionPermissionMode(record.id, record.generation, mode),
        ).catch(error => setError(error instanceof Error ? error.message : String(error)));
      }
      saveCompletedWorkerUsage(extraUsage);
      return;
    }
    setTokenUsage((currentUsage) => {
      const merged = extraUsage
        ? {
          inputTokens: currentUsage.inputTokens + extraUsage.inputTokens,
          outputTokens: currentUsage.outputTokens + extraUsage.outputTokens,
          cacheReadTokens: currentUsage.cacheReadTokens + extraUsage.cacheReadTokens,
          cacheWriteTokens: currentUsage.cacheWriteTokens + extraUsage.cacheWriteTokens,
        }
        : currentUsage;
      saveSession(
        conversationRef.current.getMessages(),
        config.model,
        config.provider,
        sessionIdRef.current ?? undefined,
        merged,
        conversationRef.current.wasCompacted,
        sessionNameRef.current,
        undefined,
        getEffectivePermissionMode(),
        undefined,
        usageAttributionRef.current,
        conversationRef.current.getExportContext(),
      ).then((id) => {
        sessionIdRef.current = id;
        setSessionId(id);
        adoptPlanScope(id);
      }).catch(() => { });
      return merged;
    });
  }, [config.model, config.provider, attachment.attached]);
  saveNowRef.current = saveNow;

  const saveDraft = useCallback(async (draft: string | null) => {
    const id = sessionIdRef.current;
    if (!id) return;
    await saveSessionDraft(id, draft).catch(() => {});
  }, []);

  // A choice made while the worker was live becomes durable only after it
  // releases policy ownership. Persist metadata, never this UI's transcript.
  useEffect(() => {
    const record = attachment.snapshot?.record;
    if (record && !attachment.live && localPermissionOverrideRef.current &&
        record.permissionMode !== getEffectivePermissionMode()) saveNow();
  }, [attachment.snapshot, attachment.live, saveNow, getEffectivePermissionMode]);

  const loadSession = useCallback((session: SessionRecord) => {
    cancel(false);
    activeToolCallsRef.current = [];
    flushToolArgUpdates.cancel();
    attachment.detach();
    attachmentRef.current = { ...attachmentRef.current, attached: false, live: false };
    invalidateContinuation();
    sessionRevisionRef.current++;
    displayOnlyMessagesRef.current = [];
    conversationRef.current = new ConversationState(true);
    conversationRef.current.setModel(configRef.current.model);
    // Attachment records are process-local. Forget the prior session before
    // reserving this transcript's ids, so its persisted tiles cannot resolve
    // to attachments created under the previous session.
    clearAttachmentRegistry();
    reserveAttachmentIds(session.messages.flatMap((message) => [message.displayText, message.sourceText]).filter((text): text is string => typeof text === "string"));
    conversationRef.current.setMessages(session.messages, session.compacted, session);
    sessionIdRef.current = session.id;
    previousExecutionRef.current = session.runtime?.generation;
    setSessionId(session.id);
    pendingSessionNameRef.current = undefined;
    sessionNameRef.current = session.name;
    setSessionName(session.name);
    // Restore the session's saved permission mode (clamped to the current org
    // floor); a session without a stored mode falls back to the config default.
    sessionPermissionModeRef.current = session.permissionMode
      ? clampPermissionMode(session.permissionMode, configRef.current.orgPermissionFloor)
      : undefined;
    setTokenUsage(session.tokenUsage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    sessionTurnCountRef.current = 0;
    sessionRunStartedAtRef.current = Date.now();
    baseTokenUsageRef.current = {
      inputTokens: session.tokenUsage?.inputTokens ?? 0,
      outputTokens: session.tokenUsage?.outputTokens ?? 0,
    };
    sessionEditedFilesRef.current.clear();
    usageAttributionRef.current = restoreUsageAttribution(session.usageAttribution, session.tokenUsage);
    resetAttemptLedger(Boolean(session.runtime));
    setError(null);
    // Show the plan belonging to the session being loaded — not whichever plan
    // happened to be on screen, and without deleting either one.
    resetPlanContinue();
    setActivePlan(null);
    setPlanScope(session.id);
    const epoch = requestEpochRef.current;
    loadPlan()
      .then((plan) => { if (epoch === requestEpochRef.current) setActivePlan(isPlanActive(plan) ? plan : null); })
      .catch(() => { });
    refreshDisplay();
    attachedTranscriptRef.current = null;
    localPermissionOverrideRef.current = session.permissionMode !== undefined;
    if (session.runtime) attachment.attach(session.id, session.runtime.generation);
  }, [refreshDisplay, cancel, attachment.attach]);

  const activateSession = useCallback((id: string, name?: string) => {
    cancel(false);
    activeToolCallsRef.current = [];
    flushToolArgUpdates.cancel();
    attachment.detach();
    attachmentRef.current = { ...attachmentRef.current, attached: false, live: false };
    invalidateContinuation();
    sessionRevisionRef.current++;
    resetAttemptLedger(false);
    sessionIdRef.current = id;
    previousExecutionRef.current = undefined;
    setSessionId(id);
    pendingSessionNameRef.current = undefined;
    sessionNameRef.current = name;
    setSessionName(name);
    setPlanScope(id);
    const epoch = requestEpochRef.current;
    loadPlan()
      .then((plan) => { if (epoch === requestEpochRef.current) setActivePlan(isPlanActive(plan) ? plan : null); })
      .catch(() => { });
  }, [cancel]);

  const renameSession = useCallback((name: string) => {
    const attached = attachmentRef.current;
    const preparingWorker = config.backgroundJobsEnabled === true && submitPendingRef.current;
    if (attached.attached || (preparingWorker && sessionIdRef.current)) {
      const record = attached.attached ? attached.target : { id: sessionIdRef.current! };
      if (!record) {
        setError("Session is still attaching; retry the rename once it is loaded.");
        return;
      }
      pendingSessionNameRef.current = undefined;
      void import("../config/history.js").then(({ renameSession }) =>
        renameSession(record.id, name),
      ).then(() => {
        if (sessionIdRef.current !== record.id) return;
        sessionNameRef.current = name;
        setSessionName(name);
      }).catch(error => setError(error instanceof Error ? error.message : String(error)));
      return;
    }
    sessionNameRef.current = name;
    setSessionName(name);
    // Worker preparation has not published its permanent id yet. Keep the name
    // in memory until onCreated can persist metadata against that id.
    if (preparingWorker) {
      pendingSessionNameRef.current = name;
      return;
    }
    // An idle rename supersedes any name retained after a failed first launch.
    pendingSessionNameRef.current = undefined;
    saveNow();
  }, [saveNow, config.backgroundJobsEnabled]);

  /** Release a finished execution, not the conversation identity. */
  const leaveFinishedAttachment = useCallback(() => {
    if (!attachmentRef.current.attached) return;
    attachment.detach();
    attachmentRef.current = { ...attachmentRef.current, attached: false, live: false };
    previousExecutionRef.current = attachmentRef.current.snapshot?.record.generation ?? previousExecutionRef.current;
  }, [attachment.detach]);

  /** Start a new agent turn, wiring UI events to loop events and persisting results on completion. */
  const submit = useCallback(
    async (input: string, extraBlocks?: ContentBlock[], displayText?: string, followUpMessages?: DisplayMessage[], invocationReason?: InvocationReason, skillInvocation?: { name: string; arguments: string }, isAutoContinuation = false, isIntervention = false): Promise<boolean> => {
      if (attachmentRef.current.live) {
        setError("This session is executing in a background worker. Answer its pending approval or wait for completion.");
        return false;
      }
      leaveFinishedAttachment();
      if (!provider) {
        setError("No LLM provider configured. Check your API key.");
        return false;
      }
      if (submitPendingRef.current || (interventionPendingRef.current && !isIntervention)) return false;

      const trimmed = input.trim();
      if (!trimmed) return false;
      const optimizationPolicy = captureOptimizationPolicy();
      const turnAttemptLedger = optimizationPolicy.mode === "lean" ? attemptLedgerRef.current : undefined;
      if (!isAutoContinuation) invalidateContinuation();
      const requestEpoch = requestEpochRef.current;
      const sessionRevision = sessionRevisionRef.current;
      const abortController = new AbortController();
      abortRef.current = abortController;
      submitPendingRef.current = true;
      setIsLoading(true);

      // Presentation labels (including !commands) do not define prompt lifetime.
      if (!isAutoContinuation || !currentIterationsBudgetRef.current) {
        currentIterationsBudgetRef.current = { remaining: config.maxIterations, total: config.maxIterations };
      }
      const iterationsBudget = currentIterationsBudgetRef.current;

      let expansion;
      try {
        expansion = await expandFileMentions(trimmed, { cwd: process.cwd() });
      } catch (err) {
        if (!abortController.signal.aborted && requestEpoch === requestEpochRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
        abortRef.current = null;
        submitPendingRef.current = false;
        setIsLoading(false);
        return false;
      }
      if (abortController.signal.aborted || requestEpoch !== requestEpochRef.current) {
        abortRef.current = null;
        submitPendingRef.current = false;
        setIsLoading(false);
        return false;
      }

      const turnConversation = conversationRef.current;
      const submittedText = expansion.expanded.trim();
      const submittedBlocks = [...(extraBlocks ?? []), ...expansion.contentBlocks];
      const warningText = expansion.warnings.map((warning) => `⚠ ${warning}`).join("\n");
      const visibleText = [displayText ?? expansion.displayText, warningText].filter(Boolean).join("\n");

      setError(null);

      // Clear plan display when user sends a new message (not auto-continue).
      // If the plan is still active, turn_complete will reload it.
      if (!isAutoContinuation) {
        setActivePlan(null);
        // A real message from the user is fresh input for the current step, so
        // the no-progress budget starts over.
        resetPlanContinue();
      }

      setMessages((prev) => [
        ...prev,
        { id: nextId(), role: "user", content: visibleText, sourceText: trimmed, invocationReason },
        ...(followUpMessages ?? []),
      ]);

      turnConversation.addUserMessage(submittedText, submittedBlocks, visibleText, trimmed, invocationReason, isAutoContinuation);

      setIsLoading(true);
      updateTurnStart(Date.now());
      setLastTurnDurationMs(null);
      setOutputSpeed(null);
      setStreamingText("");
      setThinkingText("");
      activeToolCallsRef.current = [];
      flushToolArgUpdates.cancel();
      setToolCalls([]);
      setRetryStatus(null);

      const confirmToolCallback = (
        toolName: string,
        toolInput: Record<string, unknown>,
        diffPreview?: DiffLine[],
        mcpServerName?: string,
      ): Promise<ConfirmResult> => {
        return confirmationQueueRef.current.enqueue({
          toolName,
          input: toolInput,
          diffLines: diffPreview,
          mcpServerName,
        });
      };

      (async () => {
        let currentText = "";
        let currentThinking = "";
        // Output speed of a single model response: it opens on the first
        // streamed token and closes when that response completes, so tool
        // execution and approval waits never count toward the rate.
        let responseFirstTokenAt: number | null = null;
        let responseOutputTokens = 0;
        const resetSpeedWindow = () => {
          responseFirstTokenAt = null;
          responseOutputTokens = 0;
          pausedDuringResponseRef.current = false;
        };
        resetSpeedWindow();
        // The attempt number of the last provider retry, until a later attempt produces output.
        let lastRetryAttempt = 0;
        const failedAttemptsSuffix = () => lastRetryAttempt > 0 ? ` (failed after ${lastRetryAttempt + 1} attempts)` : "";
        let workerLaunch = false;
        // What this turn did, for the dim summary line shown below the reply
        // when it finishes. Display only: never sent to the model or exported.
        const turnActivity = new TurnActivity();
        const showTurnSummary = (durationMs: number | null, stopped: boolean) => {
          if (durationMs === null || sessionRevision !== sessionRevisionRef.current) return;
          sessionTurnCountRef.current++;
          for (const file of turnActivity.files) {
            sessionEditedFilesRef.current.add(file);
          }
          const summary = formatTurnSummary(turnActivity, durationMs, stopped);
          if (summary) setMessages((prev) => [...prev, { id: nextId(), role: "system", content: summary }]);
        };
        const flushPartialText = (suffix = "") => {
          const partialText = currentText;
          currentText = "";
          currentThinking = "";
          // A partial response has no end to measure to.
          resetSpeedWindow();
          setStreamingText("");
          setThinkingText("");
          activeToolCallsRef.current = [];
          flushToolArgUpdates.cancel();
          setToolCalls([]);
          if (partialText && sessionRevision === sessionRevisionRef.current) {
            setMessages((prev) => [
              ...prev,
              {
                id: nextId(),
                role: "assistant",
                content: partialText + suffix,
              },
            ]);
          }
        };

        try {
          // Split per-turn context by how often it changes. Stable pieces (AGAV.md,
          // memories, skills, MCP resources) stay in the system prompt; volatile
          // pieces (git state, steers, agent catalog) are appended to this turn's
          // user message below. Anything volatile at the front of the request evicts
          // the tool schemas and the whole conversation from the provider's prefix cache.
          const { refreshStableContext, refreshVolatileContext, formatTurnContext } =
            await import("../utils/system-prompt.js");
          const stableSegments: PromptSegment[] = [];
          const [stableCtx, { context: volatileCtx }] = await Promise.all([
            refreshStableContext(mcpManagerRef.current, stableSegments),
            refreshVolatileContext(trimmed),
          ]);
          abortController.signal.throwIfAborted();
          const effectiveSystemPrompt = stableCtx
            ? (config.systemPrompt ?? "") + "\n\n" + stableCtx
            : config.systemPrompt;
          // Where memory, the skill catalog and MCP resources sit in the prompt, so
          // `/usage` never also counts them as the base prompt.
          const systemPromptSegments = stableCtx
            ? offsetPromptSegments(stableSegments, (config.systemPrompt ?? "").length + 2)
            : [];

          const turnContextParts: string[] = [];
          if (volatileCtx) turnContextParts.push(volatileCtx);

          // Register enabled agents as callable tools. Registration is always-on
          // regardless of whether the catalog hint was included in the volatile context.
          if (provider) {
            const { getCachedAgents } = await import("../agents/loader.js");
            const { agentToTool } = await import("../agents/registry-factory.js");
            const agents = getCachedAgents();
            const enabledAgents = agents.filter((a) => a.manifest.enabled !== false);
            for (const agent of enabledAgents) {
              const toolName = `${agent.alias || agent.manifest.name}_agent`;
              if (!toolRegistryRef.current.getSchemas().find((s) => s.name === toolName)) {
                const { makeAgentProgressTracker } = await import("../agent/subagent-progress.js");
                const trackerCache = new Map<string, (event: import("../agent/loop.js").AgentEvent) => void>();
                toolRegistryRef.current.register(agentToTool(agent, {
                  provider,
                  config: configRef.current,
                  getIterationsBudget: () => currentIterationsBudgetRef.current ?? undefined,
                  onProgressUpdate: async (callId, event) => {
                    if (pausePromiseRef.current) await pausePromiseRef.current.promise;
                    if (!trackerCache.has(callId)) {
                      trackerCache.set(callId, makeAgentProgressTracker(
                        callId,
                        agent.alias || agent.manifest.name,
                        agent.manifest.description || agent.manifest.name,
                        setSubagentStates,
                      ));
                    }
                    trackerCache.get(callId)!(event);
                  },
                  confirmTool: confirmToolCallback,
                }));
              }
            }
            // Unregister agent tools that are no longer enabled, using the
            // full set of known agent names to avoid accidentally removing
            // unrelated MCP tools that happen to end with "_agent".
            const allAgentToolNames = new Set(agents.map((a) => `${a.alias || a.manifest.name}_agent`));
            const enabledNames = new Set(enabledAgents.map((a) => `${a.alias || a.manifest.name}_agent`));
            for (const schema of toolRegistryRef.current.getSchemas()) {
              if (allAgentToolNames.has(schema.name) && !enabledNames.has(schema.name)) {
                toolRegistryRef.current.unregister(schema.name);
              }
            }
          }

          // C05: In Lean mode, resolve active plan relevance, explicit opt-outs,
          // and narrow lookup bypasses without changing unset or Beast behavior.
          let existingPlan: Plan | null = null;
          let shouldCreatePlan = false;
          let carriedPlan: Plan | null = null;
          let allowPlanAutoContinue = true;

          if (optimizationPolicy.mode === "lean" && leanFeatureEnabled(optimizationPolicy, "planning") && !skillInvocation) {
            const bypassWithoutLoad =
              !isAutoContinuation &&
              (isExplicitPlanOptOut(trimmed) ||
                shouldBypassPlannerForLookup(trimmed, {
                  optimizationMode: optimizationPolicy.mode,
                  isAutoContinuation,
                }));
            existingPlan = bypassWithoutLoad ? null : await loadPlan();
            abortController.signal.throwIfAborted();
            const leanPlanAction = resolveLeanPlanAction(trimmed, existingPlan, {
              optimizationMode: optimizationPolicy.mode,
              isAutoContinuation,
            });
            shouldCreatePlan = leanPlanAction.kind === "create";
            carriedPlan = leanPlanAction.kind === "reuse" ? leanPlanAction.plan : null;
            allowPlanAutoContinue = leanPlanAction.kind === "reuse";
          } else {
            existingPlan = await loadPlan();
            abortController.signal.throwIfAborted();
            // A plan-worthy prompt at the start of a fresh conversation supersedes
            // whatever plan is on disk; anything else carries the existing one
            // forward. The superseded plan is only deleted once a replacement has
            // actually been saved, so a failed re-plan does not lose it.
            const autoPlan = !skillInvocation && shouldAutoPlan(trimmed);
            const supersedesPlan = autoPlan && turnConversation.length <= 1;
            carriedPlan = !supersedesPlan && isPlanActive(existingPlan) ? existingPlan : null;
            shouldCreatePlan = autoPlan && !carriedPlan;
          }

          if (shouldCreatePlan) {
            setMessages((prev) => [
              ...prev,
              { id: nextId(), role: "system", content: "Creating plan..." },
            ]);

            const planPrompt =
              "You are a planning assistant. Break the user's task into a small number of high-level steps (2-5 steps max). " +
              "Each step should represent a meaningful milestone, not a granular sub-task.\n\n" +
              "Guidelines:\n" +
              "- Prefer fewer, broader steps over many narrow ones.\n" +
              "- If the task is about writing documentation, a plan, or a report — the steps should be about researching and writing, NOT executing or verifying.\n" +
              "- Only include verifyCommand when there is a meaningful, safe command to confirm success (e.g. running tests, checking a file exists). Do NOT include commands that require installing software or running project-specific tooling that may not exist.\n" +
              "- The goal should be a concise one-line summary of what the user asked for.\n\n" +
              "Respond ONLY in this JSON format (no markdown, no explanation):\n" +
              '{"goal":"...","steps":[{"id":1,"title":"...","description":"...","verifyCommand":"..."}]}';

            let planJson = "";
            const planMessages: import("../providers/types.js").Message[] = [{ role: "user", content: [{ type: "text", text: trimmed }] }];
            // The planning instruction is Agav's; the user's request is conversation.
            addUsageAttribution(attributeRequest({ systemPrompt: planPrompt, systemPromptFallback: "other", messages: planMessages }));
            let planProviderName = provider.name;
            let planModel = config.model;
            const startPlanAttempt = (
              phase: AttemptPhase,
              retryNumber?: number,
            ): AttemptHandle | undefined => turnAttemptLedger?.startAttempt({
              phase,
              ...(retryNumber !== undefined ? { originPhase: "planning" as const, retryNumber } : {}),
              provider: planProviderName,
              model: planModel,
              effort: config.effort,
              cachedInputReportedSeparately: provider.reportsCachedInputSeparately?.(planModel) ?? false,
              optimizationMode: optimizationPolicy.mode,
              policyVersion: optimizationPolicy.version,
            });
            let planAttempt: AttemptHandle | undefined;
            let planRetryNumber = 0;
            let planSawError = false;
            try {
              planAttempt = startPlanAttempt("planning");
              for await (const event of provider.stream({
                model: config.model,
                messages: planMessages,
                optimizationPolicy,
                systemPrompt: planPrompt,
                effort: config.effort,
                maxTokens: config.maxTokens,
                signal: abortController.signal,
              })) {
                if (pausePromiseRef.current) await pausePromiseRef.current.promise;
                abortController.signal.throwIfAborted();
                if (event.type === "retry") {
                  planAttempt?.finish("retry");
                  planAttempt = startPlanAttempt("retry", ++planRetryNumber);
                  continue;
                }
                if (event.type === "failover") {
                  planProviderName = event.to.provider;
                  planModel = event.to.model;
                  planAttempt?.finish("retry");
                  planAttempt = startPlanAttempt("retry", ++planRetryNumber);
                  setMessages((prev) => [...prev, {
                    id: nextId(), role: "system", content: event.message,
                  }]);
                  continue;
                }
                if (event.type === "text_delta") planJson += event.text;
                if (event.type === "error") planSawError = true;
                if (event.type === "usage") {
                  planAttempt?.recordUsage(event);
                  setTokenUsage((prev) => ({
                    inputTokens: prev.inputTokens + event.inputTokens,
                    outputTokens: prev.outputTokens + event.outputTokens,
                    cacheReadTokens: prev.cacheReadTokens + (event.cacheReadTokens ?? 0),
                    cacheWriteTokens: prev.cacheWriteTokens + (event.cacheWriteTokens ?? 0),
                  }));
                }
              }
              if (abortController.signal.aborted) {
                planAttempt?.finish("abort");
              } else {
                planAttempt?.finish(planSawError ? "error" : "ok");
              }
            } catch (err) {
              planAttempt?.finish(abortController.signal.aborted ? "abort" : "error");
              throw err;
            } finally {
              if (planAttempt && !planAttempt.isFinished()) {
                planAttempt.finish(abortController.signal.aborted ? "abort" : "error");
              }
            }

            abortController.signal.throwIfAborted();
            try {
              // Extract JSON from response (might be wrapped in markdown)
              const jsonMatch = planJson.match(/\{[\s\S]*\}/);
              if (!jsonMatch) throw new Error("no JSON object in planning response");

              const parsed = JSON.parse(jsonMatch[0]);
              const plan: Plan = {
                goal: parsed.goal ?? trimmed,
                steps: (parsed.steps ?? []).map((s: any, i: number) => ({
                  id: s.id ?? i + 1,
                  title: String(s.title ?? ""),
                  description: String(s.description ?? ""),
                  status: "pending" as const,
                  verifyCommand: s.verifyCommand || undefined,
                })),
                createdAt: new Date().toISOString(),
                currentStep: 0,
              };
              // A stepless plan is indistinguishable from a finished one, so
              // treat it as a failed parse rather than saving it over a good plan.
              if (plan.steps.length === 0) throw new Error("planning response had no steps");

              await savePlan(plan);
              abortController.signal.throwIfAborted();
              resetPlanContinue();
              setActivePlan(plan);
              allowPlanAutoContinue = true;

              setMessages((prev) => [
                ...prev,
                {
                  id: nextId(),
                  role: "system",
                  content: `Plan created: ${plan.goal} (${plan.steps.length} steps)`,
                },
              ]);

              turnContextParts.push(formatPlanForPrompt(plan));
            } catch {
              abortController.signal.throwIfAborted();
              // Nothing was saved, so any superseded plan is still on disk.
              const kept = isPlanActive(existingPlan);
              if (kept) setActivePlan(existingPlan);
              setMessages((prev) => [
                ...prev,
                {
                  id: nextId(),
                  role: "system",
                  content: kept
                    ? "Plan creation failed — keeping the previous plan. Use /plan to view it."
                    : "Plan creation failed — proceeding without a plan.",
                },
              ]);
            }
          } else if (carriedPlan) {
            turnContextParts.push(formatPlanForPrompt(carriedPlan));
          }

          abortController.signal.throwIfAborted();
          // Keep the confirmation queue aware of the org floor so an "Always" is
          // not silently escalated to a blanket auto-accept when the floor still
          // requires confirmation.
          confirmationQueueRef.current.setPermissionFloor(configRef.current.orgPermissionFloor);
          // Attach volatile context to the tail of this turn's user message. It is
          // left frozen in history rather than rewritten on later turns: editing an
          // earlier message would invalidate the very prefix this split protects,
          // so the wrapper tells the model to trust the most recent copy.
          if (turnContextParts.length > 0) {
            turnConversation.appendToLastUserMessage(
              formatTurnContext(turnContextParts.join("\n\n")),
            );
          }

          if (config.backgroundJobsEnabled === true && !skillInvocation) {
            workerLaunch = true;
            try {
              const { startInteractiveSessionWorker } = await import("../sessions/interactive.js");
              const record = await startInteractiveSessionWorker({ ...config, systemPrompt: effectiveSystemPrompt }, turnConversation, {
                id: sessionIdRef.current ?? undefined,
                previousGeneration: previousExecutionRef.current,
                permissionMode: getEffectivePermissionMode(), iterationsBudget, systemPromptSegments, optimizationPolicy,
                // The session's usage so far, including requests made here before launch
                // (planning), as a pair; the worker adds its own requests to it.
                ...(hasRecordedUsage(tokenUsageRef.current) || usageAttributionRef.current
                  ? { tokenUsage: tokenUsageRef.current, usageAttribution: usageAttributionRef.current } : {}),
                signal: abortController.signal,
                onCreated: async created => {
                  abortController.signal.throwIfAborted();
                  if (requestEpoch !== requestEpochRef.current || sessionRevision !== sessionRevisionRef.current) {
                    throw new Error("Session selection changed before worker admission.");
                  }
                  workerHandoffRef.current = true;
                  // The worker selects this scope before its first turn. Move the prepared
                  // draft before admission, not after the launch response returns.
                  adoptPlanScope(created.id);
                  previousExecutionRef.current = created.generation;
                  sessionIdRef.current = created.id;
                  setSessionId(created.id);
                  attachment.attach(created.id, created.generation);
                  attachmentRef.current = { ...attachmentRef.current, attached: true, live: true,
                    target: { id: created.id, generation: created.generation }, snapshot: null };
                  const { renameSession, loadSession } = await import("../config/history.js");
                  // Only replay an explicit rename made before the first permanent id.
                  // When migrating saved history, inherit persisted metadata, not this
                  // client's cached name (another client may have renamed the session).
                  const pendingName = pendingSessionNameRef.current;
                  const name = pendingName ?? (created.name === undefined ? (await loadSession(created.id))?.name : undefined);
                  if (name !== undefined) {
                    await renameSession(created.id, name);
                    if (pendingSessionNameRef.current === pendingName) pendingSessionNameRef.current = undefined;
                  }
                },
              });
              if (abortRef.current !== abortController || requestEpoch !== requestEpochRef.current ||
                  sessionRevision !== sessionRevisionRef.current || abortController.signal.aborted) return;
              workerHandoffRef.current = true;
              sessionIdRef.current = record.id;
              setSessionId(record.id);
              // Also support launch clients that return without an onCreated publication.
              adoptPlanScope(record.id);
              if (attachmentRef.current.target?.id !== record.id || attachmentRef.current.target?.generation !== record.generation) {
                attachment.attach(record.id, record.generation);
              }
            } finally {
              // Even an aborted/stale response must release its local launch latch, but
              // must never release a newer request's controller or loading state.
              if (abortRef.current === abortController) {
                setIsLoading(false);
                submitPendingRef.current = false;
                abortRef.current = null;
              }
            }
            return;
          }

          const loop = runAgentLoop({
            provider,
            optimizationPolicy,
            ...(turnAttemptLedger ? { attemptLedger: turnAttemptLedger } : {}),
            liveToolOutput: true,
            conversation: turnConversation,
            toolRegistry: toolRegistryRef.current,
            model: config.model,
            systemPrompt: effectiveSystemPrompt,
            effort: config.effort,
            maxTokens: config.maxTokens,
            iterationsBudget: iterationsBudget,
            signal: abortController.signal,
            confirmTool: confirmToolCallback,
            permissionMode: clampPermissionMode(
              sessionPermissionModeRef.current ?? config.permissionMode,
              config.orgPermissionFloor,
            ),
            permissionFloor: config.orgPermissionFloor,
            backgroundPermissionMode: config.permissionMode,
            allowedTools: config.allowedTools,
            hooks: config.hooks,
            // Only the main conversation's loop drains mid-turn /steer
            // directives — subagent/skill/agent loops must not consume them.
            drainSteers,
            initialToolCall: skillInvocation ? {
              name: "activate_skill",
              input: { name: skillInvocation.name, arguments: skillInvocation.arguments },
            } : undefined,
            requestManualContextWindow,
            providerIdleTimeout: configRef.current.providerIdleTimeout,
            usageAttribution: { onRequest: addUsageAttribution, systemPromptSegments },
          });

          for await (const event of loop) {
            if (pausePromiseRef.current) await pausePromiseRef.current.promise;
            // Let the loop finish pairing every tool_use with its tool_result
            // before cancellation closes the iterator. Do not display stale results.
            if (abortController.signal.aborted && event.type === "tool_result") continue;
            abortController.signal.throwIfAborted();
            if (requestEpoch !== requestEpochRef.current) throw new Error("Stale request");
            if (lastRetryAttempt > 0 && endsRetry(event)) {
              lastRetryAttempt = 0;
              setRetryStatus(null);
            }
            switch (event.type) {
              case "thinking":
                responseFirstTokenAt ??= Date.now();
                currentThinking += event.text;
                setThinkingText.queue(currentThinking);
                break;

              case "streaming_text":
                responseFirstTokenAt ??= Date.now();
                currentText += event.text;
                setStreamingText.queue(currentText);
                break;

              case "compacted":
                setMessages((prev) => [
                  ...prev,
                  {
                    id: nextId(),
                    role: "system",
                    content: `\x1b[2mAuto-compacted: ${event.droppedCount} messages summarized (${formatKeyStroke("ctrl+o")} to see full summary)\x1b[0m`,
                  },
                ]);
                break;

              case "tool_call_start": {
                responseFirstTokenAt ??= Date.now();
                const startedAt = Date.now();
                const paused = isPausedRef.current || pendingConfirmationRef.current !== null;
                activeToolCallsRef.current.push({
                  toolName: event.toolName,
                  toolCallId: event.toolCallId,
                  argsJson: "",
                  startedAt,
                  pausedTotal: 0,
                  pausedAt: paused ? startedAt : undefined,
                });
                setToolCalls((prev) => [
                  ...prev,
                  {
                    toolName: event.toolName,
                    toolCallId: event.toolCallId,
                    input: {},
                    argsJson: "",
                    status: "running",
                    startedAt,
                  },
                ]);
                break;
              }

              case "tool_call_input_delta": {
                const id = event.toolCallId;
                if (!id) break;
                const call = activeToolCallsRef.current.find((tc) => tc.toolCallId === id);
                if (!call) break;
                call.argsJson += event.argsJson;
                if (endsWithBrace(call.argsJson)) {
                  try {
                    call.input = JSON.parse(call.argsJson) as Record<string, unknown>;
                  } catch { }
                }
                flushToolArgUpdates.queue();
                break;
              }

              case "tool_output":
                setToolCalls((prev) =>
                  prev.map((tc) =>
                    tc.toolCallId === event.toolCallId ? { ...tc, latestOutput: event.output } : tc,
                  ),
                );
                break;

              case "tool_confirmation_request":
                // The loop is paused — it's awaiting confirmToolCallback
                break;

              case "tool_result": {
                if (event.toolName === "update_plan") {
                  loadPlan().then((plan) => {
                    if (plan) setActivePlan(plan);
                  }).catch(() => { });
                }
                const resultToolCallId = event.toolCallId;
                const resultToolName = event.toolName;
                const resultIsError = event.isError;
                const resultOutput = event.output;
                const resultDiffLines = event.diffLines;
                const finishedAt = Date.now();
                const matchIdx = activeToolCallsRef.current.findIndex((tc) =>
                  resultToolCallId ? tc.toolCallId === resultToolCallId : tc.toolName === resultToolName,
                );
                let resolvedInput: Record<string, unknown> | undefined;
                let toolDurationMs: number | undefined;
                if (matchIdx !== -1) {
                  const [timing] = activeToolCallsRef.current.splice(matchIdx, 1);
                  resolvedInput = timing!.input;
                  if (resolvedInput === undefined && timing!.argsJson.trim()) {
                    try { resolvedInput = JSON.parse(timing!.argsJson) as Record<string, unknown>; } catch { }
                  }
                  const activePaused = timing!.pausedAt !== undefined ? finishedAt - timing!.pausedAt : 0;
                  const elapsedMs = Math.max(0, finishedAt - timing!.startedAt - timing!.pausedTotal - activePaused);
                  if (elapsedMs >= ELAPSED_SHOW_AFTER_MS) {
                    toolDurationMs = elapsedMs;
                  }
                }
                turnActivity.recordToolResult(resultToolName, resolvedInput, resultIsError);
                // The transcript shows the finished call from here on (the message added
                // below); keeping its row too would show it twice until the next response ends.
                setToolCalls((prev) => {
                  const index = prev.findIndex((tc) => resultToolCallId
                    ? tc.toolCallId === resultToolCallId
                    : tc.toolName === resultToolName && tc.status === "running");
                  return index === -1 ? prev : [...prev.slice(0, index), ...prev.slice(index + 1)];
                });
                setMessages((prev) => [
                  ...prev,
                  {
                    id: nextId(),
                    role: "tool",
                    content: resultOutput,
                    toolName: resultToolName,
                    toolDisplayName: resultToolName === "subagent" && resolvedInput?.title
                      ? String(resolvedInput.title)
                      : undefined,
                    toolInput: resolvedInput,
                    ...(toolDurationMs !== undefined ? { toolDurationMs } : {}),
                    isError: resultIsError,
                    diffLines: resultDiffLines,
                  },
                ]);
                break;
              }

              case "assistant_message_complete": {
                const completedText = event.text;
                // The response this rate describes has ended. Measuring here,
                // not at turn end, keeps the speed a property of the model.
                if (responseFirstTokenAt !== null && !pausedDuringResponseRef.current) {
                  setOutputSpeed(outputTokensPerSecond(responseOutputTokens, Date.now() - responseFirstTokenAt));
                }
                resetSpeedWindow();
                if (completedText) {
                  setMessages((prev) => [
                    ...prev,
                    {
                      id: nextId(),
                      role: "assistant",
                      content: completedText,
                    },
                  ]);
                }
                currentText = "";
                currentThinking = "";
                setStreamingText("");
                setThinkingText("");
                // Keep running tool calls visible across confirmation and execution;
                // drop only finished calls from earlier rounds (matches sessions/runner).
                setToolCalls((prev) => prev.filter((tc) => tc.status === "running"));
                break;
              }

              case "usage":
                // Only usage reported while a response was streaming belongs to
                // its rate; summarize/compaction usage has no streamed window.
                if (responseFirstTokenAt !== null) responseOutputTokens += event.outputTokens;
                setTokenUsage((prev) => ({
                  inputTokens: prev.inputTokens + event.inputTokens,
                  outputTokens: prev.outputTokens + event.outputTokens,
                  cacheReadTokens: prev.cacheReadTokens + (event.cacheReadTokens ?? 0),
                  cacheWriteTokens: prev.cacheWriteTokens + (event.cacheWriteTokens ?? 0),
                }));
                break;

              case "turn_complete": {
                abortController.signal.throwIfAborted();
                const stepLimit = event.stepLimit;
                if (stepLimit !== undefined) {
                  setMessages((prev) => [
                    ...prev,
                    { id: nextId(), role: "system", content: stepLimitNotice(stepLimit) },
                  ]);
                }
                setIsLoading(false);
                showTurnSummary(finalizeTurnTimer(false), false);
                setSubagentStates([]);
                setToolCalls([]);
                setTokenUsage((currentUsage) => {
                  if (abortController.signal.aborted || requestEpoch !== requestEpochRef.current) return currentUsage;
                  saveSession(
                    turnConversation.getMessages(),
                    config.model,
                    config.provider,
                    sessionIdRef.current ?? undefined,
                    currentUsage,
                    turnConversation.wasCompacted,
                    sessionNameRef.current,
                    undefined,
                    getEffectivePermissionMode(),
                    undefined,
                    usageAttributionRef.current,
                    turnConversation.getExportContext(),
                  ).then((id) => {
                    if (abortController.signal.aborted || requestEpoch !== requestEpochRef.current) return;
                    sessionIdRef.current = id;
                    setSessionId(id);
                    // Re-key the plan the moment this session gets an identity,
                    // so it is still findable after the session ends.
                    adoptPlanScope(id);
                  }).catch(() => { });
                  // An in-process turn (an explicit skill) after a worker finished.
                  saveCompletedWorkerUsage();
                  return currentUsage;
                });
                saveSessionState(false).catch(() => { });
                turnCountRef.current++;
                maybeRunBackgroundImprovement(turnCountRef.current, getCachedSkills(), (msg) => {
                  setMessages((prev) => [...prev, { id: nextId(), role: "system", content: msg }]);
                }).catch(() => { });

                // Auto-continue if the active plan has pending steps
                if (allowPlanAutoContinue) loadPlan().then(async (latestPlan) => {
                  if (abortController.signal.aborted || requestEpoch !== requestEpochRef.current || !latestPlan) return;
                  const pendingSteps = latestPlan.steps.filter((s) => s.status === "pending" || s.status === "in_progress");
                  if (pendingSteps.length === 0) {
                    // Plan is complete — clear display and delete the file
                    resetPlanContinue();
                    setActivePlan(null);
                    await clearPlan().catch(() => { });
                    return;
                  }

                  // The turn stopped at the step limit. A continuation would reuse the spent
                  // budget and fail at once, repeating the notice; replying "continue" starts
                  // a fresh budget instead.
                  if (stepLimit !== undefined) {
                    setActivePlan(latestPlan);
                    return;
                  }

                  const next = pendingSteps[0]!;
                  // A step only leaves the pending list once the model marks it
                  // done or failed. If it never can — the user declined the tool
                  // it needs, say — resubmitting it forever re-asks for the same
                  // confirmation on every turn. Give up after a few tries.
                  const tracker = planContinueRef.current;
                  tracker.attempts = tracker.stepId === next.id ? tracker.attempts + 1 : 1;
                  tracker.stepId = next.id;

                  if (tracker.attempts > MAX_PLAN_STEP_ATTEMPTS) {
                    next.status = "failed";
                    latestPlan.currentStep = latestPlan.steps.findIndex(
                      (s) => s.status === "pending" || s.status === "in_progress",
                    );
                    await savePlan(latestPlan).catch(() => { });
                    if (abortController.signal.aborted || requestEpoch !== requestEpochRef.current) return;
                    resetPlanContinue();
                    setActivePlan(latestPlan);
                    setMessages((prev) => [
                      ...prev,
                      {
                        id: nextId(),
                        role: "system",
                        content: `Plan paused: step ${next.id} ("${next.title}") made no progress after ${MAX_PLAN_STEP_ATTEMPTS} attempts and has been marked failed. Send a message to carry on, or use /plan clear to drop the plan.`,
                      },
                    ]);
                    return;
                  }

                  setActivePlan(latestPlan);
                  setPlanContinueMsg({ text: `Do Step ${next.id} only: ${next.title}. Mark it in_progress, do the work, mark it done, then end your response silently — no commentary about stopping or pausing.`, epoch: requestEpoch });
                }).catch(() => { });
                break;
              }

              case "steer_applied": {
                const count = event.directives.length;
                setMessages((prev) => [
                  ...prev,
                  {
                    id: nextId(),
                    role: "system",
                    content: `\x1b[2mDelivered ${count} steer${count === 1 ? "" : "s"} to the running agent.\x1b[0m`,
                  },
                ]);
                break;
              }

              case "failover": {
                resetSpeedWindow();
                lastRetryAttempt = 0;
                setRetryStatus(null);
                setMessages((prev) => [...prev, {
                  id: nextId(), role: "system", content: event.message,
                }]);
                break;
              }

              case "retry": {
                resetSpeedWindow();
                const { reason, attempt, maxRetries } = event;
                if (reason === undefined || attempt === undefined || maxRetries === undefined) {
                  setMessages((prev) => [...prev, {
                    id: nextId(), role: "system", content: event.message,
                  }]);
                  break;
                }
                lastRetryAttempt = attempt;
                setRetryStatus({ reason, attempt: attempt + 1, maxAttempts: maxRetries + 1, retryAt: Date.now() + (event.delayMs ?? 0) });
                break;
              }

              case "error": {
                // Cancellation (including retry backoff) is not a hard UI error.
                if (abortController.signal.aborted) throw event.error;
                flushPartialText();
                const errorMsg = event.error.message || "Unknown error";
                const authFailure = isAuthFailure(event.error);
                setError(`${errorMsg}${failedAttemptsSuffix()}`, !skillInvocation && !authFailure && event.reason !== "iterations_exhausted");
                setRetryStatus(null);
                // A rejected key: point at the setting to fix, never at the key itself.
                const authHint = authFailure ? `\n${rejectedKeyHint(configRef.current)}` : "";
                setMessages((prev) => [
                  ...prev,
                  {
                    id: nextId(),
                    role: "system",
                    content: `Error: ${errorMsg}${failedAttemptsSuffix()}${authHint}`
                      + (event.reason === "iterations_exhausted" ? `\n${stepLimitNotice(iterationsBudget.total)}` : ""),
                    isError: true,
                  },
                ]);
                setIsLoading(false);
                showTurnSummary(finalizeTurnTimer(false), true);
                break;
              }
            }
          }
          // Tool-only turns (no text response) are normal during plan execution
          // and agentic loops — no safeguard message needed.
        } catch (err) {
          if (workerLaunch && (requestEpoch !== requestEpochRef.current || sessionRevision !== sessionRevisionRef.current)) return;
          const launchError = err as { admission?: string; record?: import("../sessions/store.js").SessionRuntimeRecord };
          if (launchError.admission === "not-admitted" && launchError.record &&
              sessionIdRef.current === launchError.record.id && requestEpoch === requestEpochRef.current &&
              attachmentRef.current.target?.generation === launchError.record.generation) {
            previousExecutionRef.current = launchError.record.generation;
            attachment.detach();
            attachmentRef.current = { ...attachmentRef.current, attached: false, live: false };
          }
          if (abortController.signal.aborted) {
            flushPartialText("\n\n*(cancelled)*");
          } else {
            flushPartialText();
            const errMsg = err instanceof Error ? err.message : String(err);
            setError(`${errMsg || "Unknown error"}${failedAttemptsSuffix()}`, !skillInvocation);
            setMessages((prev) => [
              ...prev,
              {
                id: nextId(),
                role: "system",
                content: `Error: ${errMsg || "Unknown error"}${failedAttemptsSuffix()}`,
                isError: true,
              },
            ]);
          }
          setIsLoading(false);
          showTurnSummary(finalizeTurnTimer(abortController.signal.aborted), true);
        }

        // A cancelled explicit skill still spent tokens and produced a tool result.
        if (skillInvocation && abortController.signal.aborted && sessionRevision === sessionRevisionRef.current) saveNow();
        setStreamingText("");
        setThinkingText("");
        setRetryStatus(null);
        activeToolCallsRef.current = [];
        flushToolArgUpdates.cancel();
        setToolCalls([]);
        updatePendingConfirmation(null);
        abortRef.current = null;
        submitPendingRef.current = false;
        if (pausePromiseRef.current) {
          pausePromiseRef.current.resolve();
          pausePromiseRef.current = null;
        }
        isPausedRef.current = false;
        setIsGenerationPaused(false);
        syncToolPause();
      })();
      return true;
    },
    [provider, config, isLoading, activePlan, saveNow, invalidateContinuation, leaveFinishedAttachment, captureOptimizationPolicy],
  );

  /** Submit a query directly to a named agent, bypassing the main LLM. */
  const submitToAgent = useCallback(
    async (agentName: string, query: string, displayText: string, fullAccess?: boolean): Promise<boolean> => {
      if (attachmentRef.current.live) {
        setError("This session is executing in a background worker. Answer its pending approval or wait for completion.");
        return false;
      }
      leaveFinishedAttachment();
      if (!provider) {
        setError("No LLM provider configured. Check your API key.");
        return false;
      }
      if (submitPendingRef.current || interventionPendingRef.current) return false;
      const optimizationPolicy = captureOptimizationPolicy();
      invalidateContinuation();
      const requestEpoch = requestEpochRef.current;
      const sessionRevision = sessionRevisionRef.current;
      const abortController = new AbortController();
      abortRef.current = abortController;
      submitPendingRef.current = true;
      setIsLoading(true);

      let resolved: Awaited<ReturnType<typeof import("../agents/targeting.js").resolveTargetAgent>>;
      let executeTargetedAgent: typeof import("../agents/targeting.js").executeTargetedAgent;
      try {
        const targeting = await import("../agents/targeting.js");
        executeTargetedAgent = targeting.executeTargetedAgent;
        resolved = await targeting.resolveTargetAgent(agentName);
        abortController.signal.throwIfAborted();
        if (requestEpoch !== requestEpochRef.current) throw new Error("Stale request");
        if ("error" in resolved) throw new Error(resolved.error);
      } catch (err) {
        if (!abortController.signal.aborted && requestEpoch === requestEpochRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
        abortRef.current = null;
        submitPendingRef.current = false;
        setIsLoading(false);
        return false;
      }

      const turnConversation = conversationRef.current;
      setError(null);
      setMessages((prev) => [
        ...prev,
        { id: nextId(), role: "user", content: displayText },
      ]);
      turnConversation.addUserMessage(
        `[Direct query to ${agentName} agent]: ${query}`,
        undefined,
        displayText,
        displayText,
      );

      setIsLoading(true);
      updateTurnStart(Date.now());
      setLastTurnDurationMs(null);
      setStreamingText("");
      setThinkingText("");
      activeToolCallsRef.current = [];
      flushToolArgUpdates.cancel();
      setToolCalls([]);

      const confirmToolCallback = fullAccess
        ? undefined
        : (
          toolName: string,
          toolInput: Record<string, unknown>,
          diffPreview?: DiffLine[],
        ): Promise<ConfirmResult> => {
          return confirmationQueueRef.current.enqueue({
            toolName,
            input: toolInput,
            diffLines: diffPreview,
          });
        };

      (async () => {
        try {
          const { makeAgentProgressTracker } = await import("../agent/subagent-progress.js");
          const trackerCache = new Map<string, (event: import("../agent/loop.js").AgentEvent) => void>();

          const result = await executeTargetedAgent(resolved.agent, query, {
            provider,
            optimizationPolicy,
            config: configRef.current,
            signal: abortController.signal,
            onProgressUpdate: async (callId, event) => {
              if (pausePromiseRef.current) await pausePromiseRef.current.promise;
              if (!trackerCache.has(callId)) {
                trackerCache.set(
                  callId,
                  makeAgentProgressTracker(
                    callId,
                    agentName,
                    resolved.agent.manifest.description || agentName,
                    setSubagentStates,
                  ),
                );
              }
              trackerCache.get(callId)!(event);
            },
            confirmTool: confirmToolCallback,
            permissionMode: fullAccess ? "auto-accept" : undefined,
          });

          abortController.signal.throwIfAborted();
          if (requestEpoch !== requestEpochRef.current) throw new Error("Stale request");
          const responseContent = result.isError
            ? `Error from ${agentName}: ${result.output}`
            : result.output;

          setMessages((prev) => [
            ...prev,
            { id: nextId(), role: "assistant", content: responseContent },
          ]);
          turnConversation.addAssistantMessage([
            { type: "text", text: responseContent },
          ]);

          saveNow();
        } catch (err) {
          if (!abortController.signal.aborted) {
            const errMsg = err instanceof Error ? err.message : String(err);
            setError(errMsg || "Unknown error");
            setMessages((prev) => [
              ...prev,
              {
                id: nextId(),
                role: "system",
                content: `Agent error: ${errMsg}`,
                isError: true,
              },
            ]);
          }
        } finally {
          setIsLoading(false);
          finalizeTurnTimer(abortController.signal.aborted);
          setSubagentStates([]);
          setStreamingText("");
          setThinkingText("");
          activeToolCallsRef.current = [];
          flushToolArgUpdates.cancel();
          setToolCalls([]);
          updatePendingConfirmation(null);
          abortRef.current = null;
          submitPendingRef.current = false;
          if (pausePromiseRef.current) {
            pausePromiseRef.current.resolve();
            pausePromiseRef.current = null;
          }
          isPausedRef.current = false;
          setIsGenerationPaused(false);
          syncToolPause();
        }
      })();

      return true;
    },
    [provider, config, saveNow, invalidateContinuation, leaveFinishedAttachment, captureOptimizationPolicy],
  );

  /** Reload agents from disk and rebuild the targeting slash commands. */
  const refreshAgentCommands = useCallback(async () => {
    const { loadAgents, setCachedAgents } = await import("../agents/loader.js");
    const { createAgentTargetCommand } = await import("../agents/targeting.js");
    const agents = await loadAgents();
    setCachedAgents(agents);
    const agentCmds = agents
      .filter((a) => a.manifest.enabled !== false)
      .map((a) => createAgentTargetCommand(a));
    setAgentCommands(agentCmds);
  }, []);

  useEffect(() => {
    if (!isLoading && planContinueMsg && planContinueMsg.epoch === requestEpochRef.current) {
      const { text: msg, epoch } = planContinueMsg;
      const stepMatch = msg.match(/Step (\d+) only: (.+?)\./);
      const displayText = stepMatch ? `▸ Plan step ${stepMatch[1]}` : "▸ Continuing plan...";
      setPlanContinueMsg(null);
      continuationTimerRef.current = setTimeout(() => {
        continuationTimerRef.current = null;
        if (epoch !== requestEpochRef.current || submitPendingRef.current || interventionPendingRef.current) return;
        void submit(msg, undefined, displayText, undefined, undefined, undefined, true);
      }, 100);
    }
  }, [isLoading, planContinueMsg, submit]);

  const interveneWhilePaused = useCallback(
    async (
      input: string,
      extraBlocks?: ContentBlock[],
      displayText?: string,
      followUpMessages?: DisplayMessage[],
      invocationReason?: InvocationReason,
    ): Promise<boolean> => {
      if (attachmentRef.current.live || !isPausedRef.current || interventionPendingRef.current) return false;
      const trimmed = input.trim();
      if (!trimmed && (!extraBlocks || extraBlocks.length === 0)) return false;
      interventionPendingRef.current = true;
      cancel();
      const epoch = requestEpochRef.current;
      try {
        while (submitPendingRef.current) {
          if (epoch !== requestEpochRef.current) return false;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (epoch !== requestEpochRef.current) return false;
        return await submit(trimmed || "See attached content", extraBlocks, displayText, followUpMessages, invocationReason, undefined, false, true);
      } finally {
        interventionPendingRef.current = false;
      }
    },
    [cancel, submit]
  );

  // Footer context fill: the provider's latest count plus locally estimated
  // growth since that request, else the /context estimate.
  const conversation = conversationRef.current;
  const reportedContextTokens = conversation.getReportedContextTokens();
  const estimateKey = reportedContextTokens === undefined ? conversation.tokenCount : undefined;
  const [estimatedContextTokens, setEstimatedContextTokens] = useState<number>();
  useEffect(() => {
    if (estimateKey === undefined) {
      setEstimatedContextTokens(undefined);
      return;
    }
    let current = true;
    computeContextOccupancy({ conversation, config, toolRegistry: toolRegistryRef.current }).then(
      (occupancy) => { if (current) setEstimatedContextTokens(occupancy.usedTokens); },
      () => { if (current) setEstimatedContextTokens(undefined); },
    );
    return () => { current = false; };
  }, [estimateKey, conversation, config.systemPrompt, mcpServers, loadedPlugins, skillCommands]);

  return {
    messages,
    streamingText,
    thinkingText,
    isLoading: isLoading || attachment.live,
    toolCalls,
    error,
    errorRetryable,
    mcpAuthWarning,
    mcpStartupWarnings,
    pendingConfirmation: attachedConfirmationRef.current ?? pendingConfirmation,
    confirmationPosition: attachedConfirmationRef.current ? null : confirmationPosition,
    pendingContextWindowRequest,
    resolveContextWindowRequest,
    requestConfirmation,
    tokenUsage,
    loadedPlugins,
    pluginFailures,
    mcpServers,
    getMCPAuthenticationRequired: () => mcpManagerRef.current.getAuthenticationRequired(),
    getMCPTools: () => mcpManagerRef.current.getAllTools(),
    getMCPServerStatuses: () => Object.entries(configRef.current.mcpServers ?? {})
      .filter(([, serverConfig]) => isMCPServerConfig(serverConfig))
      .map(([name]) => mcpManagerRef.current.getServerStatus(name)),
    logoutMCPServer: async (name: string) => {
      const server = Object.hasOwn(configRef.current.mcpServers ?? {}, name) ? configRef.current.mcpServers![name] : undefined;
      if (!server || typeof server !== "object" || !server.url) throw new Error(`MCP server "${name}" is not a configured remote server.`);
      try { await mcpManagerRef.current.logoutServer(name, server); }
      finally { syncMcpState(); }
    },
    authenticateMCPServer: async (name: string) => {
      const server = Object.hasOwn(configRef.current.mcpServers ?? {}, name) ? configRef.current.mcpServers![name] : undefined;
      if (!server || typeof server !== "object" || !server.url) throw new Error(`MCP server "${name}" is not a configured remote server.`);
      await mcpManagerRef.current.authenticateServer(name, server);
      syncMcpState();
    },
    reconnectMCPServer: async (name: string) => {
      const servers = configRef.current.mcpServers ?? {};
      const configured = Object.entries(servers)
        .filter(([, value]) => isMCPServerConfig(value))
        .map(([key]) => key);
      const server = servers[name];
      if (!configured.includes(name) || !isMCPServerConfig(server)) {
        throw new Error(`Unknown MCP server "${name}". Configured servers: ${configured.length ? configured.join(", ") : "none"}`);
      }
      try {
        const tools = await mcpManagerRef.current.startServer(name, server);
        const prefix = `MCP server ${name} failed to start: `;
        setMcpStartupWarnings(previous => previous.filter(warning => !warning.startsWith(prefix)));
        return tools.length;
      } catch (error) {
        if (error instanceof MCPAuthenticationRequiredError) throw error;
        throw new Error(describeStartupFailure(error, server));
      } finally {
        syncMcpState();
      }
    },
    mcpPromptCommands,
    skillCommands,
    agentCommands,
    mcpResourceCount,
    mcpPromptCount,
    subagentStates,
    activePlan,
    isGenerationPaused,
    togglePause,
    interveneWhilePaused,
    refreshPlan,
    submit,
    submitToAgent,
    refreshAgentCommands,
    addDisplayMessage,
    cancel,
    isWorkerAttached: attachment.live,
    canDetach: attachment.live && !!attachment.snapshot?.record.jobId,
    detachSession: async () => {
      const current = attachmentRef.current;
      if (!current.live || !current.snapshot?.record.jobId) {
        throw new Error(configRef.current.backgroundJobsEnabled !== true
          ? "Enable backgroundJobsEnabled before starting a task to use /detach."
          : "The current task is not owned by a background worker yet. Wait for preparation to finish.");
      }
      const { readSessionSnapshot } = await import("../sessions/client.js");
      const snapshot = await readSessionSnapshot(current.snapshot.record.id);
      if (attachmentRef.current.snapshot?.record.id !== current.snapshot.record.id ||
          attachmentRef.current.snapshot?.record.generation !== current.snapshot.record.generation) {
        throw new Error("Selected session changed during detach; retry for the current session.");
      }
      if (!["running", "starting", "needs-approval"].includes(snapshot.record.status)) throw new Error("This session is no longer running.");
      // Do not clear attachment before exit: save/cancel must continue treating the worker as owner.
      return snapshot.record.id;
    },
    steer,
    cancelSubagent,
    clearMessages,
    confirmTool,
    getEffectivePermissionMode,
    effectivePermissionMode: getEffectivePermissionMode(),
    setSessionPermissionMode,
    conversation: conversationRef.current,
    toolRegistry: toolRegistryRef.current,
    saveNow,
    saveDraft,
    refreshDisplay,
    addTokenUsage,
    getUsageAttribution,
    addUsageAttribution,
    getAttemptLedgerReport,
    loadSession,
    activateSession,
    renameSession,
    sessionId,
    sessionName,
    getExitSummary: () => ({
      sessionName: sessionNameRef.current,
      durationMs: Date.now() - sessionRunStartedAtRef.current,
      turns: sessionTurnCountRef.current,
      filesEdited: sessionEditedFilesRef.current.size,
      inputTokens: Math.max(0, tokenUsageRef.current.inputTokens - baseTokenUsageRef.current.inputTokens),
      outputTokens: Math.max(0, tokenUsageRef.current.outputTokens - baseTokenUsageRef.current.outputTokens),
    }),
    transcriptRevision,
    turnStartTime,
    lastTurnDurationMs,
    lastTurnOutcome,
    outputTokensPerSecond: outputSpeed,
    retryStatus,
    contextPercent: contextFillPercent(reportedContextTokens ?? estimatedContextTokens, config.model, conversation),
    iterationsBudget: currentIterationsBudgetRef.current ?? undefined,
  };
}
