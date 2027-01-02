import React, { useState, useRef, useCallback, useMemo, useEffect } from "react";
import type { SessionExitSummary } from "./utils/turn-summary.js";
import { Box, Text, ScrollBox, Spinner, useInput, useApp, useStdout, useStdin, measureElement } from "./ink/index.js";
import type { DOMElement, MouseEventData, ScrollBoxControls, WheelEventData } from "./ink/index.js";
import MessageList from "./components/message-list.js";
import type { DisplayMessage, TranscriptHighlight } from "./components/message-list.js";
import StreamingResponse from "./components/streaming-response.js";
import InputPrompt from "./components/input-prompt.js";
import VoiceModelSetup from "./components/voice-model-setup.js";
import VoiceInputPanel from "./components/voice-input.js";
import StatusBar from "./components/status-bar.js";
import SessionNoticeLine, { formatSessionNotice, type SessionNotice } from "./components/session-notice.js";
import RequestQueue from "./components/request-queue.js";
import { renderMarkdown } from "./components/markdown-text.js";
import ToolCallDisplay from "./components/tool-call-display.js";
import ToolConfirm from "./components/tool-confirm.js";
import ConfirmControl, { useConfirmSurface } from "./components/confirm-control.js";
import { pointerSelect, useHover, usePointerMotion } from "./components/hover-text.js";
import WorkflowConsent from "./components/workflow-consent.js";
import ContextWindowPrompt from "./components/context-window-prompt.js";
import { DEFAULT_UNKNOWN_CONTEXT_WINDOW } from "./agent/loop.js";
import { blanketApprovalForbidden } from "./agent/confirmation-queue.js";
import ToolDetailPanel from "./components/tool-detail-panel.js";
import PlanDetailPanel, { PlanSummary } from "./components/plan-detail-panel.js";
import type { Plan } from "./agent/planner.js";
import SubagentDisplay from "./components/subagent-display.js";
import { makeAgentProgressTracker } from "./agent/subagent-progress.js";
import type { SubagentProgress } from "./agent/subagent-types.js";
import type { AgavConfig } from "./config/config.js";
import { saveSessionDraft } from "./config/history.js";
import { resolveResumePermissionMode } from "./config/startup.js";
import { validateModelSelection } from "./commands/model.js";
import type { LLMProvider } from "./providers/types.js";
import { createProvider } from "./providers/registry.js";
import type { ContentBlock, InvocationReason } from "./providers/types.js";
import { cleanVoiceTranscript } from "./utils/voice-transcript.js";
import { advanceVoiceDraft } from "./utils/voice-draft.js";
import { useAgent } from "./hooks/use-agent.js";
import { useVoiceInput } from "./hooks/use-voice-input.js";
import { isInternalUserMessage } from "./agent/internal-prompts.js";
import { CommandRegistry, isCommandAllowedMidTurn, getMidTurnBlockReason } from "./commands/registry.js";
import { AgentsTUI } from "./components/agents-tui.js";
import { SkillsTUI } from "./components/skills-tui.js";
import { JobsTUI } from "./components/jobs-tui.js";
import { PermissionPicker } from "./components/permission-picker.js";
import { optimizationIndicator, resolveOptimizationPolicy, type OptimizationMode, type OptimizationState } from "./agent/optimization.js";
import { EffortPicker } from "./components/effort-picker.js";
import { CustomizeTUI } from "./components/customize-tui.js";
import { LoginTUI } from "./components/login-tui.js";
import { openExternal } from "./utils/open-external.js";
import { formatContextSegment, formatPermissionSegment, type StatusBarSegments } from "./components/status-bar.js";
import { formatOutputSpeed } from "./utils/output-speed.js";

import { normalizeStatusBarLayout, isDefaultStatusBarLayout, type StatusBarLayout } from "./config/status-bar-layout.js";
import { ResourceManager } from "./components/resource-manager.js";
import { createResourceAdapter } from "./resources/adapters.js";
import type { ResourceKind, ResourceAdapter } from "./resources/types.js";
import {
  type Attachment,
  type AttachmentTokenEstimate,
  createTextAttachment,
  createImageAttachmentFromData,
  attachDroppedImages,
  getLargeAttachmentWarning,
} from "./utils/attachments.js";
import { getContextLimits } from "./utils/tokens.js";
import { computeContextOccupancySync, loadFallbackSystemPrompt } from "./commands/context-usage.js";
import { getAttachment, clearAttachmentRegistry, compactImageAttachments, unregisterAttachment, wasEvicted } from "./utils/attachment-registry.js";
import { canRetryLastTurn, formatRetryErrorHint, getRandomHint } from "./utils/hints.js";
import { getClipboardImage, type ClipboardImage } from "./utils/clipboard-image.js";
import { getClipboardText } from "./utils/clipboard-text.js";
import { useClipboardImageDetector } from "./hooks/use-paste-handler.js";
import { formatKeys, joinHints, keyHint, HINT_SEPARATOR } from "./utils/key-labels.js";
import { getTheme } from "./config/theme.js";
import { KeybindingResolver, GLOBAL_ACTIONS, formatKeybinding, formatKeybindings, formatKeyStroke, formatUsableKeybinding, normalizeKeyEvent, type Keybindings } from "./config/keybindings.js";
import { getLoopStatus, stopActiveLoop } from "./commands/loop.js";
import { getWatchStatusLine } from "./commands/watch.js";
import { loadScheduledTasks, cronMatches, markTaskRun } from "./config/scheduler.js";
import { getSharedCoordinator, reconcileWorkflowRunsOnStartup, startScheduleTicker, stopScheduleTicker } from "./background-jobs-integration.js";
import { getSandboxName, isSandboxRequired, runInSandbox } from "./utils/sandbox.js";
import { getCurrentBranchLabel } from "./utils/git.js";
import { resolvedCwd } from "./utils/fs.js";
import { formatWorkspaceSegment } from "./utils/workspace-label.js";
import { formatTerminalTitle, type TerminalBell, type TerminalTitle, type TerminalTitleActivity } from "./utils/terminal-title.js";
import { basename } from "node:path";
import { expandFileMentions, estimateMentionedFilesForWarning } from "./utils/file-mentions.js";
import { terminalRelativePaths } from "./utils/display-path.js";
import { openTarget } from "./utils/open-target.js";
import { subscribeClipboardCopy, writeClipboard, type ClipboardNotice } from "./ink/termio/clipboard.js";
import type { OpenRef } from "./utils/open-ref.js";
import AttachmentPreview, { type PreviewContent } from "./components/attachment-preview.js";
import { readFileContext } from "./utils/file-context.js";
import { spoolImageToTempFile } from "./utils/open-external.js";

import type { Message } from "./providers/types.js";

interface Props {
  config: AgavConfig;
  keybindings: Keybindings;
  resumeMessages?: Message[];
  resumeSessionId?: string;
  resumeTokenUsage?: import("./config/history.js").SessionTokenUsage;
  resumeUsageAttribution?: import("./utils/usage-attribution.js").UsageAttribution;
  resumeCompacted?: boolean;
  resumeExportContext?: import("./agent/conversation.js").SessionExportContext;
  resumeSessionName?: string;
  resumeRuntime?: import("./config/history.js").SessionRecord["runtime"];
  resumePermissionMode?: AgavConfig["permissionMode"];
  resumeDraft?: string;
  repoBranch?: string;
  /** Whether the terminal negotiated an enhanced keyboard protocol (Shift+Enter is legible). */
  enhancedKeyboard?: boolean;
  /** Show the changelog once on the first interactive launch after an update. */
  showChangelogOnLaunch?: boolean;
  startupWarning?: string;
  /** Retained after unmount so the terminal host can await foreground settlement. */
  shutdownRef?: { current: (() => Promise<void>) | null };
  detachedSessionRef?: { current: string | null };
  exitSummaryRef?: { current: (() => SessionExitSummary) | null };
  /** Window/tab title handle; absent when titles are off or stdout is not a terminal. */
  terminalTitle?: TerminalTitle;
  /** Terminal BEL writer; absent when stdout is not a terminal. */
  terminalBell?: TerminalBell;
}

interface QueuedRequest {
  id: number;
  text: string;
  attachments: Attachment[];
  invocationReason?: InvocationReason;
}

let sysMessageId = 0;
/** How long the "Press Ctrl+C again to exit" notice waits for the second press. */
const EXIT_CONFIRM_MS = 3000;
const LONG_TURN_BELL_MS = 30_000;
/** No bell for a confirmation this soon after the user answered one: they're evidently at the terminal. */
const ATTENTION_BELL_QUIET_MS = 10_000;
const AUTO_ACCEPT_NOTICE = "Auto-accept is on for this session. Turn it off with /permission ask.";
/** Start of the warning shown when a /customize layout could not be saved. */
const STATUS_BAR_SAVE_FAILED = "Could not save the status bar layout";

/** Drop earlier status bar save warnings: a later save either fixed the problem or reports it again. */
function withoutStatusBarSaveWarning(notices: SessionNotice[]): SessionNotice[] {
  return notices.filter((notice) => !notice.text.startsWith(STATUS_BAR_SAVE_FAILED));
}

// One ToolConfirm per confirmation request, so no editor or selection state carries over to the next
// prompt. Keyed on the request object: two queued requests can carry the same tool and input.
const confirmationKeys = new WeakMap<object, number>();
let lastConfirmationKey = 0;
function confirmationKey(confirmation: object): number {
  let key = confirmationKeys.get(confirmation);
  if (key === undefined) confirmationKeys.set(confirmation, key = ++lastConfirmationKey);
  return key;
}

/**
 * Status line for tiles that undo/redo put back in the composer after their
 * attachment left the registry. Enter would send only the `<<Pasted #N …>>`
 * label, so the user needs to know the content is gone. Worded like
 * `handleOpenAttachment` so an evicted and a never-registered id read the same
 * wherever they surface.
 */
function unrestoredTileNotice(ids: number[]): string {
  const reasons = ids.map((id) => `Attachment #${id} ${wasEvicted(id) ? "is no longer available" : "could not be found"}.`);
  const tiles = ids.length === 1 ? "Its tile was" : "Their tiles were";
  return `${reasons.join(" ")} ${tiles} restored as text only; paste the content again to attach it.`;
}

/** Render the interactive terminal UI and coordinate command, tool, and subagent views. */
/** Validate a proposed /model selection as one route, including its resolved fallback. */
export function modelSelectionError(config: AgavConfig, change: Partial<Pick<AgavConfig, "model" | "provider">>): string | null {
  return validateModelSelection(config, change);
}

/** Config fields that determine the provider instance built by createProvider(). */
export function providerMemoDependencies(config: AgavConfig): unknown[] {
  return [
    config.provider, config.model, config.anthropicApiKey, config.openaiApiKey,
    config.openaiGatewayAuth, config.openaiApi, config.openaiBaseURL,
    config.openaiChatOutputLimitField, config.openaiHeaders, config.openrouterApiKey,
    config.nvidiaApiKey, config.deepseekApiKey, config.geminiApiKey,
    config.vertexAICredentialsPath, config.vertexAILocation, config.ollamaEndpoint,
    config.ollamaHost, config.ollamaPort, config.ollamaApiKey, config.errorRetries,
    config.fallbackModel, config.fastModel, config.deepModel,
  ];
}

