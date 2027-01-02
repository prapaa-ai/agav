import type { OptimizationMode, OptimizationPolicy, OptimizationState } from "../agent/optimization.js"
import type { AgavConfig } from "../config/config.js"
import type { ConversationState } from "../agent/conversation.js"
import type { LLMProvider } from "../providers/types.js"
import type { ToolRegistry } from "../tools/registry.js"
import type { SessionRecord } from "../config/history.js"
import type { ContentBlock, InvocationReason } from "../providers/types.js"
import type { DisplayMessage } from "../components/message-list.js"

/** Token accounting tracked for command-level debug output. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** Snapshot of local Lean attempt ledger stats surfaced to `/cost-efficient`. */
export type AttemptLedgerReport =
  | {
      status: "unavailable"
      reason: "worker_handoff"
    }
  | {
      status: "available"
      scope: "local_lean_session"
      summary: import("../agent/attempt-ledger.js").AttemptLedgerSummary
    }

/** Captures runtime debug details surfaced through command handlers. */
export interface DebugState {
  tokenUsage: TokenUsage
  loadedPlugins: string[]
  /** One line for each plugin file or tool that is not loaded, with the reason. */
  pluginFailures?: string[]
  mcpServers: string[]
  mcpResources: number
  mcpPrompts: number
  /** `/usage` estimates; absent when no request has been attributed. */
  usageAttribution?: import("../utils/usage-attribution.js").UsageAttribution
  /** Local Lean attempt ledger report for `/cost-efficient`; absent outside interactive sessions. */
  attemptLedger?: AttemptLedgerReport
}

/** Provides command handlers with access to app state and control hooks. */
export interface CommandContext {
  optimization?: OptimizationState
  setOptimizationMode?: (mode?: OptimizationMode | null) => OptimizationPolicy
  onOptimizationSaved?: (mode: OptimizationMode | undefined) => void
  conversation: ConversationState
  config: AgavConfig
  provider?: LLMProvider,
  /** Changes synchronously when the selected model or provider changes. */
  getModelSelectionVersion?: () => number,
  iterationsBudget?: { remaining: number, total: number },
  /**
   * Apply a model change. Returns an error message when the change is rejected
   * (e.g. the model violates the organization policy), or null on success, so a
   * command does not report a successful switch when the selection was blocked.
   */
  setModel: (model: string) => string | null
  /** Apply a provider change. Returns an error message when rejected, else null. */
  setProvider: (provider: AgavConfig["provider"]) => string | null
  /**
   * Atomically apply a provider/model pair after validating the full route,
   * including its resolved fallback. Returns an error message when rejected,
   * else null; commands must not commit or report partial changes on failure.
   */
  setModelSelection?: (provider: AgavConfig["provider"], model: string) => string | null
  setEffort: (effort: import("../config/config.js").EffortLevel) => void
  clearMessages: () => void
  /** Re-read the plan from disk so the on-screen plan panel matches it. */
  refreshPlan: () => void
  /** Open local dictation in the interactive composer; absent in headless mode. */
  startVoiceInput?: () => void
  showStatus: (text: string) => void
  /** Append an entry to the transcript without sending it to the model; absent in headless mode. */
  addDisplayMessage?: (message: DisplayMessage) => void
  saveSession: () => void
  refreshDisplay: () => void
  loadSession: (session: SessionRecord) => void
  activateSession: (id: string, name?: string) => void
  renameSession: (name: string) => void
  currentSessionId?: string
  /** Hand the current session to a background worker and return its session ID. */
  detachSession?: () => Promise<string>
  exit: () => void
  /**
   * The permission mode actually in force for the session, after a generic
   * "Always" approval widens it and the org floor clamps it. Reflects the live
   * session decision, which `config.permissionMode` does not. Absent in headless
   * mode, where `config.permissionMode` is authoritative.
   */
  getEffectivePermissionMode?: () => AgavConfig["permissionMode"]
  /**
   * Explicitly change the permission mode for the current session. The applied
   * mode is clamped to the organization floor; the returned value is the mode
   * actually in force after clamping, which may be stricter than requested.
   * Absent in headless mode, where `config.permissionMode` is authoritative.
   */
  setPermissionMode?: (mode: AgavConfig["permissionMode"]) => AgavConfig["permissionMode"]
  /** The bindings this session runs with; absent outside the interactive app. */
  keybindings?: import("../config/keybindings.js").Keybindings
  /** Whether an agent turn is currently in flight. */
  isLoading?: boolean
  /** Read live worker ownership; process-local steering cannot reach an attached worker. */
  isWorkerAttached?: () => boolean
  /** Deliver a directive to the main agent or the captured inspector target. */
  steer?: (directive: string) => Promise<void>
  /** The inspected subagent captured for this command invocation. */
  steerTargetId?: string
  getMCPAuthenticationRequired?: () => string[]
  /** Every configured MCP server with its state, from what startup already found out. */
  getMCPServerStatuses?: () => import("../mcp/manager.js").MCPServerStatus[]
  getMCPTools?: () => import("../mcp/types.js").MCPTool[]
  logoutMCPServer?: (name: string) => Promise<void>
  authenticateMCPServer?: (name: string) => Promise<void>
  /** Restart a configured MCP server from the configuration Agav started with and return its tool count. */
  reconnectMCPServer?: (name: string) => Promise<number>
  getDebugState: () => DebugState
  /**
   * Submit a prompt to the agent through the same path as scheduled runs.
   * Resolves true when the invocation was accepted, false when it was rejected.
   */
  submit: (text: string, extraBlocks?: ContentBlock[], displayText?: string, followUpMessages?: DisplayMessage[], invocationReason?: InvocationReason) => Promise<boolean>
  isLoopPending?: () => boolean
  handleSubmit: (text: string, invocationReason?: InvocationReason) => void
  toolRegistry: ToolRegistry
  addTokenUsage: (usage: TokenUsage) => void
  /** Record a `/usage` estimate for a request sent outside the agent loop. */
  addUsageAttribution?: (components: import("../utils/usage-attribution.js").UsageComponents) => void
  setRunningSkill: (name: string | null) => void
  createSkillProgressTracker?: (title: string, task: string) => (event: import("../agent/loop.js").AgentEvent) => void
  setPickerActive: (active: boolean) => void
  /**
   * Hand the terminal to a picker that writes to stdout directly, and get back
   * the function that returns it to Ink.
   *
   * Ink repaints on a throttle, so a frame committed after the picker has drawn
   * erases it by line count and leaves the screen mangled. Must be called
   * before the picker's first write, and must not be awaited in between.
   * Not needed by the React TUIs — those render inside Ink.
   */
  suspendTerminal: () => () => void
  /** Inline approval prompt for background-job actions; absent when no interactive UI can show one. */
  confirmBackgroundAction?: (
    action: import("../background-jobs/types.js").GrantAction,
    spec: Omit<import("../background-jobs/types.js").LaunchSpec, "requestId" | "createdAt">,
    subject?: import("../background-jobs/types.js").ConfirmSubject,
    signal?: AbortSignal,
  ) => Promise<boolean>
  /**
   * Per-invocation consent for a background workflow run (capabilities plus an env-var checklist).
   * Resolves the selected env NAMES, or undefined when denied; absent when no interactive UI can show it.
   */
  requestWorkflowConsent?: (request: import("../workflows/consent-prompt.js").ConsentRequest) => Promise<string[] | undefined>
  showResourceTUI?: (kind: import("../resources/types.js").ResourceKind, onDone: () => void, marketplace?: boolean) => void
  showAgentsTUI: (onDone: () => void) => void
  showSkillsTUI: (onDone: () => void) => void
  /** Pick a session permission mode; undefined means cancelled. Interactive only. */
  showPermissionPicker?: (onDone: (mode?: AgavConfig["permissionMode"]) => void) => void
  /** Pick a reasoning effort level; undefined means cancelled. Interactive only. */
  showEffortPicker?: (onDone: (effort?: AgavConfig["effort"]) => void) => void
  /** Open the /customize overlay; only the interactive app supplies this. */
  showCustomizeTUI?: (onDone: () => void) => void
  /**
   * Open the consumer account sign-in wizard (/login). Resolves when the wizard
   * closes: `cancelled` when the user backed out, otherwise the final
   * success/error message to show in the transcript. Only the interactive app
   * supplies this; absent in headless mode.
   */
  showLoginTUI?: (onDone: (result: { cancelled: boolean; message?: string }) => void, accountService: string) => void
}