export default function App({ config: initialConfig, keybindings, resumeMessages, resumeSessionId, resumeTokenUsage, resumeUsageAttribution, resumeCompacted, resumeExportContext, resumeSessionName, resumePermissionMode, resumeDraft, resumeRuntime, repoBranch, enhancedKeyboard = false, showChangelogOnLaunch = false, startupWarning, shutdownRef, detachedSessionRef, exitSummaryRef, terminalTitle, terminalBell }: Props) {

  const [input, setInput] = useState("");
  // Hand a restored draft to the composer after mount: a value the prompt did not
  // emit is adopted with the caret at its end.
  useEffect(() => { if (resumeDraft) setInput(resumeDraft); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const inputRef = useRef(input);
  inputRef.current = input;
  const hasSavedDraftRef = useRef(Boolean(resumeDraft?.trim()));
  const readPromptRef = useRef<(() => string) | null>(null);
  const insertLabelRef = useRef<((label: string) => void) | null>(null);

  const [queuedRequests, setQueuedRequests] = useState<QueuedRequest[]>([]);
  const queueRef = useRef<QueuedRequest[]>([]);
  const [queueActive, setQueueActive] = useState(false);
  const requestPendingRef = useRef(false);
  const loopTurnRef = useRef(false);
  const loopSubmitRef = useRef<(text: string, reason?: InvocationReason) => void>(() => {});
  const loadingRef = useRef(false);
  // Updated synchronously at user edit boundaries, including edits before React flushes.
  const composerEditVersionRef = useRef(0);
  const [requestCompletion, setRequestCompletion] = useState(0);
  const requestCompletionRef = useRef(0);
  const [queueBlocked, setQueueBlocked] = useState(false);
  const updateQueue = useCallback((requests: QueuedRequest[]) => {
    queueRef.current = requests;
    setQueuedRequests(requests);
  }, []);
  // Swap a queued prompt with its neighbour. Only the order changes: nothing runs or cancels, and
  // attachments travel with their request object.
  const moveQueuedRequest = useCallback((id: number, delta: -1 | 1) => {
    const queue = queueRef.current;
    const from = queue.findIndex(request => request.id === id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= queue.length) return;
    const next = [...queue];
    [next[from], next[to]] = [next[to]!, next[from]!];
    updateQueue(next);
  }, [updateQueue]);
  const cancelQueuedRequest = useCallback((id: number) => {
    const remaining = queueRef.current.filter(request => request.id !== id);
    updateQueue(remaining);
    if (!remaining.length) setQueueBlocked(false);
  }, [updateQueue]);
  // Session overrides must not become the default for /new or legacy resumes.
  const defaultPermissionMode = useRef(initialConfig.permissionMode).current;
  const [config, setConfig] = useState(() => ({
    ...initialConfig,
    permissionMode: resolveResumePermissionMode(initialConfig, { savedPermissionMode: resumePermissionMode }),
  }));
  // Keep the invocation default separate from the session override. The ref
  // makes a confirmation visible even to a queued submit before React flushes.
  const optimizationDefault = useRef(resolveOptimizationPolicy(initialConfig));
  const [optimization, renderOptimization] = useState<OptimizationState>({ active: optimizationDefault.current });
  const optimizationRef = useRef(optimization);
  const selectOptimization = useCallback((mode?: OptimizationMode | null, busy = false) => {
    const selected = mode ? resolveOptimizationPolicy({}, mode) : mode === null ? resolveOptimizationPolicy({}) : optimizationDefault.current;
    const { active } = optimizationRef.current;
    const changed = active.mode !== selected.mode || active.source !== selected.source;
    optimizationRef.current = busy && changed ? { active, pending: selected } : { active: selected };
    renderOptimization(optimizationRef.current);
    return selected;
  }, []);
  // The banner reflects the launch configuration; later changes show in the footer.
  const [banner] = useState<DisplayMessage>(() => ({
    id: "banner",
    role: "banner",
    content: `${initialConfig.provider}/${initialConfig.model}`,
    projectDir: resolvedCwd(),
  }));
  const modelSelectionVersion = useRef(0);
  const activeProvider = useMemo<LLMProvider | null>(() => {
    try { return createProvider(config); } catch { return null; }
  }, providerMemoDependencies(config));
  const activeSideProvider = useMemo<LLMProvider | null>(() => {
    try { return createProvider(config); } catch { return null; }
  }, providerMemoDependencies(config));
  const [showToolDetail, setShowToolDetail] = useState(false);
  // Set when a transcript tool row is clicked; null means "the most recent results".
  const [focusedToolId, setFocusedToolId] = useState<string | null>(null);
  const [showPlanDetail, setShowPlanDetail] = useState(false);
  const [showThinking, setShowThinking] = useState(initialConfig.showThinking ?? false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachmentsRef = useRef<Attachment[]>([]);
  const [mentionTokenEstimates, setMentionTokenEstimates] = useState<AttachmentTokenEstimate[]>([]);
  const updateAttachments = useCallback((next: Attachment[] | ((prev: Attachment[]) => Attachment[])) => {
    const updated = typeof next === "function" ? next(attachmentsRef.current) : next;
    attachmentsRef.current = updated;
    setAttachments(updated);
  }, []);
  const [preview, setPreview] = useState<PreviewContent | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findMatchCount, setFindMatchCount] = useState(0);
  const findMatchCountRef = useRef(0);
  findMatchCountRef.current = findMatchCount;
  const savedScrollOffsetRef = useRef(0);
  const pendingRestoreOffsetRef = useRef<number | null>(null);
  const activeMatchRowRef = useRef<number | null>(null);
  const [focusedSubagentId, setFocusedSubagentId] = useState<string | null>(null);
  const [selectedSubagentIdx, setSelectedSubagentIdx] = useState(0);
  // Everything above the input prompt is one scrolling document, driven from
  // here by the scroll keybindings and by wheel events that landed on the
  // footer. It stays uncontrolled: holding the offset in React state would mean
  // this component deciding where the end of the content is, which only the
  // box can measure — and would cost a re-render of the whole app per tick.
  const { stdout } = useStdout();
  const docControls = useRef<ScrollBoxControls | null>(null);
  const [termRows, setTermRows] = useState(stdout.rows || 24);
  const [termCols, setTermCols] = useState(stdout.columns || 80);
  useEffect(() => {
    // macOS terminals (Cursor's xterm.js, iTerm2, Terminal.app) fire bursts of
    // resize events — often with identical or no-op dimensions — on focus, wake
    // from idle, Space switches, and display changes. Handling each one triggers
    // a React re-render and a full-screen repaint; a burst saturates the event
    // loop and leaves the UI frozen (see dekit#213, claude-code#25286).
    //
    // Two guards defuse it: drop resizes that don't actually change the reported
    // size, and coalesce any remaining burst into a single trailing update on
    // the next tick so N events cost one render, not N.
    let lastRows = stdout.rows || 24;
    let lastCols = stdout.columns || 80;
    let scheduled: ReturnType<typeof setTimeout> | undefined;

    const apply = () => {
      scheduled = undefined;
      const rows = stdout.rows || 24;
      const cols = stdout.columns || 80;
      if (rows === lastRows && cols === lastCols) return;
      lastRows = rows;
      lastCols = cols;
      setTermRows(rows);
      setTermCols(cols);
    };

    const onResize = () => {
      const rows = stdout.rows || 24;
      const cols = stdout.columns || 80;
      // No-op resize (same dimensions): ignore entirely.
      if (rows === lastRows && cols === lastCols) return;
      // Coalesce a burst: the last event in the tick wins.
      if (scheduled) return;
      scheduled = setTimeout(apply, 16);
    };

    stdout.on("resize", onResize);
    return () => {
      if (scheduled) clearTimeout(scheduled);
      stdout.off("resize", onResize);
    };
  }, [stdout]);
  const [showCompactionSummary, setShowCompactionSummary] = useState(false);
  const [runningShellCommand, setRunningShellCommand] = useState<string | null>(null);
  const workflowAbortRef = useRef<AbortController | null>(null);
  const workflowTaskRef = useRef<Promise<import("./workflows/store.js").WorkflowRun> | null>(null);
  /** Resolver for the displayed background-run consent; called with `false` to deny (Esc, shutdown). */
  const workflowConfirmRef = useRef<((approved: false) => void) | null>(null);
  const [workflowConsent, setWorkflowConsent] = useState<{ request: import("./workflows/consent-prompt.js").ConsentRequest; resolve: (envNames: string[] | undefined) => void } | null>(null);
  /** Aborted once, when shutdown begins: later job consent prompts are denied at once instead of appearing. */
  const workflowShutdownRef = useRef(new AbortController());
  /**
   * Job start/stop consent prompts currently queued or displayed; aborting one withdraws it (denied).
   * `kind` says who owns the prompt, so the global Esc/Ctrl+C handler can tell the active run's own
   * prompts (`run-start`, `run-stop`) from a stop prompt raised by the `/workflows cancel` interception
   * (`cancel-other-stop`; the interception does not know the active run's id, so even a cancel of the
   * active run's own id is treated this way, which errs towards not aborting). `input` is the exact object
   * handed to the confirmation queue, so the displayed prompt is matched to its entry by identity.
   */
  const pendingJobConsentRef = useRef(new Map<AbortController, { kind: "run-start" | "run-stop" | "cancel-other-stop"; input: Record<string, unknown> }>());
  /**
   * The prompt that was displayed when the current key event reached the App handler (cleared by a
   * microtask, i.e. after every listener of that event has run). The App handler may withdraw the displayed
   * prompt, which advances the queue before ToolConfirm's own handler sees the same key; ToolConfirm's
   * answer must still bind to the prompt the user was looking at, not to the one that became active.
   */
  const keyStartConfirmationRef = useRef<typeof pendingConfirmation | undefined>(undefined);
  /** In-flight `/workflows cancel` interceptions (never reject); shutdown awaits them. */
  const pendingWorkflowCancelsRef = useRef(new Set<Promise<void>>());
  const denyJobConsents = useCallback(() => {
    for (const consent of [...pendingJobConsentRef.current.keys()]) consent.abort();
  }, []);
  const settleWorkflow = useCallback(async () => {
    // Order matters: mark shutdown first so a stop prompt raised by the abort below is denied too.
    workflowShutdownRef.current.abort();
    workflowAbortRef.current?.abort();
    workflowConfirmRef.current?.(false);
    denyJobConsents();
    await workflowTaskRef.current?.catch(() => {});
    await Promise.all([...pendingWorkflowCancelsRef.current]);
  }, [denyJobConsents]);
  React.useLayoutEffect(() => {
    if (shutdownRef) shutdownRef.current = settleWorkflow;
    // React cleanup cannot await; the terminal host awaits this same callback.
    return () => { void settleWorkflow(); };
  }, [settleWorkflow, shutdownRef]);
  const shellAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { shellAbortRef.current?.abort(); }, []);
  const [runningSkillName, setRunningSkillName] = useState<string | null>(null);
  const [skillProgress, setSkillProgress] = useState<SubagentProgress[]>([]);
  const [pickerActive, setPickerActive] = useState(false);
  const [agentsTUIActive, setAgentsTUIActive] = useState(false);
  const agentsTUIResolveRef = useRef<(() => void) | null>(null);
  const [skillsTUIActive, setSkillsTUIActive] = useState(false);
  const skillsTUIResolveRef = useRef<(() => void) | null>(null);
  const [skillsMarketplace, setSkillsMarketplace] = useState(true);
  const [jobsTUIActive, setJobsTUIActive] = useState(false);
  const jobsTUIResolveRef = useRef<(() => void) | null>(null);
  // Lazily loaded so workflow modules stay out of startup.
  const [workflowsTUI, setWorkflowsTUI] = useState<typeof import("./components/workflows-tui.js") | null>(null);
  const workflowsTUIResolveRef = useRef<(() => void) | null>(null);
  const [workflowBadge, setWorkflowBadge] = useState<string | undefined>(undefined);
  const [resourceAdapter, setResourceAdapter] = useState<ResourceAdapter | null>(null);
  const resourceTUIResolveRef = useRef<(() => void) | null>(null);
  const [permissionPickerActive, setPermissionPickerActive] = useState(false);
  const permissionPickerResolveRef = useRef<((mode?: AgavConfig["permissionMode"]) => void) | null>(null);
  const [effortPickerActive, setEffortPickerActive] = useState(false);
  const effortPickerResolveRef = useRef<((effort?: AgavConfig["effort"]) => void) | null>(null);
  const [customizeTUIActive, setCustomizeTUIActive] = useState(false);
  const customizeTUIResolveRef = useRef<(() => void) | null>(null);
  const [loginTUIActive, setLoginTUIActive] = useState(false);
  const [loginTUIService, setLoginTUIService] = useState("https://agav.dev");
  const loginTUIResolveRef = useRef<((result: { cancelled: boolean; message?: string }) => void) | null>(null);
  const { exit: exitInk, suspendTerminalSync, resetDisplay } = useApp();
  const commandRegistryRef = useRef(new CommandRegistry());
  const detachResolverRef = useRef(new KeybindingResolver(keybindings, ["detachSession"]));
  const keyResolverRef = useRef(new KeybindingResolver(keybindings, GLOBAL_ACTIONS.filter(action => action !== "detachSession")));
  /** Lets handleSubmit re-sync InputPrompt's caret after rewriting its buffer. */

  const {
    messages,
    streamingText,
    thinkingText,
    isLoading,
    toolCalls,
    error,
    errorRetryable,
    mcpAuthWarning,
    mcpStartupWarnings,
    pendingConfirmation,
    confirmationPosition,
    pendingContextWindowRequest,
    resolveContextWindowRequest,
    requestConfirmation,
    tokenUsage,
    loadedPlugins,
    pluginFailures,
    mcpServers,
    getMCPAuthenticationRequired,
    getMCPServerStatuses,
    getMCPTools,
    authenticateMCPServer,
    logoutMCPServer,
    reconnectMCPServer,
    mcpPromptCommands,
    skillCommands,
    agentCommands,
    mcpResourceCount,
    mcpPromptCount,
    subagentStates,
    activePlan,
    refreshPlan,
    submit,
    submitToAgent,
    refreshAgentCommands,
    addDisplayMessage,
    cancel,
    detachSession,
    canDetach,
    isWorkerAttached,
    steer,
    cancelSubagent,
    clearMessages,
    confirmTool,
    getEffectivePermissionMode,
    effectivePermissionMode,
    setSessionPermissionMode,
    conversation,
    toolRegistry,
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
    getExitSummary,
    turnStartTime,
    lastTurnDurationMs,
    lastTurnOutcome,
    outputTokensPerSecond,
    retryStatus,
    contextPercent,
    isGenerationPaused,
    togglePause,
    interveneWhilePaused,
    iterationsBudget
  } = useAgent(activeProvider, config, resumeMessages, resumeSessionId, resumeTokenUsage, resumeCompacted, resumeSessionName, resumeRuntime, resumePermissionMode, resumeUsageAttribution, resumeExportContext, {
    getOptimizationPolicy: () => optimizationRef.current.pending ?? optimizationRef.current.active,
  });
  useEffect(() => {
    if (!isLoading && optimizationRef.current.pending) {
      optimizationRef.current = { active: optimizationRef.current.pending };
      renderOptimization(optimizationRef.current);
    }
  }, [isLoading, optimization.pending]);

  if (loadingRef.current && !isLoading) loopTurnRef.current = false;
  loadingRef.current = isLoading;

  // Footer workspace segment: refreshed whenever a turn finishes (and once at
  // mount), so a branch switch made during the session shows up.
  const [branchLabel, setBranchLabel] = useState<string | null>(repoBranch && repoBranch !== "HEAD" ? repoBranch : null);
  useEffect(() => {
    if (isLoading) return;
    let cancelled = false;
    void getCurrentBranchLabel().then((label) => { if (!cancelled) setBranchLabel(label); });
    return () => { cancelled = true; };
  }, [isLoading]);
  const workspaceLabel = formatWorkspaceSegment(basename(process.cwd()), branchLabel);

  const titleActivity: TerminalTitleActivity = pendingConfirmation || pendingContextWindowRequest ? "confirm" : isLoading ? "running" : "idle";
  const prevTitleActivityRef = useRef<TerminalTitleActivity>("idle");
  const lastBellTurnOutcomeIdRef = useRef<number | undefined>(lastTurnOutcome?.id);
  const prevIsLoadingRef = useRef<boolean>(isLoading);
  const lastConfirmEndedAtRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    terminalTitle?.set(formatTerminalTitle(sessionName, banner.projectDir ?? resolvedCwd(), titleActivity));
  }, [terminalTitle, sessionName, titleActivity, banner.projectDir]);

  useEffect(() => {
    const prevActivity = prevTitleActivityRef.current;
    prevTitleActivityRef.current = titleActivity;

    const wasLoading = prevIsLoadingRef.current;
    prevIsLoadingRef.current = isLoading;

    const attentionBell = config.attentionBell ?? "off";
    const ring = terminalBell ?? terminalTitle?.bell;

    const enteredConfirm = prevActivity !== "confirm" && titleActivity === "confirm";
    if (prevActivity === "confirm" && titleActivity !== "confirm") lastConfirmEndedAtRef.current = Date.now();
    // A response asks for each of its tool calls in turn, so the next prompt follows the
    // user's answer at once; only ring when they haven't just answered one.
    const justAnswered = lastConfirmEndedAtRef.current !== undefined
      && Date.now() - lastConfirmEndedAtRef.current < ATTENTION_BELL_QUIET_MS;
    let longTurnEnded = false;
    if (lastTurnOutcome && lastTurnOutcome.id !== lastBellTurnOutcomeIdRef.current) {
      lastBellTurnOutcomeIdRef.current = lastTurnOutcome.id;
      longTurnEnded = !lastTurnOutcome.cancelled && lastTurnOutcome.durationMs > LONG_TURN_BELL_MS;
    } else if (lastTurnOutcome === undefined && wasLoading && !isLoading && lastTurnDurationMs !== null && lastTurnDurationMs !== undefined) {
      longTurnEnded = lastTurnDurationMs > LONG_TURN_BELL_MS;
    }

    if (!ring || attentionBell === "off") return;
    if ((enteredConfirm && !justAnswered) || (attentionBell === "always" && longTurnEnded)) {
      ring();
    }
  }, [titleActivity, isLoading, lastTurnOutcome, lastTurnDurationMs, config.attentionBell, terminalBell, terminalTitle]);

  const [systemMessages, setSystemMessages] = useState<DisplayMessage[]>([]);
  const [feedback, setFeedback] = useState<SessionNotice[]>([]);
  const reportNotice = useCallback((text: string, severity: SessionNotice["severity"]) => {
    setFeedback(previous => [{ text, severity }, ...previous.filter(notice =>
      notice.text !== text || notice.severity !== severity)].slice(0, 10));
  }, []);
  const hasLastUserPrompt = useMemo(() => {
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    return Boolean(lastUser?.sourceText ?? lastUser?.content);
  }, [messages]);
  // Reads the same busy refs as the Ctrl+R handler; starting a request, workflow, or shell
  // command also flips React state (isLoading, queue, or composer), keeping this hint in sync.
  const retryActionHint =
    errorRetryable &&
    canRetryLastTurn({
      isLoading,
      hasPendingConfirmation: Boolean(pendingConfirmation),
      hasPendingRequest: requestPendingRef.current,
      hasActiveWorkflow: Boolean(workflowAbortRef.current),
      hasActiveShell: Boolean(shellAbortRef.current),
      queueLength: queuedRequests.length,
      promptLength: (readPromptRef.current?.() ?? input).length,
      hasLastUserPrompt,
    })
      ? formatRetryErrorHint(keybindings)
      : "";
  const notices = useMemo((): SessionNotice[] => [
    ...feedback,
    ...(error ? [{ severity: "error" as const, text: error, ...(retryActionHint ? { actionHint: retryActionHint } : {}) }] : []),
    ...(mcpAuthWarning ? [{ severity: "warning" as const, text: mcpAuthWarning }] : []),
    ...(mcpStartupWarnings ?? []).map(text => ({ severity: "warning" as const, text })),
    ...(pluginFailures?.length
      ? [{ severity: "warning" as const, text: `${pluginFailures.length} plugin${pluginFailures.length === 1 ? "" : "s"} failed to load. Run /debug for details.` }]
      : []),
    // One notice per line: main.tsx newline-terminates each startup warning.
    ...(startupWarning ?? "").split("\n").filter(Boolean).map(text => ({ severity: "warning" as const, text })),
  ], [feedback, error, retryActionHint, mcpAuthWarning, mcpStartupWarnings, pluginFailures, startupWarning]);
  const [copyNotice, setCopyNotice] = useState<ClipboardNotice | null>(null);
  const [queuedCommandNotice, setQueuedCommandNotice] = useState<string | null>(null);
  const [scrolledAway, setScrolledAway] = useState(false);
  const [hasNewOutput, setHasNewOutput] = useState(false);
  const markerPressedRef = useRef(false);
  usePointerMotion(scrolledAway);
  const { hovered: markerHovered, ...markerHoverHandlers } = useHover(scrolledAway);
  const handleNewContentWhileScrolledUp = useCallback(() => setHasNewOutput(true), []);
  const handleScrollStateSync = useCallback((away: boolean) => {
    setScrolledAway(away);
    if (!away) setHasNewOutput(false);
  }, []);
  const handleScrollAwayFromBottom = useCallback(() => setScrolledAway(true), []);
  const handleScrollToBottom = useCallback(() => {
    markerPressedRef.current = false;
    setScrolledAway(false);
    setHasNewOutput(false);
  }, []);
  const queuedCommandNoticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showQueuedCommandNotice = useCallback((text: string) => {
    setQueuedCommandNotice(text);
    if (queuedCommandNoticeTimer.current) clearTimeout(queuedCommandNoticeTimer.current);
    queuedCommandNoticeTimer.current = setTimeout(() => setQueuedCommandNotice(null), 18_000);
  }, []);
  useEffect(() => () => {
    if (queuedCommandNoticeTimer.current) clearTimeout(queuedCommandNoticeTimer.current);
  }, []);
  const { stdin, setMouseMotionTracking } = useStdin();

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeClipboardCopy((notice) => {
      setCopyNotice(notice);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setCopyNotice(null), 2000);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, []);

  const showStatusLine = useCallback((text: string, isError = false) => {
    if (isError) reportNotice(text, "error");
    else setSystemMessages([{ id: `sys-${++sysMessageId}`, role: "system", content: text }]);
  }, [reportNotice]);

  // Move a queued prompt back into the composer. A composer that already holds
  // a draft is never overwritten, and the prompt stays queued.
  const editQueuedRequest = useCallback((id: number) => {
    const request = queueRef.current.find(queued => queued.id === id);
    if (!request) return;
    if (request.invocationReason) {
      showStatusLine("Automated prompts can't be edited. Cancel it instead.");
      return;
    }
    if ((readPromptRef.current?.() ?? inputRef.current).trim() || attachmentsRef.current.length > 0) {
      showStatusLine("The prompt box already has a draft. Send or clear it first, then edit the queued prompt.");
      return;
    }
    cancelQueuedRequest(id);
    composerEditVersionRef.current++;
    updateAttachments(request.attachments);
    lastPasteRef.current = null;
    setInput(request.text);
    replaceVoicePromptRef.current?.(request.text);
    setQueueActive(false);
  }, [cancelQueuedRequest, showStatusLine, updateAttachments]);

  // An idle Ctrl+C over an unsent draft asks for a second press first: drafts are not saved to prompt history.
  const exitConfirmRef = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const clearExitConfirm = useCallback(() => {
    const pending = exitConfirmRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    exitConfirmRef.current = null;
    setSystemMessages((prev) => prev.filter((message) => message.id !== pending.id));
  }, []);
  const armExitConfirm = useCallback(() => {
    const id = `sys-${++sysMessageId}`;
    const timer = setTimeout(clearExitConfirm, EXIT_CONFIRM_MS);
    exitConfirmRef.current = { id, timer };
    setSystemMessages([{ id, role: "system", content: `Press ${formatKeys("ctrl+c")} again to exit` }]);
  }, [clearExitConfirm]);
  useEffect(() => () => {
    if (exitConfirmRef.current) clearTimeout(exitConfirmRef.current.timer);
  }, []);

  const voiceDraftVersion = useRef(0);
  const replaceVoicePromptRef = useRef<((text: string, preserveCursor?: boolean) => void) | null>(null);
  const voiceDraftBase = useRef("");
  const acceptedVoiceText = useRef("");
  const voiceUserEdited = useRef(false);
  const voiceRecordingEnded = useRef(false);
  const stripVoiceArtifacts = () => {
    const live = readPromptRef.current?.() ?? input;
    const cleaned = cleanVoiceTranscript(live);
    if (cleaned !== live.trim()) {
      replaceVoicePromptRef.current?.(cleaned, true);
      setInput(cleaned);
    }
    return cleaned;
  };
  const voicePendingSend = useRef<{ text: string; version: number } | null>(null);
  const updateVoicePrompt = (text: string) => {
    if (composerEditVersionRef.current !== voiceDraftVersion.current) return false;
    replaceVoicePromptRef.current?.(text);
    setInput(text);
    return true;
  };
  const [voiceFeedback, setVoiceFeedback] = useState<"ready" | "cancelled" | "error" | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const reconcileVoiceDraft = (text: string, final = false) => {
    if (voicePendingSend.current) return;
    const speech = cleanVoiceTranscript(text);
    const next = advanceVoiceDraft(acceptedVoiceText.current, speech);
    const live = readPromptRef.current?.() ?? input;
    acceptedVoiceText.current = next.accepted;
    let value = live;
    if (next.suffix) value += (value && !/\s$/.test(value) ? " " : "") + next.suffix;
    if (!final && !voiceRecordingEnded.current) {
      const markers = text.match(/\[[^\]]+\]|\([^)]*\)|<\|[^|]*\|>|[♪♫]+/g) ?? [];
      for (const marker of markers) {
        if (!cleanVoiceTranscript(marker) && !value.includes(marker)) value += (value && !/\s$/.test(value) ? " " : "") + marker;
      }
    } else value = cleanVoiceTranscript(value);
    // Punctuation-only final refinement is safe only on an untouched draft.
    if (final && !voiceUserEdited.current && value.trim().replace(/[.,!?;:]+$/, "") === speech.replace(/[.,!?;:]+$/, "")) value = speech;
    if (final && !voiceUserEdited.current && value && !/\s$/.test(value)) value += " ";
    if (value !== live) {
      replaceVoicePromptRef.current?.(value, true);
      setInput(value);
    }
  };
  const voice = useVoiceInput((text) => {
    reconcileVoiceDraft(text, true);
    if (!voicePendingSend.current) setVoiceFeedback("ready");
  }, error => {
    voicePendingSend.current = null;
    stripVoiceArtifacts();
    setVoiceFeedback("error");
    setVoiceError(error.message);
  }, text => {
    reconcileVoiceDraft(text);
  });
  useEffect(() => {
    if (voice.phase === "transcribing" || voice.phase === "stopping") {
      voiceRecordingEnded.current = true;
      stripVoiceArtifacts();
    }
  }, [voice.phase]);
  const stopVoiceForEditing = () => {
    voiceRecordingEnded.current = true;
    stripVoiceArtifacts();
    voice.stop();
  };
  const cancelVoice = useCallback(() => {
    voicePendingSend.current = null;
    voice.cancel();
    updateVoicePrompt(voiceDraftBase.current);
    stripVoiceArtifacts();
    setVoiceFeedback("cancelled");
  }, [voice.cancel]);
  // A session switch invalidates pending dictation; cleanup also runs on unmount.
  useEffect(() => () => { voicePendingSend.current = null; voice.cancel(); }, [sessionId, voice.cancel]);
  useEffect(() => {
    if (!input.trim() && hasSavedDraftRef.current) {
      hasSavedDraftRef.current = false;
      void saveDraft(null);
    }
  }, [input, saveDraft]);
  /**
   * Exit cleanly. Aborts any in-flight agent turn (streaming/tool call) and
   * stops the repeating prompt loop before tearing down Ink, so `/exit` works
   * mid-turn instead of being ignored until the CLI is idle.
   */
  const exit = useCallback(() => {
    voice.cancel();
    updateQueue([]);
    shellAbortRef.current?.abort();
    const draftToSave = readPromptRef.current?.() ?? inputRef.current;
    if (draftToSave.trim()) hasSavedDraftRef.current = true;
    const draftSave = saveDraft(draftToSave);
    // Explicit detach leaves the worker alone. Ordinary exit/interrupt requests a
    // generation-bound cancellation and waits for its durable publication before exit.
    const cancellation = detachedSessionRef?.current ? undefined : cancel();
    stopActiveLoop();
    void Promise.all([Promise.resolve(cancellation), draftSave]).then(settleWorkflow).then(() => exitInk());
  }, [cancel, exitInk, updateQueue, voice.cancel, settleWorkflow, saveDraft]);

  React.useLayoutEffect(() => {
    if (shutdownRef) shutdownRef.current = async () => {
      const draftToSave = readPromptRef.current?.() ?? inputRef.current;
      if (draftToSave.trim()) hasSavedDraftRef.current = true;
      await saveDraft(draftToSave);
      if (!detachedSessionRef?.current) await cancel();
      await settleWorkflow();
      if (exitSummaryRef) exitSummaryRef.current = getExitSummary;
    };
  }, [shutdownRef, detachedSessionRef, exitSummaryRef, getExitSummary, cancel, settleWorkflow, saveDraft]);

  const detachCurrentSession = useCallback(async () => {
    const id = await detachSession();
    if (detachedSessionRef) detachedSessionRef.current = id;
    const draftToSave = readPromptRef.current?.() ?? inputRef.current;
    if (id) {
      if (draftToSave.trim()) hasSavedDraftRef.current = true;
      await saveSessionDraft(id, draftToSave).catch(() => {});
    }
    return id;
  }, [detachSession, detachedSessionRef]);

  /**
   * Background-job support for workflow `job` nodes and job-aware `/workflows cancel`.
   * Start and stop each go through the exact-spec background prompt (the same `run_background_job`
   * confirmation `/job` uses): never tool consent, never workflow approval, and a generic "Always"
   * is downgraded to a single "yes" by the confirmation queue. A start prompt is withdrawn when the
   * run aborts; a stop prompt deliberately is not linked to the outer run signal (it must stay
   * answerable while the run is aborting). Both are also withdrawn when the signal the authorizer
   * itself is waiting on aborts (the executor's inner cancel for start, the stop deadline for stop).
   * Pending prompts are denied on Esc/Ctrl+C or shutdown; a stop prompt raised after the keypress is
   * answerable (deny it with Esc a second time) so the cancellation is reported incomplete, not hung.
   * Prompts are tagged by owner (`pendingJobConsentRef`): deps created for a run (`runSignal` present)
   * own `run-start`/`run-stop` prompts; deps created by the `/workflows cancel` interception (no
   * `runSignal`) own `cancel-other-stop` prompts. While such a prompt is displayed, Esc/Ctrl+C declines
   * only that prompt and never aborts the active run. Otherwise (the run's own prompts, or any other
   * prompt displayed) Esc/Ctrl+C aborts the run and denies every pending job prompt; shutdown does the same.
   */
  const createWorkflowJobDeps = useCallback((runSignal?: AbortSignal): import("./workflows/job-node.js").JobNodeDeps => {
    const confirmJobConsent: NonNullable<import("./background-jobs/types.js").SessionPolicySnapshot["confirmBackgroundAction"]> = async (action, spec, subject, authorizerSignal) => {
      if (workflowShutdownRef.current.signal.aborted) return false;
      const consent = new AbortController();
      const withdrawOn = [action === "start" ? runSignal : undefined, authorizerSignal].filter((s): s is AbortSignal => s !== undefined);
      const relay = (): void => consent.abort();
      for (const s of withdrawOn) s.addEventListener("abort", relay, { once: true });
      if (withdrawOn.some((s) => s.aborted)) relay();
      const input: Record<string, unknown> = { action, spec, subject };
      pendingJobConsentRef.current.set(consent, { kind: action === "start" ? "run-start" : runSignal ? "run-stop" : "cancel-other-stop", input });
      try {
        const choice = await requestConfirmation("run_background_job", input, consent.signal);
        return choice === "yes" || choice === "always";
      } finally {
        pendingJobConsentRef.current.delete(consent);
        for (const s of withdrawOn) s.removeEventListener("abort", relay);
      }
    };
    return {
      getCoordinator: getSharedCoordinator,
      // Same snapshot shape as /job; the run signal is attached per start by the job-node adapter.
      session: () => ({ permissionMode: config.permissionMode, headlessApprovedActions: [], confirmBackgroundAction: confirmJobConsent }),
      sandboxRequired: isSandboxRequired(),
      headless: false,
    };
  }, [config.permissionMode, requestConfirmation]);


  /** Preview a pasted-text attachment in the document. */
  const previewAttachment = useCallback((attachment: Attachment) => {
    if (attachment.kind === "paste" && attachment.source.type === "text") {
      setPreview({ title: `Pasted #${attachment.id} · ${attachment.summary}`, text: attachment.source.text });
      return;
    }
    if (attachment.kind === "file" && attachment.source.type === "file") {
      readFileContext(attachment.source.absPath)
        .then((result) => {
          if (result.kind !== "text") {
            showStatusLine(`Cannot preview: ${attachment.source.type === "file" ? attachment.source.absPath : ""} is not a text file.`, true);
            return;
          }
          setPreview({ title: `File #${attachment.id} · ${attachment.summary}`, text: result.output });
        })
        .catch((err) => showStatusLine(`Cannot preview: ${err instanceof Error ? err.message : String(err)}`, true));
    }
  }, [showStatusLine]);

  /** Try the OS/editor open ladder for a file; fall back to an in-document preview when neither succeeds. */
  const openFileOrPreview = useCallback((absPath: string, title: string, line?: number, col?: number) => {
    openTarget({ kind: "file", absPath, line, col })
      .then((outcome) => {
        if (outcome.ok) {
          showStatusLine(outcome.message, false);
          return;
        }
        readFileContext(absPath)
          .then((result) => {
            if (result.kind !== "text") {
              showStatusLine(outcome.message, true);
              return;
            }
            setPreview({ title, text: result.output });
          })
          .catch(() => showStatusLine(outcome.message, true));
      })
      .catch((err) => showStatusLine(`Cannot open: ${err instanceof Error ? err.message : String(err)}`, true));
  }, [showStatusLine]);

  /** Open or preview an attachment tile the user clicked, resolved by id from the session registry. */
  const handleOpenAttachment = useCallback((id: number) => {
    const attachment = getAttachment(id);
    if (!attachment) {
      showStatusLine(wasEvicted(id) ? `Attachment #${id} is no longer available.` : `Attachment #${id} could not be found.`, true);
      return;
    }

    if (attachment.kind === "paste") {
      previewAttachment(attachment);
      return;
    }

    if (attachment.kind === "image" && attachment.source.type === "image") {
      const spoolPromise = attachment.source.spoolPath
        ? Promise.resolve(attachment.source.spoolPath)
        : attachment.source.base64
          ? spoolImageToTempFile(attachment.source.base64, attachment.source.mediaType)
          : Promise.reject(new Error("image data is no longer available"));
      spoolPromise
        .then((path) => openTarget({ kind: "file", absPath: path }))
        .then((outcome) => showStatusLine(outcome.message, !outcome.ok))
        .catch((err) => showStatusLine(`Cannot open image: ${err instanceof Error ? err.message : String(err)}`, true));
      return;
    }

    if (attachment.kind === "file" && attachment.source.type === "file") {
      openFileOrPreview(attachment.source.absPath, `File #${id} · ${attachment.summary}`);
    }
  }, [previewAttachment, showStatusLine, openFileOrPreview]);

  /** Open or preview whatever a detected URL/file-path run in the transcript resolved to. */
  const handleOpenRef = useCallback((ref: OpenRef) => {
    if (ref.kind === "attachment") {
      handleOpenAttachment(ref.id);
      return;
    }
    if (ref.kind === "url") {
      openTarget({ kind: "url", url: ref.url })
        .then((outcome) => showStatusLine(outcome.message, !outcome.ok))
        .catch((err) => showStatusLine(`Cannot open: ${err instanceof Error ? err.message : String(err)}`, true));
      return;
    }
    // ref.kind === "path"
    openFileOrPreview(ref.absPath, ref.absPath, ref.line, ref.col);
  }, [handleOpenAttachment, openFileOrPreview]);

  // Register/refresh slash commands discovered from connected MCP servers' prompts.
  useEffect(() => {
    for (const command of mcpPromptCommands) {
      commandRegistryRef.current.register(command);
    }
  }, [mcpPromptCommands]);

  // Register skill slash commands for user-invokable skills.
  useEffect(() => {
    for (const command of skillCommands) {
      commandRegistryRef.current.register(command);
    }
  }, [skillCommands]);

  // Register agent targeting slash commands (/<agent-name>).
  // On refresh, remove stale agent commands before adding current ones.
  useEffect(() => {
    const registry = commandRegistryRef.current;
    const builtInNames = new Set(registry.list().filter(
      (c) => !c.description.startsWith("[agent]"),
    ).map((c) => c.name));
    builtInNames.add("ps");

    // Remove previously registered agent commands that are no longer current
    const currentAgentNames = new Set(agentCommands.map((c) => c.name));
    for (const existing of registry.list()) {
      if (existing.description.startsWith("[agent]") && !currentAgentNames.has(existing.name)) {
        registry.unregister(existing.name);
      }
    }

    // Register current agent commands
    for (const cmd of agentCommands) {
      if (!builtInNames.has(cmd.name)) {
        registry.register(cmd);
      }
    }
  }, [agentCommands]);

  // First interactive launch after an update: show the changelog once. The
  // pending display was already consumed in main.tsx, so this renders it into
  // the transcript where the user can read it and scroll past to continue.
  // Any retrieval failure is swallowed so it can never disrupt startup.
  const changelogShownRef = useRef(false);
  useEffect(() => {
    if (!showChangelogOnLaunch || changelogShownRef.current) return;
    changelogShownRef.current = true;
    let cancelled = false;
    (async () => {
      try {
        const { getChangelogSummary } = await import("./utils/auto-update.js");
        const text = await getChangelogSummary();
        if (cancelled || !text) return;
        // Inline hint (shown in the transcript, not the status bar) telling the
        // user how to turn off this automatic display. It only reaches here when
        // auto-display is enabled, so the hint is always relevant. Reuse the
        // command's shared text so both surfaces read identically.
        const { CHANGELOG_DISABLE_HINT } = await import("./commands/changelog.js");
        addDisplayMessage({ id: `changelog-launch-${++sysMessageId}`, role: "system", content: `${text}\n\n${CHANGELOG_DISABLE_HINT}` });
      } catch {
        // Never surface changelog failures during startup.
      }
    })();
    return () => { cancelled = true; };
  }, [showChangelogOnLaunch, addDisplayMessage]);

  // Track agent session lock for UI display.
  const [agentLockState, setAgentLockState] = useState<{ name: string; full: boolean } | null>(null);

  /** Convert pasted text into an attachment so large snippets do not bloat the visible prompt line. */
  const handlePaste = useCallback((text: string, insertLabel: (label: string) => void) => {
    composerEditVersionRef.current++;
    const attachment = createTextAttachment(text);
    updateAttachments((prev) => [...prev, attachment]);
    insertLabel(attachment.label);
  }, [updateAttachments]);

  const expandTileRef = useRef<((id: number, fullText: string) => boolean) | null>(null);
  // The most recent paste that was compacted into a tile, so an identical
  // paste immediately after it is recognized as "expand this" rather than
  // "attach a second copy of the same thing" — similar to Claude Code's
  // double-paste-to-expand.
  const lastPasteRef = useRef<{ text: string; attachmentId: number } | null>(null);
  const [fallbackSystemPrompt, setFallbackSystemPrompt] = useState("");
  useEffect(() => {
    if (conversation?.getSystemPrompt?.() !== undefined || config.systemPrompt !== undefined) return;
    let cancelled = false;
    void loadFallbackSystemPrompt().then((prompt) => {
      if (!cancelled) setFallbackSystemPrompt(prompt);
    });
    return () => {
      cancelled = true;
    };
  }, [conversation, config.systemPrompt]);

  const remainingContextTokens = useMemo(() => {
    const explicitWindow = conversation?.getContextWindow?.();
    const { maxTokens } = getContextLimits(config.model, explicitWindow);
    const { usedTokens } = computeContextOccupancySync(
      { config, conversation, toolRegistry },
      fallbackSystemPrompt,
    );
    return Math.max(0, maxTokens - usedTokens);
  }, [
    config,
    conversation,
    toolRegistry,
    fallbackSystemPrompt,
    messages.length,
    tokenUsage.inputTokens,
    tokenUsage.outputTokens,
    mcpServers.length,
    skillCommands.length,
  ]);

  useEffect(() => {
    if (!input.includes("@")) {
      setMentionTokenEstimates((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void estimateMentionedFilesForWarning(input, {
        cwd: process.cwd(),
        remainingTokens: remainingContextTokens,
      }).then((estimates) => {
        if (!cancelled) setMentionTokenEstimates(estimates);
      }).catch(() => {
        if (!cancelled) setMentionTokenEstimates([]);
      });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [input, remainingContextTokens]);

  const attachmentWarning = useMemo(() => {
    const candidates: AttachmentTokenEstimate[] = [
      ...attachments.map((a) => ({
        name: a.kind === "paste" ? `Pasted #${a.id}` : a.summary,
        kind: a.kind,
        estimatedTokens: a.estimatedTokens,
      })),
      ...mentionTokenEstimates,
    ];
    return getLargeAttachmentWarning(candidates, remainingContextTokens);
  }, [attachments, mentionTokenEstimates, remainingContextTokens]);
  const [psResponse, setPsResponse] = useState<string | undefined>();
  const [psLoading, setPsLoading] = useState(false);

  /** Auto-detect clipboard images so copied screenshots can be attached without manual file handling. */
  const handleClipboardImage = useCallback((img: ClipboardImage) => {
    // Uses the shared monotonic counter (not `Date.now()`) so this attachment's
    // id can never collide with one created in the same millisecond, and its
    // tile is always resolvable back to a record.
    composerEditVersionRef.current++;
    const attachment = createImageAttachmentFromData(img.base64, img.mediaType, img.width || undefined, img.height || undefined);
    updateAttachments((prev) => [...prev, attachment]);
    insertLabelRef.current?.(attachment.label);
  }, [updateAttachments]);

  const handleLargePaste = useCallback((text: string) => {
    composerEditVersionRef.current++;
    const last = lastPasteRef.current;
    if (last && last.text === text) {
      // Same text pasted again — try to swap the tile it made for its full
      // literal text. `onRegisterExpand`'s function reports back whether the
      // tile was still there to replace; if the user had already edited or
      // removed it, fall through and attach this paste as a fresh tile
      // instead of silently doing nothing.
      const expanded = expandTileRef.current?.(last.attachmentId, text) ?? false;
      if (expanded) {
        updateAttachments((prev) => prev.filter((a) => a.id !== last.attachmentId));
        unregisterAttachment(last.attachmentId);
        lastPasteRef.current = null;
        return;
      }
    }
    const attachment = createTextAttachment(text);
    updateAttachments((prev) => [...prev, attachment]);
    insertLabelRef.current?.(attachment.label);
    lastPasteRef.current = { text, attachmentId: attachment.id };
  }, [updateAttachments]);

  const handleShortPaste = useCallback((text: string) => {
    composerEditVersionRef.current++;
    insertLabelRef.current?.(text);
  }, []);

  /** A paste that is only image file paths (e.g. a dragged-in screenshot) attaches as image tiles. */
  const handleImagePaths = useCallback((paths: string[], rawText: string) => {
    composerEditVersionRef.current++;
    void attachDroppedImages(paths).then((result) => {
      if (result.status === "attached") {
        updateAttachments((prev) => [...prev, ...result.attachments]);
        insertLabelRef.current?.(result.attachments.map((a) => a.label).join(" "));
        return;
      }
      insertLabelRef.current?.(rawText);
      if (result.notice) reportNotice(result.notice, "warning");
    });
  }, [updateAttachments, reportNotice]);

  // Disable paste capture while any picker (wizard, model selector, etc.) is active
  // so paste events don't silently land in the hidden InputPrompt buffer
  useClipboardImageDetector(handleClipboardImage, !voice.phase && !pickerActive && !queueActive && !pendingConfirmation && !pendingContextWindowRequest && !findOpen, handleLargePaste, handleShortPaste, handleImagePaths);

  /** Run a side query independently so it never delays the active agent turn. */
  const runPsQuery = useCallback(async (query: { text: string; blocks: ContentBlock[] }) => {
    if (!activeSideProvider) {
      reportNotice("/ps: No LLM provider configured. Check the API key for this session's provider.", "error");
      return;
    }
    setPsLoading(true);
    setPsResponse(undefined);
    try {
      // Strip any trailing incomplete tool-use turns from the history snapshot.
      // When /ps is issued while the agent is running, the conversation may
      // contain an in-progress assistant message with tool_use blocks whose
      // tool_result blocks have not been added yet. Sending such a sequence to
      // Vertex AI Claude (and the Anthropic API) violates the protocol rule
      // "each tool_use must be immediately followed by a tool_result", causing
      // a 400 error. Walk backwards and drop any trailing assistant message
      // whose tool_use IDs are not answered by the very next user message.
      const rawHistory = conversation.getMessages();
      const answeredToolIds = new Set<string>();
      for (const msg of rawHistory) {
        if (msg.role === "user") {
          for (const block of msg.content) {
            if (block.type === "tool_result" && block.toolCallId) {
              answeredToolIds.add(block.toolCallId);
            }
          }
        }
      }
      // If the last assistant message has unanswered tool_use blocks (in-flight
      // tool calls), drop it and everything after it before sending as context.
      let historyMessages = rawHistory;
      for (let i = rawHistory.length - 1; i >= 0; i--) {
        const msg = rawHistory[i]!;
        if (msg.role === "assistant") {
          const hasUnanswered = msg.content.some(
            (block) => block.type === "tool_use" && block.toolCallId && !answeredToolIds.has(block.toolCallId),
          );
          if (hasUnanswered) historyMessages = rawHistory.slice(0, i);
          break;
        }
      }
      const psQuestion: Message = { role: "user", content: [{ type: "text", text: `[SIDE QUESTION — answer ONLY this, do not continue the main conversation]\n${query.text}` }, ...query.blocks] };
      let response = "";
      for await (const event of activeSideProvider.stream({
        optimizationPolicy: optimizationRef.current.active,
        model: config.model,
        messages: [...historyMessages, psQuestion],
        systemPrompt:
          "The user is asking a side question separate from the main conversation. " +
          "Answer ONLY the side question — do not continue, summarize, or reference the main conversation's last response. " +
          "The conversation history is provided as read-only context you can reference if the question is about it. " +
          "Answer briefly in 1-3 sentences. You have no tool access.",
        effort: config.effort,
        maxTokens: 512,
      })) {
        if (event.type === "failover") reportNotice(event.message, "warning");
        if (event.type === "text_delta") response += event.text;
        if (event.type === "usage") {
          addTokenUsage({
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            cacheReadTokens: event.cacheReadTokens ?? 0,
            cacheWriteTokens: event.cacheWriteTokens ?? 0,
          });
        }
      }
      setPsResponse(response.trim() || "No response.");
    } catch (err) {
      reportNotice(`/ps: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setPsLoading(false);
    }
  }, [activeSideProvider, config.effort, config.model, conversation, addTokenUsage, reportNotice]);

  const resumeUserMessages = useMemo(() => {
    if (!resumeMessages) return undefined;
    const texts: string[] = [];
    for (const msg of resumeMessages) {
      if (msg.role !== "user") continue;
      // Recalling a prompt the agent wrote to itself is never what the arrow
      // key is for. "Do Step " is the plan runner's own continuation.
      if (isInternalUserMessage(msg)) continue;
      if (msg.sourceText) {
        if (!msg.sourceText.startsWith("Do Step ")) texts.push(msg.sourceText);
        continue;
      }
      for (const block of msg.content) {
        if (block.type === "text" && block.text && !block.text.startsWith("Do Step ")) {
          texts.push(block.text);
        }
      }
    }
    return texts;
  }, [resumeMessages]);

  useEffect(() => {
    let lastCheckedMinute = -1;
    const checker = setInterval(async () => {
      const now = new Date();
      const currentMinute = now.getHours() * 60 + now.getMinutes();
      if (currentMinute === lastCheckedMinute) return;
      if (voice.isActive()) return;
      lastCheckedMinute = currentMinute;
      try {
        const tasks = await loadScheduledTasks();
        if (voice.isActive()) { lastCheckedMinute = -1; return; }
        for (const task of tasks) {
          if (!task.enabled) continue;
          if (cronMatches(task.cron, now)) {
            await markTaskRun(task.id);
            if (voice.isActive()) { lastCheckedMinute = -1; return; }
            submit(task.prompt, undefined, undefined, undefined, {
              source: "schedule",
              detail: `${task.name} · cron ${task.cron}`,
            });
          }
        }
      } catch { }
    }, 30_000);
    return () => clearInterval(checker);
  }, [submit, voice.isActive]);

  // Evaluates background process schedules (distinct from the LLM prompt-schedule checker above).
  useEffect(() => {
    if (!config.backgroundJobsEnabled) return;
    startScheduleTicker(() => ({ permissionMode: config.permissionMode, headlessApprovedActions: [] }), undefined, {
      getBackgroundAutomation: () => config.backgroundAutomation,
    });
    return () => stopScheduleTicker();
  }, [config.backgroundJobsEnabled, config.permissionMode, config.backgroundAutomation]);

  // Once per process, next to the job reconcile that getSharedCoordinator schedules: recover workflow runs
  // whose runner died and admit queued ones. Never rejects (errors are logged), so it cannot block startup.
  useEffect(() => {
    if (config.backgroundJobsEnabled !== true || config.workflowsEnabled !== true) return;
    void reconcileWorkflowRunsOnStartup({ maxConcurrentWorkflowRuns: config.maxConcurrentWorkflowRuns });
  }, [config.backgroundJobsEnabled, config.workflowsEnabled, config.maxConcurrentWorkflowRuns]);

  // Create-once seen markers ensure workflow notifications appear in only one session.
  useEffect(() => {
    if (config.backgroundJobsEnabled !== true || config.workflowsEnabled !== true) return;
    const sessionId = `session-${process.pid}-${Date.now()}`;
    let polling = false;
    const poll = async (): Promise<void> => {
      if (polling) return;
      polling = true;
      try {
        const [{ claimUnseenNotifications }, { WorkflowStore }] = await Promise.all([import("./workflows/notify.js"), import("./workflows/store.js")]);
        for (const notification of await claimUnseenNotifications(new WorkflowStore(), sessionId)) showStatusLine(notification.text, notification.kind === "failed" || notification.kind === "timed_out");
      } catch { /* notifications are best effort */ } finally { polling = false; }
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, 5_000);
    return () => clearInterval(timer);
  }, [config.backgroundJobsEnabled, config.workflowsEnabled, showStatusLine]);

  // Status bar badge: "workflows: N running · M need approval", polled cheaply while workflows are enabled.
  useEffect(() => {
    if (config.backgroundJobsEnabled !== true || config.workflowsEnabled !== true) { setWorkflowBadge(undefined); return; }
    let polling = false;
    let active = true;
    const poll = async (): Promise<void> => {
      if (polling) return;
      polling = true;
      try {
        const [{ workflowActivity, workflowBadge: badge }, { WorkflowStore }] = await Promise.all([import("./resources/workflow-adapters.js"), import("./workflows/store.js")]);
        const text = badge(await workflowActivity(new WorkflowStore()));
        if (active) setWorkflowBadge(text);
      } catch { /* the badge is best effort */ } finally { polling = false; }
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, 5_000);
    return () => { active = false; clearInterval(timer); };
  }, [config.backgroundJobsEnabled, config.workflowsEnabled]);

  const hasSubagents = isLoading && subagentStates.length > 0;
  const focusedSubagent = isLoading && focusedSubagentId
    ? subagentStates.find((s) => s.id === focusedSubagentId)
    : undefined;

  const subagentControlsEnabled = hasSubagents && !pendingConfirmation && !pendingContextWindowRequest
    && !workflowConsent && !pickerActive && !queueActive && !workflowsTUI && !voice.phase;
  const subagentSurface = useConfirmSurface(docControls,
    subagentControlsEnabled ? (focusedSubagent ? `detail:${focusedSubagent.id}` : "overview") : "inactive");
  const [subagentHover, setSubagentHover] = useState<{ revision: number; target: string }>();
  useEffect(() => {
    if (!subagentControlsEnabled) return;
    // Opt in only while these controls are available, not for the whole chat.
    setMouseMotionTracking(true);
    return () => setMouseMotionTracking(false);
  }, [subagentControlsEnabled, setMouseMotionTracking]);
  const isSubagentHovered = (target: string) => subagentControlsEnabled
    && subagentHover?.revision === subagentSurface.revision && subagentHover.target === target;
  const subagentHoverHandlers = (target: string) => ({
    onMouseEnter: (event: MouseEventData) => {
      if (subagentControlsEnabled && event.button === 3) setSubagentHover({ revision: subagentSurface.revision, target });
    },
    onMouseLeave: () => setSubagentHover(current => current?.target === target ? undefined : current),
  });
  const canClickSubagent = () => subagentControlsEnabled && !voice.isActive();
  const onSubagentClick = (action: () => void) => (event: MouseEventData) => {
    if (event.button !== 0 || event.ctrl || event.alt || event.shift || !canClickSubagent()) return;
    event.stopPropagation?.();
    action();
  };
  const inspectSubagent = (index: number) => {
    const target = subagentStates[index];
    if (!target) return;
    setSelectedSubagentIdx(index);
    setFocusedSubagentId(target.id);
  };
  const backToSubagentOverview = () => setFocusedSubagentId(null);
  const cancelTurnOrSubagent = (id: string | null) => {
    if (!id) { cancel(); return; }
    cancelSubagent(id);
    backToSubagentOverview();
  };
  const clickSubagentCancel = (id: string | null) => {
    if (canClickSubagent() && !workflowAbortRef.current && !shellAbortRef.current) cancelTurnOrSubagent(id);
  };
  const subagentCancelKey = formatKeybinding(keybindings, "cancel");

  // Drop the detail view when the plan it was showing is cleared or finished,
  // so a later plan does not reopen it without being asked.
  useEffect(() => {
    if (!activePlan) setShowPlanDetail(false);
  }, [activePlan]);

  useEffect(() => {
    if (focusedSubagentId && !focusedSubagent) setFocusedSubagentId(null);
    if (!isLoading) setSelectedSubagentIdx(0);
  }, [focusedSubagentId, focusedSubagent, isLoading]);

  // Clamp the selection index when subagents finish and the list shrinks.
  useEffect(() => {
    if (subagentStates.length > 0) {
      setSelectedSubagentIdx((prev) => Math.min(prev, subagentStates.length - 1));
    }
  }, [subagentStates.length]);

  /** Reserve a few global shortcuts for cancellation and tool/subagent inspection. */
  useInput((rawChar, rawKey) => {
    if (workflowsTUI) return; // The full-screen workflow view owns the keyboard.
    if (exitConfirmRef.current && !(rawKey.ctrl && rawChar === "c")) clearExitConfirm();
    // Resolve before confirmation/queue guards: detaching must never answer consent.
    const normalized = normalizeKeyEvent(rawChar, rawKey);
    const detachMatch = detachResolverRef.current.feed(normalized.input, normalized.key);
    if (detachMatch.pending || detachMatch.action) {
      if (detachMatch.action && canDetach) {
        void detachCurrentSession().then(() => exit()).catch(error => showStatusLine(error instanceof Error ? error.message : String(error), true));
      }
      return;
    }
    if (voice.isActive()) {
      const { input: char, key } = normalizeKeyEvent(rawChar, rawKey);
      if (key.eventType === "release" || key.eventType === "repeat") return;
      if (voice.phase === "model-consent") {
        if (!key.ctrl && !key.meta && char.toLowerCase() === "y") voice.confirmDownload();
        else if (key.escape || char.toLowerCase() === "n" || (key.ctrl && char === "c")) cancelVoice();
        return;
      }
      if (key.escape || (key.ctrl && char === "c")) cancelVoice();
      else if (voice.phase === "recording" && key.meta && !key.ctrl && !key.super && !key.hyper && char.toLowerCase() === "s") {
        stopVoiceForEditing();
      }
      else if (key.return && !key.shift && !key.ctrl && !key.meta && !key.super && !key.hyper) {
        if (voice.phase === "recording" || voice.phase === "transcribing") {
          voiceRecordingEnded.current = true;
          const draft = stripVoiceArtifacts();
          if (draft.trim() && !voicePendingSend.current) {
            voicePendingSend.current = { text: draft, version: composerEditVersionRef.current };
          }
        }
        voice.stop();
      }
      return;
    }
    // Capture this key's prompt before handlers advance the queue; ToolConfirm runs later.
    keyStartConfirmationRef.current = pendingConfirmation;
    queueMicrotask(() => { keyStartConfirmationRef.current = undefined; });
    // Foreground cancellation must remain reachable even while a confirmation or queue owns input.
    if (workflowAbortRef.current && ((rawKey.ctrl && rawChar === "c") || rawKey.escape)) {
      // A stop prompt raised by `/workflows cancel <other run>` is not part of the active run's abort path:
      // while it is displayed, Esc/Ctrl+C only declines it (a further press then aborts the run).
      const displayed = pendingConfirmation
        ? [...pendingJobConsentRef.current].find(([, owned]) => owned.input === pendingConfirmation.input)
        : undefined;
      if (displayed?.[1].kind === "cancel-other-stop") {
        displayed[0].abort();
        return;
      }
      workflowAbortRef.current.abort();
      workflowConfirmRef.current?.(false);
      denyJobConsents();
      return;
    }
    if (workflowConsent) return;
    if (pickerActive || (queueActive && !(rawKey.ctrl && rawChar === "c"))) return;
    // The context-window prompt owns the keyboard exclusively while it is up —
    // same reasoning as pendingConfirmation below, but it renders in place of
    // ToolConfirm rather than alongside it, so it needs its own early return.
    if (pendingContextWindowRequest) return;
    const { input: char, key } = normalizeKeyEvent(rawChar, rawKey);
    // The attachment/file preview panel is read-only and owns no other state,
    // so its keys are handled before anything else can claim them — Esc closes
    // it outright rather than falling through to whatever else Esc means
    // while a turn is in flight.
    if (preview) {
      if (key.escape) { setPreview(null); return; }
      if (char === "c" && ((!key.ctrl && !key.meta && !key.super) || key.super)) {
        if (stdout) writeClipboard(stdout, preview.text);
        return;
      }
    }
    const match = keyResolverRef.current.feed(char, key);
    if (match.action === "exit" && queueRef.current.length > 0 && !pendingConfirmation) {
      setQueueActive(true);
      return;
    }
    if (match.action === "findInTranscript" && !pendingConfirmation && !agentsTUIActive && !skillsTUIActive && !jobsTUIActive && !resourceAdapter) {
      if (!findOpen) {
        savedScrollOffsetRef.current = docControls.current?.getOffset() ?? 0;
        pendingRestoreOffsetRef.current = null;
        setFindOpen(true);
        setFindQuery("");
        setFindMatchIndex(0);
        setFindMatchCount(0);
      }
      return;
    }
    if (findOpen && !pendingConfirmation && !(rawKey.ctrl && rawChar === "c")) {
      if (key.eventType === "release") return;
      if (key.escape) {
        const saved = savedScrollOffsetRef.current;
        pendingRestoreOffsetRef.current = saved;
        setFindOpen(false);
        setFindQuery("");
        setFindMatchIndex(0);
        setFindMatchCount(0);
        activeMatchRowRef.current = null;
        docControls.current?.setOffset(saved);
        return;
      }
      if ((key.return && key.shift) || key.upArrow) {
        const count = findMatchCountRef.current;
        if (count > 0) setFindMatchIndex(i => (i - 1 + count) % count);
        return;
      }
      if ((key.return && !key.shift && !key.ctrl && !key.meta && !key.super && !key.hyper) || key.downArrow) {
        const count = findMatchCountRef.current;
        if (count > 0) setFindMatchIndex(i => (i + 1) % count);
        return;
      }
      if (key.backspace || key.delete) {
        setFindQuery(q => q.slice(0, -1));
        setFindMatchIndex(0);
        return;
      }
      if (key.ctrl && char === "u") {
        setFindQuery("");
        setFindMatchIndex(0);
        return;
      }
      if (!key.ctrl && !key.meta && !key.super && !key.hyper && char && !/[\x00-\x1f\x7f]/.test(char)) {
        setFindQuery(q => q + char);
        setFindMatchIndex(0);
        return;
      }
      return;
    }
    if (shellAbortRef.current && (match.action === "interrupt" || match.action === "cancel" || match.actions.includes("exit"))) {
      shellAbortRef.current.abort();
      return;
    }
    if (match.action === "togglePause" && isLoading && !isWorkerAttached && !pendingConfirmation) {
      togglePause();
      return;
    }
    if (match.action === "interrupt" && (isLoading || requestPendingRef.current) && !pendingConfirmation) {
      cancel();
      return;
    }
    if (match.action === "cancel" && (isLoading || requestPendingRef.current) && !pendingConfirmation) {
      cancelTurnOrSubagent(focusedSubagentId);
      return;
    }
    // Ink no longer exits on Ctrl+C (main passes exitOnCtrlC: false so workflows can settle),
    // so an idle Ctrl+C must take the same clean exit path explicitly.
    if (rawKey.ctrl && rawChar === "c") {
      if (!exitConfirmRef.current && !isLoading && !requestPendingRef.current && (readPromptRef.current?.() ?? input).length > 0) {
        armExitConfirm();
        return;
      }
      clearExitConfirm();
      exit();
      return;
    }
    if (focusedSubagentId && isLoading && !pendingConfirmation && key.tab) {
      backToSubagentOverview();
      return;
    }
    // The prompt owns navigation and completion while it contains text.
    // useInput broadcasts to both handlers; returning here cannot consume a key.
    if (hasSubagents && !focusedSubagentId && !pendingConfirmation && (readPromptRef.current?.() ?? input).length === 0) {
      if (key.upArrow) {
        setSelectedSubagentIdx((prev) => Math.max(0, prev - 1));
        return;
      }
      if (key.downArrow) {
        setSelectedSubagentIdx((prev) => Math.min(subagentStates.length - 1, prev + 1));
        return;
      }
      if (key.return && !key.shift && !key.ctrl && !key.meta && !key.super && !key.hyper) {
        inspectSubagent(selectedSubagentIdx);
        return;
      }
    }
    if (match.action === "toggleToolDetail" && !pendingConfirmation) {
      if (messages.some((message) => message.role === "tool")) {
        setFocusedToolId(null);
        setShowToolDetail((prev) => !prev);
        return;
      }
    }
    // Deliberately not gated on `isLoading`: reading the plan mid-run is the
    // point. It only reads state the panel already renders, so it cannot
    // interfere with the turn in flight.
    if (match.action === "togglePlanDetail" && !pendingConfirmation) {
      if (activePlan) {
        setShowPlanDetail((prev) => !prev);
      } else {
        setSystemMessages([{ id: `sys-${++sysMessageId}`, role: "system", content: "No active plan to show." }]);
      }
      return;
    }
    if (match.action === "toggleThinking") {
      setShowThinking((prev) => !prev);
      return;
    }
    // Retry bypasses handleSubmit serialization, so refuse it while any foreground owner or queue exists.
    if (
      match.action === "retryLastTurn" &&
      canRetryLastTurn({
        isLoading,
        hasPendingConfirmation: Boolean(pendingConfirmation),
        hasPendingRequest: requestPendingRef.current,
        hasActiveWorkflow: Boolean(workflowAbortRef.current),
        hasActiveShell: Boolean(shellAbortRef.current),
        queueLength: queueRef.current.length,
        promptLength: (readPromptRef.current?.() ?? input).length,
      })
    ) {
      const lastMessage = [...messages].reverse().find((message) => message.role === "user");
      const lastPrompt = lastMessage?.sourceText ?? lastMessage?.content;
      if (lastPrompt) submit(lastPrompt);
      return;
    }
    if (match.action === "showKeybindings" && !pendingConfirmation) {
      setSystemMessages([{ id: `sys-${++sysMessageId}`, role: "system", content: formatKeybindings(keybindings), plainText: true }]);
      return;
    }
    if (match.action === "clearScreen" && !pendingConfirmation) {
      resetDisplay();
      return;
    }
    // On macOS a forwarded Cmd counts as Ctrl for bindings; Cmd+Z is undo, not suspend.
    if (match.action === "suspend" && !key.super) {
      if (process.platform === "win32") {
        showStatusLine("Suspending to the shell isn't supported on Windows.");
      } else if (isLoading || requestPendingRef.current || pendingConfirmation || workflowAbortRef.current || shellAbortRef.current) {
        showStatusLine("Can't suspend while a turn or confirmation is active.");
      } else {
        // Hand the terminal back to the shell as for a full-screen child, stop
        // with SIGTSTP, and take it back (with a full redraw) on `fg`. Stop the
        // whole process group, as vim does, so a wrapper such as npx stops too
        // and the shell sees the job as stopped.
        const resumeTerminal = suspendTerminalSync({ childProcess: true });
        let resumed = false;
        const onCont = () => { resumed = true; resumeTerminal(); };
        process.once("SIGCONT", onCont);
        try {
          const started = Date.now();
          process.kill(0, "SIGTSTP");
          // A stop sent to our own process group takes effect before kill()
          // returns, so a real stop returns only after `fg`. The kernel discards
          // SIGTSTP for an orphaned process group (exec agav, tmux new-window
          // agav, ssh host agav), and then kill() returns at once with no
          // SIGCONT to follow.
          if (!resumed && Date.now() - started < 100) {
            process.off("SIGCONT", onCont);
            resumeTerminal();
            showStatusLine("Agav isn't running as a shell job here, so Ctrl+Z can't suspend it.");
          }
        } catch (error) {
          process.off("SIGCONT", onCont);
          resumeTerminal();
          showStatusLine(error instanceof Error ? error.message : String(error), true);
        }
      }
      return;
    }
    if (match.action === "scrollUp") { docControls.current?.scrollBy(5); return; }
    if (match.action === "scrollDown") { docControls.current?.scrollBy(-5); return; }
    if (match.action === "scrollTop") { docControls.current?.scrollToTop(); return; }
    if (match.action === "scrollBottom") { docControls.current?.scrollToBottom(); return; }
    if (match.actions.includes("exit") && !isLoading && !pendingConfirmation && (readPromptRef.current?.() ?? input).length === 0) {
      exit();
      return;
    }
    // These two read the raw stroke rather than a bound action, so a keybinding
    // that happens to use the same stroke would otherwise fire both. Ignoring
    // strokes the resolver already claimed keeps the two schemes from overlapping.
    if (match.action) return;
    // Cmd counts as Ctrl on macOS, as it does for bound shortcuts (see eventStroke).
    if ((key.ctrl || (key.super && process.platform === "darwin")) && char === "o" && !pendingConfirmation) {
      setShowCompactionSummary((prev) => !prev);
    }
    if ((key.ctrl || key.super) && char === "v" && !pendingConfirmation) {
      // Try clipboard image first, then fall back to clipboard text.
      // This covers terminals (e.g. native PowerShell/cmd) that don't
      // support bracketed paste mode, where Ctrl+V arrives as a raw
      // keystroke instead of a paste event.
      getClipboardImage().then(async (img) => {
        if (img) {
          handleClipboardImage(img);
          return;
        }
        const text = await getClipboardText();
        if (!text) return;
        if (!text.includes("\n") && /^https?:\/\//.test(text)) {
          handleShortPaste(text);
        } else if (text.length >= 50) {
          handleLargePaste(text);
        } else {
          handleShortPaste(text);
        }
      });
    }
  });

  /** Route input either to slash commands, side queries, or the main agent turn. */
  const handleSubmit = useCallback(
    async (value: string, invocationReason?: InvocationReason, queued?: QueuedRequest) => {
      if (voice.isActive()) return;
      setVoiceFeedback(null);
      const promptAttachments = queued?.attachments ?? attachmentsRef.current;
      const trimmed = value.trim();
      const composerEditVersion = composerEditVersionRef.current;

      // Credential guard — runs FIRST, before the busy-queue, intervention, slash
      // dispatch, or model submission, and independently of the visible composer
      // text. A consumer API key can arrive either as a credential-bearing /login
      // in the text OR as the key pasted into an attachment (a long paste becomes
      // an attachment tile, so the visible text would not start with "/login").
      // In either case we must neither queue it, submit it to the model, nor keep
      // it: drop the input, unregister the attachments, and point the user at the
      // masked prompt.
      //
      // Gate on a cheap synchronous pre-check so the normal submit hot path (no
      // login text, no "agav_sk_" in the text, no text attachments) never pays for
      // the dynamic import — this preserves the exact timing the request-queue
      // handoff relies on. The text gate uses a bare "agav_sk_" substring so a key
      // pasted WITHOUT a /login prefix (incl. repeat-paste expansion) is caught.
      if (/^\/(login|logout)\b/.test(trimmed) || trimmed.includes("agav_sk_")
          || promptAttachments.some((a) => a.contentBlock.type === "text")) {
        const { containsApiKey, submissionCarriesApiKey } = await import("./account/credential-input.js");
        const attachmentHasKey = promptAttachments.some(
          (a) => a.contentBlock.type === "text" && containsApiKey((a.contentBlock as { text?: string }).text ?? ""),
        );
        if (submissionCarriesApiKey(trimmed) || attachmentHasKey) {
          // Clear composer + fully unregister any attachments so the key is not
          // retained in the session attachment registry.
          composerEditVersionRef.current++;
          setInput("");
          for (const a of promptAttachments) unregisterAttachment(a.id);
          updateAttachments([]);
          lastPasteRef.current = null;
          reportNotice(
            "For your security, don't paste your Agav API key into the prompt — it could be saved or sent to the model.\n" +
            "Run /login, choose Paste an Agav API key, and enter it in the secure prompt; it won't enter chat or prompt history.",
            "warning",
          );
          return;
        }
      }

      if (trimmed.split(/\s+/)[0] === "/voice") {
        if (invocationReason || queued) {
          showStatusLine("Voice input requires a direct user action; automated workflows cannot open the microphone.", true);
          return;
        }
        if (promptAttachments.length) {
          showStatusLine("Remove pending attachments before starting /voice. Your draft and attachments are preserved.", true);
          return;
        }
      }
      // Dictation must not be queued to unexpectedly open the microphone later.
      if (trimmed.split(/\s+/)[0] === "/voice" &&
          (isLoading || requestPendingRef.current || shellAbortRef.current || queueRef.current.length)) {
        showStatusLine("Voice input is available when the prompt is idle.", true);
        return;
      }
      if (trimmed === "/notices" && !promptAttachments.length && !queued && !invocationReason) {
        setInput("");
        if (!notices.length) {
          showStatusLine("No session notices.");
          docControls.current?.scrollToBottom();
        } else {
          setPreview({ title: "Session notices", text: notices.map(formatSessionNotice).join("\n\n") });
          docControls.current?.scrollToBottom();
        }
        return;
      }
      if (trimmed === "/queue" || trimmed === "/queue retry") {
        setInput("");
        if (trimmed === "/queue retry") setQueueBlocked(false);
        else if (queueRef.current.length) setQueueActive(true);
        else showStatusLine("No queued requests.");
        return;
      }

      // /ps — side query that runs independently of the current turn.
      if (trimmed.startsWith("/ps ")) {
        const query = trimmed.slice(4).trim();
        if (!query) return;
        let expansion;
        try {
          expansion = await expandFileMentions(query, { cwd: process.cwd() });
        } catch (err) {
          showStatusLine(err instanceof Error ? err.message : String(err), true);
          return;
        }
        setInput("");
        void runPsQuery({ text: expansion.expanded, blocks: expansion.contentBlocks });
        for (const warning of expansion.warnings) reportNotice(warning, "warning");
        return;
      }



      const commandName = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
      // Only read-only status and cancellation bypass foreground input serialization.
      if (workflowAbortRef.current && /^\/workflows\s+cancel(?:\s|$)/.test(trimmed) && promptAttachments.length === 0) {
        const cancelTask = (async () => {
          try {
            // Same parsing as /workflows (quoted targets are JSON-decoded).
            const { parseWorkflowsArgs } = await import("./commands/workflows.js");
            const parsed = parseWorkflowsArgs(trimmed.replace(/^\/workflows\s+/, ""));
            if (parsed?.action !== "cancel" || parsed.rest !== "") { showStatusLine("Usage: /workflows cancel <run-id>"); return; }
            const { WorkflowStore } = await import("./workflows/store.js");
            const { resolveRunId } = await import("./workflows/format.js");
            const id = await resolveRunId(new WorkflowStore(), parsed.target);
            const { cancelRun } = await import("./workflows/control.js");
            const { createBuiltinToolRegistry } = await import("./tools/registry-factory.js");
            const { WORKFLOW_TOOLS } = await import("./workflows/definition.js");
            const run = await cancelRun(new WorkflowStore(), id, createBuiltinToolRegistry(WORKFLOW_TOOLS), workflowShutdownRef.current.signal, createWorkflowJobDeps());
            showStatusLine(`Workflow ${id}: ${run.status}.`);
            setInput("");
          } catch (error) { showStatusLine(error instanceof Error ? error.message : String(error), true); }
        })();
        // Tracked so shutdown awaits an in-flight stop instead of cutting it off.
        pendingWorkflowCancelsRef.current.add(cancelTask);
        try { await cancelTask; } finally { pendingWorkflowCancelsRef.current.delete(cancelTask); }
        return;
      }
      const commandArgs = trimmed.slice(1 + commandName.length).trim();
      const commandAllowedMidTurn = isCommandAllowedMidTurn(commandName, commandArgs);
      const workflowStatus = workflowAbortRef.current && /^\/workflows\s+status\s+\S+\s*$/.test(trimmed);
      const immediateCommand = trimmed.startsWith("/") && promptAttachments.length === 0 && (commandAllowedMidTurn || !!workflowStatus);
      if (!queued && !immediateCommand && (requestPendingRef.current || !isGenerationPaused || trimmed.startsWith("/") || trimmed.startsWith("!")) &&
          (isLoading || requestPendingRef.current || shellAbortRef.current || queueRef.current.length > 0)) {
        if (!trimmed && promptAttachments.length === 0) return;
        if (trimmed.startsWith("!") && !trimmed.slice(1).trim()) return;
        updateQueue([...queueRef.current, {
          id: ++sysMessageId, text: value,
          attachments: promptAttachments.map(attachment => ({ ...attachment, contentBlock: { ...attachment.contentBlock } })),
          invocationReason,
        }]);
        if (trimmed.startsWith("/")) {
          const reason = commandAllowedMidTurn || promptAttachments.length > 0
            ? "Cannot run this command in the current state."
            : getMidTurnBlockReason(commandName, commandArgs);
          showQueuedCommandNotice(`Queued /${commandName}: ${reason} Waiting for idle.`);
        }
        composerEditVersionRef.current++;
        setInput("");
        updateAttachments([]);
        lastPasteRef.current = null;
        return;
      }
      const ownsPending = !immediateCommand;
      if (ownsPending) {
        requestPendingRef.current = true;
        loopTurnRef.current = invocationReason?.source === "loop";
      }
      const resetComposer = () => {
        if (queued) return;
        if (composerEditVersionRef.current === composerEditVersion) {
          composerEditVersionRef.current++;
          setInput("");
          lastPasteRef.current = null;
        }
        const submittedIds = new Set(promptAttachments.map(attachment => attachment.id));
        updateAttachments(previous => previous.filter(attachment => !submittedIds.has(attachment.id)));
        if (lastPasteRef.current && submittedIds.has(lastPasteRef.current.attachmentId)) lastPasteRef.current = null;
      };
      try {
        // ! prefix — run directly, show raw output, then ask the agent to analyze it.
        // Do not execute a command whose follow-up would be rejected by a busy turn.
        // Safe slash commands bypass serialization even during direct shell work.
        if (shellAbortRef.current && !immediateCommand) return;
        if (trimmed.startsWith("!")) {
          const cmd = trimmed.slice(1).trim();
          if (!cmd || isLoading || pendingConfirmation) return;
          const controller = new AbortController();
          shellAbortRef.current = controller;
          setRunningShellCommand(cmd);
          resetComposer();
          setSystemMessages([]);
          let output = "";
          let commandError: Error | null = null;
          try {
            // Preserve direct-shell behavior (unsandboxed, inherited environment),
            // while using the existing nonblocking, cancellable process runner.
            const result = await runInSandbox({
              command: cmd, cwd: process.cwd(), timeout: 30000, maxBuffer: 1024 * 1024,
              forceBackend: "none", allowUnsandboxed: true, inheritEnv: true, signal: controller.signal,
            });
            output = result.stdout + result.stderr;
            commandError = result.error;
          } catch (err) {
            commandError = err instanceof Error ? err : new Error(String(err));
          } finally {
            shellAbortRef.current = null;
            setRunningShellCommand(null);
          }
          if (commandError) output += `${output && !output.endsWith("\n") ? "\n" : ""}${commandError.message}`;
          const shellMessage: DisplayMessage = {
            id: `shell-${++sysMessageId}`, role: "tool", toolName: "shell",
            toolDisplayName: `$ ${cmd}`, content: output, isError: !!commandError,
          };
          const accepted = !controller.signal.aborted && await submit(
            `The user ran a shell command. Here is the command and its output:\n$ ${cmd}\n${output}`,
            undefined, `! ${cmd}`, [shellMessage], invocationReason,
          );
          // Raw output must remain visible even without an LLM provider or when cancelled.
          if (!accepted) {
            addDisplayMessage({ id: `shell-user-${++sysMessageId}`, role: "user", content: `! ${cmd}`, invocationReason });
            addDisplayMessage(shellMessage);
          }
          return;
        }

        if (!trimmed && promptAttachments.length === 0) return;

        const isSlashCommand = trimmed.startsWith("/")
          && promptAttachments.length === 0
          && (!isLoading || commandAllowedMidTurn || !!workflowStatus);
        if (!isSlashCommand && isLoading) {
          if (!isWorkerAttached && isGenerationPaused && (trimmed || promptAttachments.length > 0)) {
            const extraBlocks: ContentBlock[] = promptAttachments.map((attachment) => ({ ...attachment.contentBlock }));
            const llmText = trimmed || "See attached content";
            const imageIds = promptAttachments.filter((a) => a.kind === "image").map((a) => a.id);
            const accepted = await interveneWhilePaused(
              llmText,
              extraBlocks.length > 0 ? extraBlocks : undefined,
              undefined,
              undefined,
              invocationReason,
            );
            if (!accepted) return;
            if (imageIds.length > 0) compactImageAttachments(imageIds).catch(() => { });
            resetComposer();
            setShowToolDetail(false);
            setPsResponse(undefined);
            setSystemMessages([]);
          }
          return;
        }

        if (isSlashCommand) {
          resetComposer();
          setShowToolDetail(false);
          setPsResponse(undefined);
          setSystemMessages([]);
          // Schedule updates can contain trailing whitespace in a free-form prompt.
          const commandInput = /^\/schedule\s+update(?:\s|$)/i.test(trimmed) ? value.trimStart() : trimmed;
          const result = await commandRegistryRef.current.execute(commandInput, {
            conversation,
            config,
            provider: activeProvider ?? undefined,
            getModelSelectionVersion: () => modelSelectionVersion.current,
            getEffectivePermissionMode,
            keybindings,
            detachSession: detachCurrentSession,
            setModel: (model: string) => {
              // Enforce the org policy on interactive model changes (/model,
              // /fast, /deep): a managed pin or allowlist applies to every
              // selection path, not only startup. Reject out-of-policy changes and
              // return the error so the command reports failure instead of a
              // misleading "switched" message.
              const error = modelSelectionError(config, { model });
              if (error) return error;
              modelSelectionVersion.current++;
              setConfig((prev) => ({ ...prev, model }));
              return null;
            },
            setProvider: (provider) => {
              const error = modelSelectionError(config, { provider });
              if (error) return error;
              modelSelectionVersion.current++;
              setConfig((prev) => ({ ...prev, provider }));
              return null;
            },
            setModelSelection: (provider, model) => {
              // Validate the full pair (primary compatibility, credentials, org
              // policy and resolved fallback) before committing either field, so
              // a rejected /model selection leaves config and recents untouched.
              const error = modelSelectionError(config, { provider, model });
              if (error) return error;
              modelSelectionVersion.current++;
              setConfig((prev) => ({ ...prev, provider, model }));
              return null;
            },
            optimization: optimizationRef.current,
            setOptimizationMode: mode => selectOptimization(mode, isLoading),
            onOptimizationSaved: mode => {
              const { source } = optimizationDefault.current;
              if (source === "unset" || source === "user") {
                optimizationDefault.current = resolveOptimizationPolicy({ optimizationMode: mode });
              }
            },
            setEffort: (effort) => {
              setConfig((prev) => ({ ...prev, effort }));
            },
            setPermissionMode: (mode) => {
              // setSessionPermissionMode clamps to the org floor and persists the
              // choice; mirror the applied (possibly clamped) mode into config so
              // the footer and any config reader reflect the live session mode.
              const applied = setSessionPermissionMode(mode);
              setConfig((prev) => ({ ...prev, permissionMode: applied }));
              return applied;
            },
            showStatus: (text: string) => {
              setSystemMessages([{ id: `sys-${++sysMessageId}`, role: "system", content: text }]);
            },
            addDisplayMessage,
            clearMessages: () => {
              updateQueue([]);
              setQueueBlocked(false);
              selectOptimization();
              clearMessages();
              setConfig((prev) => ({
                ...prev,
                permissionMode: resolveResumePermissionMode({ ...prev, permissionMode: defaultPermissionMode }, {}),
              }));
              setSystemMessages([]);
              setFeedback([]);
              setPreview(null);
              clearAttachmentRegistry();
              resetDisplay();
            },
            refreshPlan,
            saveSession: saveNow,
            refreshDisplay: () => {
              refreshDisplay();
            },
            loadSession: (session) => {
              const outgoingDraft = readPromptRef.current?.() ?? inputRef.current;
              void saveDraft(outgoingDraft);
              updateQueue([]);
              setQueueBlocked(false);
              const permissionMode = resolveResumePermissionMode(
                { ...config, permissionMode: defaultPermissionMode },
                { savedPermissionMode: session.permissionMode },
              );
              // Restore the same mode for the foreground hook and config-based
              // background/workflow authorization, including legacy sessions.
              setFeedback([]);
              setPreview(null);
              selectOptimization();
              loadSession({ ...session, permissionMode });
              setConfig((prev) => ({ ...prev, permissionMode }));
              const restoredDraft = session.draft ?? "";
              hasSavedDraftRef.current = Boolean(restoredDraft.trim());
              updateAttachments([]);
              lastPasteRef.current = null;
              setInput(restoredDraft);
              replaceVoicePromptRef.current?.(restoredDraft);
            },
            activateSession: (...args) => {
              const outgoingDraft = readPromptRef.current?.() ?? inputRef.current;
              void saveDraft(outgoingDraft);
              updateQueue([]);
              setQueueBlocked(false);
              setFeedback([]);
              setPreview(null);
              selectOptimization();
              return activateSession(...args);
            },
            renameSession,
            currentSessionId: sessionId,
            exit,
            // Immediate commands may run during preparation or direct shell work,
            // but their handlers must not open an interactive fallback over it.
            isLoading: isLoading || !!shellAbortRef.current || (immediateCommand && requestPendingRef.current),
            isWorkerAttached: () => isWorkerAttached,
            steer: (directive) => steer(directive, focusedSubagent?.id),
            steerTargetId: focusedSubagent?.id,
            getMCPAuthenticationRequired,
            getMCPServerStatuses,
            getMCPTools,
            authenticateMCPServer,
            logoutMCPServer,
            reconnectMCPServer,
            getDebugState: () => ({
              tokenUsage,
              loadedPlugins,
              pluginFailures,
              mcpServers,
              mcpResources: mcpResourceCount,
              mcpPrompts: mcpPromptCount,
              usageAttribution: getUsageAttribution(),
              attemptLedger: getAttemptLedgerReport?.(),
            }),
            submit,
            // Timers outlive the render that registered the command.
            handleSubmit: (text, reason) => loopSubmitRef.current(text, reason),
            isLoopPending: () => (loopTurnRef.current && (requestPendingRef.current || loadingRef.current))
              || queueRef.current.some((request) => request.invocationReason?.source === "loop"),
            toolRegistry,
            addTokenUsage,
            addUsageAttribution,
            setRunningSkill: (name) => {
              setSkillProgress([]);
              setRunningSkillName(name);
            },
            createSkillProgressTracker: (title, task) => makeAgentProgressTracker(
              `skill-${++sysMessageId}`, title, task, setSkillProgress,
            ),
            setPickerActive,
            suspendTerminal: suspendTerminalSync,
            confirmBackgroundAction: async (action, spec, subject) => {
              const choice = await requestConfirmation("run_background_job", { action, spec, subject });
              return choice === "yes" || choice === "always";
            },
            requestWorkflowConsent: stdout.isTTY && process.stdin.isTTY ? (request) => new Promise<string[] | undefined>(resolve => {
              if (workflowShutdownRef.current.signal.aborted || workflowConfirmRef.current) { resolve(undefined); return; }
              const finish = (envNames: string[] | undefined) => {
                workflowConfirmRef.current = null;
                setWorkflowConsent(null);
                resolve(envNames);
              };
              workflowConfirmRef.current = () => finish(undefined);
              setWorkflowConsent({ request, resolve: finish });
            }) : undefined,
            showResourceTUI: stdout.isTTY && process.stdin.isTTY ? (kind: ResourceKind, onDone: () => void, marketplace = false) => {
              if (kind === "agents") {
                agentsTUIResolveRef.current = onDone;
                setAgentsTUIActive(true);
              } else if (kind === "skills") {
                skillsTUIResolveRef.current = onDone;
                setSkillsMarketplace(marketplace);
                setSkillsTUIActive(true);
              } else if (kind === "jobs") {
                jobsTUIResolveRef.current = onDone;
                setJobsTUIActive(true);
              } else if (kind === "workflows") {
                workflowsTUIResolveRef.current = onDone;
                void import("./components/workflows-tui.js").then(setWorkflowsTUI, (error: unknown) => {
                  workflowsTUIResolveRef.current = null;
                  showStatusLine(`Workflows TUI failed to load: ${error instanceof Error ? error.message : String(error)}`, true);
                  onDone();
                });
              } else {
                resourceTUIResolveRef.current = onDone;
                setResourceAdapter(createResourceAdapter(kind));
              }
            } : undefined,
            showAgentsTUI: (onDone: () => void) => {
              agentsTUIResolveRef.current = onDone;
              setAgentsTUIActive(true);
            },
            showSkillsTUI: (onDone: () => void) => {
              skillsTUIResolveRef.current = onDone;
              setSkillsTUIActive(true);
            },
            showPermissionPicker: stdout.isTTY && stdin.isTTY ? (onDone) => {
              permissionPickerResolveRef.current = onDone;
              setPermissionPickerActive(true);
            } : undefined,
            showEffortPicker: stdout.isTTY && stdin.isTTY ? (onDone) => {
              effortPickerResolveRef.current = onDone;
              setEffortPickerActive(true);
            } : undefined,
            showCustomizeTUI: stdout.isTTY && process.stdin.isTTY ? (onDone: () => void) => {
              customizeTUIResolveRef.current = onDone;
              setCustomizeTUIActive(true);
            } : undefined,
            showLoginTUI: stdout.isTTY && stdin.isTTY ? (onDone: (result: { cancelled: boolean; message?: string }) => void, accountService: string) => {
              loginTUIResolveRef.current = onDone;
              setLoginTUIService(accountService);
              setLoginTUIActive(true);
            } : undefined,
            startVoiceInput: stdout.isTTY && stdin.isTTY ? () => {
              // Capture the version after the slash command clears its composer.
              setVoiceFeedback(null);
              setVoiceError(null);
              voicePendingSend.current = null;
              voiceRecordingEnded.current = false;
              acceptedVoiceText.current = "";
              voiceUserEdited.current = false;
              voiceDraftBase.current = ""; // /voice clears its own command text before activation.
              voiceDraftVersion.current = composerEditVersionRef.current;
              voice.start();
            } : undefined,
            iterationsBudget: iterationsBudget
          },);

          setRunningSkillName(null);

          // Sync agent lock state after any slash command (handles /agent, /clear, /new)
          const { getLockedAgent } = await import("./commands/agent-lock.js");
          setAgentLockState(getLockedAgent());

          if (result) {
            switch (result.type) {
              case "message": {
                const message: DisplayMessage = { id: `sys-${++sysMessageId}`, role: "system", content: result.text, skipPathFormatting: (result as { preservePaths?: boolean }).preservePaths, plainText: result.plainText };
                if (/^\/(steer|plan)(?:\s|$)/i.test(trimmed)) {
                  addDisplayMessage(message);
                } else {
                  setSystemMessages([message]);
                }
                if ((result as any)._isSkill) {
                  conversation.addUserMessage(trimmed);
                  conversation.addAssistantMessage([{ type: "text", text: result.text }]);
                  saveNow((result as any)._tokenUsage);
                }
                break;
              }
              case "submit":
                if (!await submit(result.text, undefined, undefined, undefined, invocationReason) && queued) {
                  throw new Error("Queued request could not start. Use /queue retry to retry.");
                }
                break;
              case "skill_invoke":
                if (!await submit(trimmed, undefined, undefined, undefined, invocationReason, {
                  name: result.skillName, arguments: result.arguments,
                }) && queued) throw new Error("Queued skill could not start. Use /queue retry to retry.");
                break;
              case "agent_invoke": {
                resetComposer();
                setSystemMessages([]);
                if (!await submitToAgent(result.agentName, result.query, trimmed) && queued) {
                  throw new Error("Queued agent request could not start. Use /queue retry to retry.");
                }
                break;
              }
              case "clear":
                break;
              case "exit":
                break;
            }
          }
          return;
        }

        // Session agent lock — route non-command input directly to the locked agent
        {
          const { getLockedAgent } = await import("./commands/agent-lock.js");
          const lock = getLockedAgent();
          if (lock) {
            const llmText = trimmed || "See attached content";
            resetComposer();
            setShowToolDetail(false);
            setPsResponse(undefined);
            setSystemMessages([]);
            if (!await submitToAgent(lock.name, llmText, trimmed, lock.full) && queued) {
              throw new Error("Queued agent request could not start. Use /queue retry to retry.");
            }
            return;
          }
        }

        // Collect attachment content blocks
        // The registry later compacts image records by dropping their retained
        // payload. Give the conversation its own block objects so that cleanup
        // cannot mutate image data retained in the submitted turn.
        const extraBlocks: ContentBlock[] = promptAttachments.map((attachment) => ({ ...attachment.contentBlock }));
        const llmText = trimmed || "See attached content";
        const accepted = await submit(llmText, extraBlocks, undefined, undefined, invocationReason);
        if (!accepted) {
          if (queued) throw new Error("Queued request could not start. It remains in the queue; use /queue retry when ready.");
          return;
        }
        // The pending list is cleared here, but the registry (keyed by id) is
        // not — a tile stays clickable in the scrolled-back transcript for the
        // rest of the session. Image bytes are spooled to disk and dropped from
        // memory now that the base64 payload has already gone to the provider.
        const imageIds = promptAttachments.filter((a) => a.kind === "image").map((a) => a.id);
        if (imageIds.length > 0) compactImageAttachments(imageIds).catch(() => { });
        resetComposer();
        // The tile a tracked paste made is gone now that the buffer is cleared;
        // an identical paste after this turn should attach fresh, not try to
        // expand a tile that no longer exists anywhere.
        setShowToolDetail(false);
        setPsResponse(undefined);
        setSystemMessages([]);
      } finally {
        if (ownsPending) {
          requestPendingRef.current = false;
          requestCompletionRef.current++;
          setRequestCompletion(requestCompletionRef.current);
        }
      }
    },
    [steer, focusedSubagent, detachCurrentSession, config, conversation, clearMessages, refreshPlan, exit, submit, addDisplayMessage, updateAttachments, isLoading, isWorkerAttached, pendingConfirmation, isGenerationPaused, interveneWhilePaused, tokenUsage, loadedPlugins, pluginFailures, mcpServers, getMCPAuthenticationRequired, getMCPServerStatuses, getMCPTools, authenticateMCPServer, logoutMCPServer, reconnectMCPServer, mcpResourceCount, mcpPromptCount, runPsQuery, refreshDisplay, loadSession, activateSession, renameSession, sessionId, updateQueue, showStatusLine, reportNotice, notices, showQueuedCommandNotice, voice.start, voice.isActive, stdout.isTTY, stdin.isTTY, createWorkflowJobDeps, getAttemptLedgerReport],
  );

  loopSubmitRef.current = handleSubmit;

  // Explicit Enter sends the snapshot only after the helper has released ownership.
  useEffect(() => {
    if (voice.phase !== null || voice.isActive()) return;
    const pending = voicePendingSend.current;
    if (!pending) return;
    voicePendingSend.current = null;
    if (pending.version !== composerEditVersionRef.current) return;
    void handleSubmit(pending.text).catch(error => {
      showStatusLine(error instanceof Error ? error.message : String(error), true);
    });
  }, [voice.phase, voice.isActive, handleSubmit, showStatusLine]);

  // Start one request at a time; retain failures rather than dropping user input.
  useEffect(() => {
    // An older idle render can flush after submit has accepted a new turn.
    // Wait for the render carrying that completion (and its new loading state).
    if (requestCompletion !== requestCompletionRef.current || isLoading || requestPendingRef.current || runningShellCommand || runningSkillName ||
        pendingConfirmation || pendingContextWindowRequest || pickerActive || queueActive || queueBlocked || voice.isActive()) return;
    const request = queueRef.current[0];
    if (!request) return;
    updateQueue(queueRef.current.slice(1));
    void handleSubmit(request.text, request.invocationReason, request).catch(err => {
      updateQueue([request, ...queueRef.current]);
      setQueueBlocked(true);
      showStatusLine(err instanceof Error ? err.message : String(err), true);
    });
  }, [isLoading, runningShellCommand, runningSkillName, pendingConfirmation, pendingContextWindowRequest,
    pickerActive, queueActive, queueBlocked, queuedRequests, requestCompletion, handleSubmit, updateQueue, showStatusLine, voice.phase, voice.isActive]);

  const allMessages = useMemo(() => {
    return [banner, ...messages];
  }, [banner, messages]);

  const handleCopyCode = useCallback((text: string) => {
    if (stdout) writeClipboard(stdout, text);
  }, [stdout]);

  const planDetailKey = formatKeybinding(keybindings, "togglePlanDetail");
  const renderPlan = useCallback((plan: Plan) => (
    <Box flexDirection="column" marginBottom={1} marginLeft={2}>
      <Text bold dimColor>Plan: {terminalRelativePaths(plan.goal)}</Text>
      {plan.steps.map((step) => {
        const icon = step.status === "done" ? "\x1b[32m✓\x1b[0m"
          : step.status === "in_progress" ? "\x1b[36m◉\x1b[0m"
            : step.status === "failed" ? "\x1b[31m✗\x1b[0m"
              : "○";
        const textColor = step.status === "done" ? "green"
          : step.status === "in_progress" ? "cyan"
            : step.status === "failed" ? "red"
              : undefined;
        return (
          <Text key={step.id} dimColor={step.status === "done"} color={textColor as any}>
            {`  ${icon} Step ${step.id}: ${terminalRelativePaths(step.title)}`}
          </Text>
        );
      })}
      <PlanSummary plan={plan} />
      {!showPlanDetail && planDetailKey && <Text dimColor italic>{`  ${planDetailKey} full plan`}</Text>}
    </Box>
  ), [planDetailKey, showPlanDetail]);

  // Explicit new user turns follow the tail; asynchronous replies and notices
  // should not pull the reader away from older messages.
  const userMessageCount = useMemo(() => messages.filter(message => message.role === "user").length, [messages]);
  useEffect(() => { docControls.current?.scrollToBottom(); }, [userMessageCount]);

  const toolMessages = useMemo(() => messages.filter((m) => m.role === "tool"), [messages]);
  const handleOpenToolDetail = useCallback((id: string) => {
    setFocusedToolId(id);
    setShowToolDetail(true);
  }, []);

  useEffect(() => {
    if (showToolDetail) docControls.current?.scrollToBottom();
  }, [focusedToolId, showToolDetail]);

  useEffect(() => {
    if (focusedToolId && !toolMessages.some(message => message.id === focusedToolId)) {
      setFocusedToolId(null);
    }
  }, [focusedToolId, toolMessages]);

  // The home footer — the prompt or its confirmation dialog and the
  // status bar — is measured rather than guessed. It used to be a flat
  // `termRows - 8`, but the footer is unbounded: a keybindings dump or a
  // multi-line prompt pushes the frame taller than the terminal, the terminal
  // scrolls, and log-update can no longer reach the lines it needs to erase.
  // That's what shredded the UI as a session grew.
  const footerRef = useRef<DOMElement | null>(null);
  const [footerHeight, setFooterHeight] = useState(8);

  // The notice line and status bar under a confirmation prompt, which sizes its diff to the rows left.
  const statusRef = useRef<DOMElement | null>(null);
  const [statusHeight, setStatusHeight] = useState(5);

  useEffect(() => {
    const measured = measureElement(footerRef.current).height;
    // Zero means we're being measured before the first layout.
    if (measured > 0 && measured !== footerHeight) {
      setFooterHeight(measured);
    } else if (!findOpen && pendingRestoreOffsetRef.current !== null) {
      docControls.current?.setOffset(pendingRestoreOffsetRef.current);
      pendingRestoreOffsetRef.current = null;
    }
    const measuredStatus = measureElement(statusRef.current).height;
    if (measuredStatus > 0 && measuredStatus !== statusHeight) setStatusHeight(measuredStatus);
  });

  const documentHeight = Math.max(3, termRows - 1 - footerHeight);
  const clampedFindIndex = findMatchCount > 0 ? Math.min(findMatchIndex, findMatchCount - 1) : 0;
  const highlight = useMemo<TranscriptHighlight | undefined>(
    () => (findOpen && findQuery ? { query: findQuery, occurrence: clampedFindIndex } : undefined),
    [findOpen, findQuery, clampedFindIndex],
  );
  const handleMatchLayout = useCallback(({ count, activeRow }: { count: number; activeRow: number | null }) => {
    setFindMatchCount(count);
    activeMatchRowRef.current = activeRow;
    if (activeRow !== null) {
      docControls.current?.scrollToRow(activeRow);
    }
  }, []);
  useEffect(() => {
    if (findOpen && activeMatchRowRef.current !== null) {
      docControls.current?.scrollToRow(activeMatchRowRef.current);
    }
  }, [findOpen, documentHeight]);

  // Scroll the document wherever the pointer happens to be. ScrollBox has its
  // own onWheel, but it only ever sees events that hit-test into it — with the
  // pointer over the prompt or the status bar the event bubbles to this root
  // instead, and terminal-side scrolling is off while mouse tracking is on.
  const handleWheel = useCallback((event: WheelEventData) => {
    const step = event.ctrl ? Math.max(1, Math.floor(documentHeight / 2)) : 3;
    docControls.current?.scrollBy(event.direction === "up" ? step : -step);
  }, [documentHeight]);

  const statusHint = useMemo(() => getRandomHint(keybindings, enhancedKeyboard, config.backgroundJobsEnabled === true), [messages.length, keybindings, enhancedKeyboard, config.backgroundJobsEnabled]);

  // Workflows owns the entire frame, not the home footer. Keeping the document
  // mounted behind it leaves the banner and status bar visible above/below it.
  if (workflowsTUI) return (
    <Box flexDirection="column" height={termRows}>
      <workflowsTUI.WorkflowsTUI
        config={config}
        height={termRows}
        copyNotice={copyNotice}
        onExit={() => {
          setWorkflowsTUI(null);
          setPickerActive(false);
          setInput("");
          const resolve = workflowsTUIResolveRef.current;
          workflowsTUIResolveRef.current = null;
          resolve?.();
        }}
      />
    </Box>
  );
  // Resource managers own the entire viewport while active. Keeping them in the
  // home footer leaves the transcript and status bar visible and steals rows
  // from their scrollable content (including a second clipboard notice).
  if (agentsTUIActive || skillsTUIActive || jobsTUIActive || resourceAdapter) {
    return <Box flexDirection="column" height={termRows}>
      {agentsTUIActive && <AgentsTUI height={termRows} provider={activeProvider} config={config} onExit={() => {
        setAgentsTUIActive(false);
        setPickerActive(false);
        setInput("");
        const resolve = agentsTUIResolveRef.current;
        agentsTUIResolveRef.current = null;
        resolve?.();
        refreshAgentCommands();
      }} />}
      {skillsTUIActive && <SkillsTUI marketplace={skillsMarketplace} height={termRows} onExit={() => {
        setSkillsTUIActive(false);
        setPickerActive(false);
        setInput("");
        const resolve = skillsTUIResolveRef.current;
        skillsTUIResolveRef.current = null;
        resolve?.();
      }} />}
      {jobsTUIActive && <JobsTUI permissionMode={config.permissionMode} height={termRows} onExit={() => {
        setJobsTUIActive(false);
        setPickerActive(false);
        setInput("");
        const resolve = jobsTUIResolveRef.current;
        jobsTUIResolveRef.current = null;
        resolve?.();
      }} />}
      {resourceAdapter && <ResourceManager adapter={resourceAdapter} height={termRows} onExit={() => {
        setResourceAdapter(null);
        setPickerActive(false);
        setInput("");
        const resolve = resourceTUIResolveRef.current;
        resourceTUIResolveRef.current = null;
        resolve?.();
      }} />}
    </Box>;
  }

  return (
    // Reserve the renderer's trailing newline so the oldest document row
    // stays visible and selectable when scrolled all the way to the top.
    <Box flexDirection="column" height={Math.max(1, termRows - 1)} onWheel={handleWheel}>
      {/*
        One scrolling document, not a stack of viewports. Everything the user
        reads lives in here at its natural height and moves together; giving
        each section its own scrollable band pinned it to a fixed row range, so
        a streaming reply sat frozen mid-screen while text crawled inside it.

        `stickToBottom={false}` is what keeps that readable while it grows:
        parked at the bottom the view still follows the tail, but once the user
        scrolls up the offset moves with the incoming lines so their place stays
        put instead of drifting.
      */}
      <ScrollBox
        height={documentHeight}
        stickToBottom={false}
        controls={docControls}
        onScrollStateSync={handleScrollStateSync}
        onNewContentWhileScrolledUp={handleNewContentWhileScrolledUp}
        onScrollAwayFromBottom={handleScrollAwayFromBottom}
        onScrollToBottom={handleScrollToBottom}
        marker={
          scrolledAway ? (() => {
            const theme = getTheme();
            const bg = theme.userBg ?? "#2d2d2d";
            const label = joinHints([
              hasNewOutput ? "↓ New output" : "↓ Jump to bottom",
              formatKeybinding(keybindings, "scrollBottom"),
            ]);
            return (
              <Box
                flexGrow={1}
                justifyContent="center"
                backgroundColor={bg}
                onMouseDown={(event) => {
                  if (event.button === 0) {
                    markerPressedRef.current = true;
                    event.stopPropagation?.();
                  }
                }}
                onMouseUp={(event) => {
                  if (event.button === 0 && markerPressedRef.current) {
                    markerPressedRef.current = false;
                    event.stopPropagation?.();
                    docControls.current?.scrollToBottom();
                  }
                }}
                onClick={(event) => {
                  event.stopPropagation?.();
                  docControls.current?.scrollToBottom();
                }}
              >
                <Text
                  {...markerHoverHandlers}
                  bold={markerHovered}
                  color={markerHovered ? "whiteBright" : theme.linkColor}
                  backgroundColor={markerHovered ? "blue" : bg}
                  wrap="truncate"
                  copyExclude
                >
                  {` ${label} `}
                </Text>
              </Box>
            );
          })() : undefined
        }
      >
        <MessageList messages={allMessages} toolDetailKey={formatKeybinding(keybindings, "toggleToolDetail")} columns={termCols} onOpenRef={handleOpenRef} onCopyCode={handleCopyCode} renderPlan={renderPlan} onOpenToolDetail={handleOpenToolDetail} highlight={highlight} onMatchLayout={findOpen ? handleMatchLayout : undefined} />

        {systemMessages.length > 0 && (
          <Box marginBottom={1} flexDirection="column">
            {systemMessages.map((msg) => {
              const displayContent = msg.skipPathFormatting ? msg.content : terminalRelativePaths(msg.content);
              const hasMarkdown = /^#{1,3}\s|^\*\*|\*\*$|^- \*\*|```/.test(displayContent);
              if (!msg.plainText && hasMarkdown && displayContent.length > 200) {
                return (
                  <Box key={msg.id} flexDirection="column">
                    <Text dimColor>{renderMarkdown(displayContent)}</Text>
                  </Box>
                );
              }
              const lines = displayContent.split("\n");
              return (
                <Box key={msg.id} flexDirection="column">
                  {lines.map((line, i) => (
                    <Text key={i} dimColor={!msg.isError} color={msg.isError ? "red" : undefined}>
                      {line || " "}
                    </Text>
                  ))}
                </Box>
              );
            })}
          </Box>
        )}

        {runningShellCommand !== null && (
          <Box marginBottom={1}>
            <Text color="yellow"><Spinner />{` Shell · $ ${runningShellCommand}`}</Text>
          </Box>
        )}

      {runningSkillName && (
        <Box marginBottom={1} flexDirection="column">
          {skillProgress.length > 0 ? (
            skillProgress.map((progress) => (
              <SubagentDisplay key={progress.id} progress={progress} mode="detail" />
            ))
          ) : (
            <Box>
              <Text dimColor>{"  "}</Text>
              <Text color="cyan"><Spinner /></Text>
              <Text dimColor> Running skill: {runningSkillName}...</Text>
            </Box>
          )}
        </Box>
      )}

        {showCompactionSummary && conversation.lastCompactionSummary && (
          <Box flexDirection="column" marginBottom={1} marginLeft={2} borderStyle="single" borderColor="gray" paddingX={1}>
            <Text bold dimColor>Compaction Summary</Text>
            <Text dimColor>{terminalRelativePaths(conversation.lastCompactionSummary)}</Text>
            <Text dimColor italic>{"\n"}{formatKeyStroke("ctrl+o")} to close</Text>
          </Box>
        )}

        {isLoading && (() => {
          if (focusedSubagent) {
            return (
              <Box flexDirection="column" marginBottom={1}>
                <SubagentDisplay progress={focusedSubagent} mode="detail" />
                <Box marginTop={1} paddingLeft={2} flexWrap="wrap" key={subagentSurface.revision}>
                  <ConfirmControl label={`${subagentCancelKey} cancel this subagent`} color="gray" bold={false} padded={false}
                    surface={subagentSurface} onActivate={() => clickSubagentCancel(focusedSubagent.id)}
                    hovered={isSubagentHovered("cancel-one")} {...subagentHoverHandlers("cancel-one")} />
                  <Text dimColor>{HINT_SEPARATOR}</Text>
                  <Text dimColor={!isSubagentHovered("back")} inverse={isSubagentHovered("back")}
                    {...subagentHoverHandlers("back")} onClick={onSubagentClick(backToSubagentOverview)}>{keyHint("tab", "back to overview")}</Text>
                </Box>
              </Box>
            );
          }

          return (
            <Box flexDirection="column" marginBottom={1}>
              {toolCalls
                .filter((tc) => tc.toolName !== "subagent")
                .map((tc, i) => (
                  <ToolCallDisplay key={`${tc.toolName}-${i}`} toolCall={tc} paused={isGenerationPaused || !!pendingConfirmation} />
                ))}
              {subagentStates.map((sa, i) => {
                const isSelected = i === selectedSubagentIdx;
                return (
                  <Box key={sa.id} alignSelf="flex-start" onMouseMove={pointerSelect(() => { if (canClickSubagent()) setSelectedSubagentIdx(i); })} onClick={onSubagentClick(() => inspectSubagent(i))}>
                    {isSelected ? <Text color="cyan">{"▸ "}</Text> : <Text>{"  "}</Text>}
                    <SubagentDisplay progress={sa} mode="compact" index={i} active={isSelected} />
                  </Box>
                );
              })}
              {(() => {
                const pendingSubagents = toolCalls.filter((tc) => tc.toolName === "subagent" && tc.status === "running");
                const spawning = pendingSubagents.length > 0 && subagentStates.length === 0;
                if (spawning) {
                  const count = pendingSubagents.length;
                  return (
                    <Box>
                      <Text dimColor>{"  "}</Text>
                      <Text color="cyan"><Spinner />{" "}</Text>
                      <Text dimColor>Spawning {count} subagent{count !== 1 ? "s" : ""}...</Text>
                    </Box>
                  );
                }
                return null;
              })()}
              <StreamingResponse
                text={streamingText}
                thinkingText={thinkingText}
                isLoading={!pendingConfirmation}
                showThinking={showThinking}
                isPaused={isGenerationPaused}
                thinkingShortcut={formatUsableKeybinding(keybindings, "toggleThinking", enhancedKeyboard)}
                retry={retryStatus}
              />
              {hasSubagents && (
                <Box marginTop={1} paddingLeft={2} flexWrap="wrap" key={subagentSurface.revision}>
                  <Text dimColor>{keyHint(["up", "down"], "select") + HINT_SEPARATOR}</Text>
                  <Text dimColor={!isSubagentHovered("inspect")} inverse={isSubagentHovered("inspect")}
                    {...subagentHoverHandlers("inspect")} onClick={onSubagentClick(() => inspectSubagent(selectedSubagentIdx))}>{keyHint("enter", "inspect")}</Text>
                  <Text dimColor>{HINT_SEPARATOR}</Text>
                  <ConfirmControl label={`${subagentCancelKey} cancel all`} color="gray" bold={false} padded={false}
                    surface={subagentSurface} onActivate={() => clickSubagentCancel(null)}
                    hovered={isSubagentHovered("cancel-all")} {...subagentHoverHandlers("cancel-all")} />
                </Box>
              )}
            </Box>
          );
        })()}

        {showToolDetail && toolMessages.length > 0 && (
          <ToolDetailPanel
            tools={toolMessages}
            focusedId={focusedToolId}
            closeKey={formatKeybinding(keybindings, "toggleToolDetail")}
          />
        )}

        {showPlanDetail && activePlan && (
          <PlanDetailPanel
            plan={activePlan}
            closeKey={formatKeybinding(keybindings, "togglePlanDetail")}
          />
        )}

        {preview && (
          <AttachmentPreview
            content={preview}
            closeKey={formatKeys("escape")}
            copyKey="c"
            columns={termCols}
          />
        )}
      </ScrollBox>

      {/*
        The only part of the screen that holds still. Modal TUIs belong here
        rather than in the document: they own the keyboard while they're up, so
        scrolling them out of sight would leave the user typing at something
        they can't see.
      */}
      <Box flexDirection="column" flexShrink={0} ref={footerRef}>
        <RequestQueue
          requests={queuedRequests.map(request => ({ id: request.id, text: request.text, attachmentCount: request.attachments.length }))}
          onCancel={cancelQueuedRequest}
          onEdit={editQueuedRequest}
          onMove={moveQueuedRequest}
          active={queueActive && !pickerActive && !workflowConsent && !pendingConfirmation && !pendingContextWindowRequest}
          onClose={() => setQueueActive(false)} onActivate={() => setQueueActive(true)} columns={termCols}
          keybindings={keybindings}
        />
        {queueBlocked && queuedRequests.length > 0 && <Text color="yellow">Queue paused · /queue retry to retry</Text>}
        {!voice.phase && pendingConfirmation && (
          <ToolConfirm
            key={confirmationKey(pendingConfirmation)}
            detachAvailable={canDetach}
            toolName={pendingConfirmation.toolName}
            input={pendingConfirmation.input}
            diffLines={pendingConfirmation.diffLines}
            mcpServerName={pendingConfirmation.mcpServerName}
            warning={pendingConfirmation.warning}
            queuePosition={confirmationPosition}
            onConfirm={(choice) => {
              const answer = confirmTool(choice, keyStartConfirmationRef.current ?? pendingConfirmation ?? undefined);
              // A worker session applies these two limits itself, after the answer is sent.
              if (answer === "always" && pendingConfirmation.toolName !== "run_background_job" && !blanketApprovalForbidden(config.orgPermissionFloor)) {
                setSystemMessages([{ id: `sys-${++sysMessageId}`, role: "system", content: AUTO_ACCEPT_NOTICE }]);
              }
            }}
            subagentTask={pendingConfirmation.subagentTask}
            explicitApprovalOnly={pendingConfirmation.explicitApprovalOnly}
            alwaysApprovesOnce={blanketApprovalForbidden(config.orgPermissionFloor)}
            keybindings={keybindings}
            // The frame is one row short of the terminal and the document keeps at least 3 rows.
            availableRows={termRows - 4 - statusHeight}
          />
        )}
        {workflowConsent && (
          <WorkflowConsent
            request={workflowConsent.request}
            onDecide={workflowConsent.resolve}
          />
        )}

        {!voice.phase && !pendingConfirmation && pendingContextWindowRequest && (
          <ContextWindowPrompt
            model={pendingContextWindowRequest.model}
            defaultValue={DEFAULT_UNKNOWN_CONTEXT_WINDOW}
            onSubmit={resolveContextWindowRequest}
          />
        )}

        {permissionPickerActive && (
          <PermissionPicker
            current={getEffectivePermissionMode()}
            floor={config.orgPermissionFloor}
            onDone={(mode) => {
              setPermissionPickerActive(false);
              setPickerActive(false);
              setInput("");
              const resolve = permissionPickerResolveRef.current;
              permissionPickerResolveRef.current = null;
              resolve?.(mode);
            }}
          />
        )}

        {effortPickerActive && (
          <EffortPicker
            current={config.effort}
            onDone={(effort) => {
              setEffortPickerActive(false);
              setPickerActive(false);
              setInput("");
              const resolve = effortPickerResolveRef.current;
              effortPickerResolveRef.current = null;
              resolve?.(effort);
            }}
          />
        )}

        {customizeTUIActive && (
          <CustomizeTUI
            initialLayout={config.statusBar}
            preview={{
              model: `${config.provider}/${config.model}`,
              effort: `effort: ${config.effort}`,
              messages: `${messages.filter((m) => m.role === "user").length} msgs`,
              usage: tokenUsage.inputTokens + tokenUsage.outputTokens > 0 ? "… tokens" : "0 tokens",
              context: formatContextSegment(contextPercent),
              duration: lastTurnDurationMs != null ? "⏱ …" : "",
              speed: formatOutputSpeed(outputTokensPerSecond),
              permission: formatPermissionSegment(effectivePermissionMode),
              sandbox: `sandbox: ${getSandboxName()}`,
              workspace: workspaceLabel,
              session: (sessionName ?? (sessionId ? sessionId.slice(0, 8) : ""))
                ? `session: ${sessionName ?? sessionId!.slice(0, 8)}`
                : "",
              hint: getRandomHint(keybindings, enhancedKeyboard),
            } satisfies StatusBarSegments}
            onChange={(layout: StatusBarLayout) => {
              // Reflect edits in the live footer immediately. Store the default
              // as `undefined` so a reset leaves no redundant config entry.
              const normalized = normalizeStatusBarLayout(layout);
              setConfig((prev) => ({ ...prev, statusBar: isDefaultStatusBarLayout(normalized) ? undefined : normalized }));
            }}
            onExit={(layout: StatusBarLayout) => {
              setCustomizeTUIActive(false);
              setPickerActive(false);
              setInput("");
              const normalized = normalizeStatusBarLayout(layout);
              const toStore = isDefaultStatusBarLayout(normalized) ? undefined : normalized;
              setConfig((prev) => ({ ...prev, statusBar: toStore }));
              // Persist only the statusBar key so session-only overrides and
              // encrypted keys in config.json are preserved.
              void (async () => {
                try {
                  const { saveStatusBarLayout, formatConfigBackupNotice } = await import("./config/config.js");
                  const backupPath = await saveStatusBarLayout(toStore);
                  setFeedback(withoutStatusBarSaveWarning);
                  if (backupPath) reportNotice(formatConfigBackupNotice(backupPath), "warning");
                } catch (error) {
                  // ConfigLockTimeoutError has no `code`, so name the reason only when there is one.
                  const code = (error as NodeJS.ErrnoException | undefined)?.code;
                  setFeedback(withoutStatusBarSaveWarning);
                  reportNotice(`${STATUS_BAR_SAVE_FAILED}${typeof code === "string" ? ` (${code})` : ""}. It applies to this session only.`, "warning");
                }
              })();
              const resolve = customizeTUIResolveRef.current;
              customizeTUIResolveRef.current = null;
              resolve?.();
            }}
          />
        )}

        {loginTUIActive && (
          <LoginTUI
            accountService={loginTUIService}
            openBrowser={openExternal}
            onDone={(result) => {
              setLoginTUIActive(false);
              setPickerActive(false);
              setInput("");
              const resolve = loginTUIResolveRef.current;
              loginTUIResolveRef.current = null;
              resolve?.(result);
            }}
          />
        )}

        {(voice.phase === "model-consent" || voice.phase === "downloading") && voice.model && <VoiceModelSetup
          model={voice.model} downloading={voice.phase === "downloading"} bytes={voice.downloadedBytes}
          onDownload={voice.confirmDownload} onCancel={cancelVoice}
        />}
        {voice.phase && voice.phase !== "model-consent" && voice.phase !== "downloading" && <VoiceInputPanel
          phase={voice.phase} level={voice.level} elapsedSeconds={voice.elapsedSeconds}
          columns={stdout.columns || 80} onStop={stopVoiceForEditing} onCancel={cancelVoice}
        />}
        {!voice.phase && voiceFeedback && <Box flexDirection="column" marginTop={1}>
          <Text color={voiceFeedback === "error" ? "red" : undefined}>
            {voiceFeedback === "ready" ? "Voice draft ready · Review and edit before sending" :
              voiceFeedback === "cancelled" ? "Voice cancelled · Recording discarded" : "Voice unavailable · Typed input still works"}
          </Text>
          {voiceFeedback === "error" && <Text dimColor>{voiceError}</Text>}
          {voiceFeedback === "error" && <Text dimColor>Check microphone access and local setup: /help voice</Text>}
        </Box>}
        {findOpen && !workflowConsent && !pendingConfirmation && !pendingContextWindowRequest && (
          <Box marginTop={1} justifyContent="space-between" paddingX={1}>
            <Text>
              <Text bold color="cyan">Find: </Text>
              <Text>{findQuery}</Text>
              <Text inverse> </Text>
            </Text>
            <Text dimColor>
              {findQuery
                ? findMatchCount > 0
                  ? `${clampedFindIndex + 1} of ${findMatchCount}`
                  : "No matches"
                : "Type to search"}
              {" · Enter/↓ next · Shift+Enter/↑ prev · Esc close"}
            </Text>
          </Box>
        )}
        {!workflowConsent && !pendingConfirmation && !pendingContextWindowRequest && (
          <Box marginTop={1}><InputPrompt
            value={input}
            onChange={(value) => {
              if (voice.isActive()) voiceUserEdited.current = true;
              setVoiceFeedback(null);
              composerEditVersionRef.current++;
              // A matching paste only expands the tile it just created. Once
              // the prompt has changed, an identical paste elsewhere is a new
              // attachment rather than an instruction to replace that tile.
              lastPasteRef.current = null;
              setInput(value);
            }}
            onSubmit={handleSubmit}
            onPaste={handlePaste}
            canExpandPaste={lastPasteRef.current !== null}
            attachmentWarning={attachmentWarning}
            onRemoveAttachment={(id?: number) => {
              composerEditVersionRef.current++;
              updateAttachments((prev) => (id !== undefined ? prev.filter((a) => a.id !== id) : prev.slice(0, -1)));
              lastPasteRef.current = null;
            }}
            onClearAttachments={() => {
              composerEditVersionRef.current++;
              updateAttachments([]);
              lastPasteRef.current = null;
            }}
            onSyncAttachments={(ids) => {
              composerEditVersionRef.current++;
              const seen = new Set<number>();
              const unrestored: number[] = [];
              updateAttachments(ids.flatMap((id) => {
                if (seen.has(id)) return [];
                seen.add(id);
                const attachment = getAttachment(id);
                if (!attachment) {
                  unrestored.push(id);
                  return [];
                }
                return [attachment];
              }));
              lastPasteRef.current = null;
              if (unrestored.length > 0) showStatusLine(unrestoredTileNotice(unrestored), true);
            }}
            onRegisterReplace={(replace) => { replaceVoicePromptRef.current = replace; }}
            onRegisterRead={(read) => { readPromptRef.current = read; }}
            onRegisterInsert={(fn) => { insertLabelRef.current = fn; }}
            onRegisterExpand={(fn) => { expandTileRef.current = fn; }}
            onOpenAttachment={handleOpenAttachment}
            onNotice={(text) => reportNotice(text, "warning")}
            disabled={pickerActive || queueActive || findOpen}
            readOnly={voice.phase === "preparing" || voice.phase === "model-consent" || voice.phase === "downloading" || voice.phase === "cancelling"}
            ownsVoiceControls={voice.isActive}
            suppressHistory={isLoading}
            commands={[
              { name: "notices", description: "Read session errors and warnings" },
              { name: "queue", description: "Manage queued requests (retry to resume)" },
              { name: "ps", description: "Side query while agent is working", argumentHint: "<question>" },
              ...commandRegistryRef.current.list().map((c) => ({
                name: c.name,
                description: c.description,
                category: c.description.startsWith("[agent]") ? "agent" as const : "command" as const,
                argumentHint: c.argumentHint,
                autoSubmit: c.autoSubmit,
                argumentChoices: c.argumentChoices,
              })),
            ]}
            keybindings={keybindings}
            enhancedKeyboard={enhancedKeyboard}
            resumeUserMessages={resumeUserMessages}
            agentLock={agentLockState?.name}
            agentNames={agentCommands.map((c) => ({
              name: c.name,
              description: c.description.replace("[agent] ", ""),
            }))}
          /></Box>
        )}

        <Box flexDirection="column" ref={statusRef}>
          <SessionNoticeLine notices={notices} columns={termCols} />
          <StatusBar
            optimizationLabel={optimizationIndicator(optimization)}
            columns={termCols}
            copyNotice={copyNotice}
            queuedCommandNotice={queuedCommandNotice}
            isPaused={isGenerationPaused || !!pendingConfirmation}
            model={config.model}
            provider={config.provider}
            effort={config.effort}
            messageCount={userMessageCount}
            inputTokens={tokenUsage.inputTokens}
            outputTokens={tokenUsage.outputTokens}
            cacheReadTokens={tokenUsage.cacheReadTokens}
            cacheWriteTokens={tokenUsage.cacheWriteTokens}
            hint={statusHint}
            psResponse={psResponse}
            psLoading={psLoading}
            loopStatus={() => {
              const ls = getLoopStatus();
              if (!ls) return undefined;
              // Footer is one row: collapse line breaks and indentation, then cap the length. The stored prompt is unchanged.
              const oneLine = ls.prompt.replace(/\s+/g, " ");
              const shown = oneLine.length > 60 ? `${oneLine.slice(0, 59)}…` : oneLine;
              const skipped = ls.skippedCount ? ` · Skipped: ${ls.skippedCount}` : "";
              return `⟳ Loop: "${shown}" every ${ls.interval} (tick #${ls.tickCount})${skipped} · next in ${ls.nextIn}`;
            }}
            watchStatus={() => getWatchStatusLine(Date.now(), termCols)}
            workflowStatus={workflowBadge}
            sandboxBackend={`sandbox: ${getSandboxName()}`}
            permissionMode={effectivePermissionMode}
            contextPercent={contextPercent}
            workspace={workspaceLabel}
            branchName={sessionName ?? sessionId?.slice(0, 8)}
            turnStartTime={turnStartTime}
            lastTurnDurationMs={lastTurnDurationMs}
            outputSpeed={outputTokensPerSecond}
            isLoading={isLoading}
            agentLock={agentLockState ?? undefined}
            layout={config.statusBar}
          />
        </Box>
      </Box>
    </Box>
  );
}