/** Represents the result of executing a slash command. */
export type CommandResult =
  | {
      type: "message";
      text: string;
      /**
       * Render the text verbatim, skipping terminal path collapsing. Set by
       * commands like /status whose output intentionally shows the absolute
       * working directory, which would otherwise be rewritten to ".".
       */
      preservePaths?: boolean;
      /**
       * Never render the text as Markdown, however long it is. Set by listings of
       * user data, such as /history list, whose IDs and titles must appear exactly
       * as stored (an ID like `notes*draft*2024` would otherwise lose its `*`s).
       */
      plainText?: boolean;
    }
  | { type: "clear" }
  | { type: "exit" }
  | { type: "none" }
  | { type: "submit"; text: string }
  | { type: "agent_invoke"; agentName: string; query: string }
  | { type: "skill_invoke"; skillName: string; arguments: string }

/** Defines the metadata and executor for a slash command. */
export interface SlashCommand {
  name: string
  description: string
  usage?: string
  /**
   * Short inline hint for the command's arguments, shown as dimmed ghost text
   * after the command name in the composer once the command is the active
   * suggestion (e.g. "<title>" for /name). Purely cosmetic guidance; keep it to
   * a single compact token/placeholder, not full usage prose (that's `usage`).
   */
  argumentHint?: string
  /**
   * Run this command immediately when it is chosen from the suggestion dropdown
   * (Tab/Enter) instead of completing to `/name ` and waiting for more input.
   * Only set it on commands whose bare, no-argument invocation is the intended
   * action (e.g. /customize, /status, /clear). Commands that accept arguments
   * must leave this unset so the user can still type them.
   */
  autoSubmit?: boolean
  /**
   * Fixed values the first argument accepts (levels, modes, subcommand names).
   * The composer offers them for completion after `/name `; choosing one fills
   * it in without running the command. Other text is left as typed.
   */
  argumentChoices?: readonly string[]
  execute(args: string, context: CommandContext): Promise<CommandResult>
}
