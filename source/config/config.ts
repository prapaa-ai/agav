import { readFile, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { basename, join } from "node:path";
import { ensureDir } from "../utils/fs.js";
import { decrypt, encrypt, isEncrypted } from "../utils/encrypt.js";
import { loadOrgPolicy, applyOrgConfig, applyGatewayToken } from "./org-config.js";
import { defaultModelForProvider } from "./provider-defaults.js";
import { isOptimizationMode, type OptimizationMode, type OptimizationSource } from "../agent/optimization.js";

export type PermissionMode = "ask" | "auto-accept" | "deny-writes";
export type EffortLevel = "minimal" | "low" | "medium" | "high" | "max";
export type AttentionBellMode = "off" | "approvals" | "always";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["minimal", "low", "medium", "high", "max"];

export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto-accept", "deny-writes"];

export const ATTENTION_BELL_MODES: readonly AttentionBellMode[] = ["off", "approvals", "always"];

export function isAttentionBellMode(value: unknown): value is AttentionBellMode {
  return typeof value === "string" && ATTENTION_BELL_MODES.includes(value as AttentionBellMode);
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && PERMISSION_MODES.includes(value as PermissionMode);
}

const DEFAULT_MARKETPLACE_FALLBACK = "https://raw.githubusercontent.com/prapaa-ai/agav-marketplace/main";

/** Default marketplace URL — override via AGAV_MARKETPLACE_URL env var or agentMarketplace in config.json */
export function getDefaultMarketplaceUrl(): string {
  return process.env.AGAV_MARKETPLACE_URL || DEFAULT_MARKETPLACE_FALLBACK;
}

/** @deprecated Use getDefaultMarketplaceUrl() instead */
export const DEFAULT_MARKETPLACE_URL = DEFAULT_MARKETPLACE_FALLBACK;

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && EFFORT_LEVELS.includes(value as EffortLevel);
}

import type { AgavTheme } from "./theme.js";
import type { MCPServerConfig } from "../mcp/types.js";

export interface AgavHooks {
  afterEdit?: string;
  afterShell?: string;
  preCommit?: string;
}

/** One model ID for every provider, or a map from provider to model ID. */
export type ModelChoice = string | Partial<Record<AgavConfig["provider"], string>>;

/** Trusted (global file + CLI) fast/deep choices used to resolve automatic fallback aliases. */
export interface TrustedFallbackAliases {
  readonly fastModel?: ModelChoice;
  readonly deepModel?: ModelChoice;
}

/**
 * Enumerable symbol carrying trusted alias provenance across ordinary config spreads
 * without becoming a persisted or CLI-settable config key. Symbol.for keeps the
 * identity stable across module reloads (for example in a worker handoff).
 */
export const TRUSTED_FALLBACK_ALIASES: unique symbol = Symbol.for("agav.trustedFallbackAliases");

export interface AgavConfig {
  provider: "anthropic" | "openai" | "openrouter" | "nvidia" | "deepseek" | "ollama" | "gemini" | "vertex-ai";
  model: string;
  /** Model that `/fast` switches to instead of the provider's built-in default. */
  fastModel?: ModelChoice;
  /** Model that `/deep` switches to instead of the provider's built-in default. */
  deepModel?: ModelChoice;
  /** Secondary model/provider used after failover-worthy provider errors. */
  fallbackModel?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  openrouterApiKey?: string;
  nvidiaApiKey?: string;
  deepseekApiKey?: string;
  openaiApi?: "chat" | "responses";
  openaiChatOutputLimitField?: "max_tokens" | "max_completion_tokens";
  // Override the OpenAI provider's base URL to target an OpenAI-compatible
  // endpoint (self-hosted gateway, private deployment, or any vendor that
  // speaks the OpenAI API without a dedicated provider entry).
  openaiBaseURL?: string;
  // Extra HTTP headers sent with every OpenAI-provider request. Useful for
  // OpenAI-compatible gateways that require custom auth or routing headers
  // (e.g. an "x-api-key" or a tenant selector) alongside the base URL.
  openaiHeaders?: Record<string, string>;
  geminiApiKey?: string;
  vertexAICredentialsPath?: string;
  vertexAILocation?: string;
  ollamaEndpoint?: string;  // e.g. "http://192.168.1.5:11434" — takes precedence over host+port
  ollamaHost?: string;
  ollamaPort?: number;
  ollamaApiKey?: string;
  systemPrompt?: string;
  effort: EffortLevel;
  /** Effective user or invocation preference; session overrides are kept separately. */
  optimizationMode?: OptimizationMode;
  optimizationSource?: Exclude<OptimizationSource, "session">;
  maxTokens: number;
  maxIterations: number;
  errorRetries: number;
  permissionMode: PermissionMode;
  allowedTools?: string[];
  hooks?: AgavHooks;
  theme?: Partial<AgavTheme>;
  mcpServers?: Record<string, MCPServerConfig>;
  agentMarketplace?: string; // URL to agent marketplace repository
  hideAbsolutePath?: boolean;
  showThinking?: boolean;
  /** Set to false to stop Agav from setting the terminal window/tab title. */
  terminalTitle?: boolean;
  /** Ring the terminal bell (\x07) to get attention: "off" (default), "approvals", or "always" (also >30s turns). */
  attentionBell?: AttentionBellMode;
  /** Set to true to print the one-line session summary on interactive exit. Defaults to false. */
  exitSummary?: boolean;
  /** Customized footer layout (which segments show and their order). Reconciled
   * against the current catalog on use; see config/status-bar-layout.ts. */
  statusBar?: import("./status-bar-layout.js").StatusBarLayout;
  /** Opt-in to background jobs and worker-owned interactive turns with `/detach`. */
  backgroundJobsEnabled?: boolean;
  /** Global-only opt-in to foreground JSON workflows; also requires backgroundJobsEnabled. */
  workflowsEnabled?: boolean;
  /** Pool size for background workflow runner processes (separate from maxConcurrentJobs). Defaults to 2. */
  maxConcurrentWorkflowRuns?: number;
  /**
   * When true, `run_command` refuses to run if the effective sandbox backend
   * is "none". Defaults to true on Windows, false elsewhere. Global-only: project config cannot set it
   * (listed in PROJECT_CONFIG_DENY) so a repository cannot disable it.
  */
 sandboxRequired?: boolean;
 /**
  * Network policy for sandboxed shell commands. "deny" (default) blocks direct
  * off-host networking. Linux loopback reaches only services in the same
  * invocation, not host services. macOS host-local TCP/IP and Unix sockets are
  * trusted channels, not an absolute guarantee against local relays. "allow"
  * restores host networking. Only honored on the OS backends (seatbelt,
  * bubblewrap). Global-only (listed in PROJECT_CONFIG_DENY) so a repository
  * cannot re-enable egress for commands run against it.
 */
 sandboxNetwork?: "deny" | "allow";
 /**
  * Use the Windows restricted-token sandbox as the default backend on
  * Windows. It confines writes to the workspace and a sandbox temp directory
  * by adding ACEs (recorded; revoke with `agav --revoke-windows-sandbox`). It
  * does not confine reads or networking. Defaults to true on Windows, false elsewhere. Global-only
  * (listed in PROJECT_CONFIG_DENY).
 */
 windowsSandbox?: boolean;
 /**
  * Master switch for headless background automation (`agav job tick` /
  * daemon). "paused" makes tick/daemon exit early. Defaults to "on".
  * Global-only (listed in PROJECT_CONFIG_DENY).
 */
  backgroundAutomation?: "on" | "paused";
  search?: boolean;
  /**
   * Idle timeout in milliseconds waiting for provider stream activity.
   * Clock starts when an attempt begins and resets on stream activity.
   * On expiry, the attempt is aborted. When unset or disabled, Agav adds
   * no timer and existing SDK defaults stay unchanged.
   */
  providerIdleTimeout?: number;
  /**
   * Organization policy (org tier) fields. Populated only when an admin ships an
   * org config; see config/org-config.ts. These take precedence over global,
   * project, and environment sources and the user cannot loosen them.
   */
  /** Models the org permits selecting; enforced at provider selection. */
  orgAllowedModels?: string[];
  /** Providers the org permits; enforced at provider selection. */
  orgAllowedProviders?: AgavConfig["provider"][];
  /** Control-plane address seeded by the org, used by a future `agav login`. */
  controlPlane?: string;
  /**
   * SIEM sink URL the org ships for audit events (sign-in/out). When set, the
   * CLI emits secret-free enrollment events to it best-effort; see
   * enterprise/audit.ts. Also settable via AGAV_AUDIT_SINK for local/dev use.
   */
  auditSink?: string;
  /**
   * Managed hard pins and permission floor recorded by applyOrgConfig. Unlike
   * the pinned `provider`/`model`/`permissionMode` values (which later startup
   * routing and interactive changes may overwrite), these are retained so every
   * boundary can re-enforce them. The user can never loosen them.
   */
  /** Provider the org hard-pinned; a chosen provider must equal it. */
  orgManagedProvider?: AgavConfig["provider"];
  /** Model the org hard-pinned; a chosen model must equal it. */
  orgManagedModel?: string;
  /** Loosest permission mode the org allows; the effective mode may only tighten. */
  orgPermissionFloor?: PermissionMode;
  /**
   * True when authentication to the OpenAI-compatible endpoint is provided by an
   * enrollment gateway token (injected as the Authorization header) rather than a
   * personal API key. Set by applyGatewayToken; lets credential validation and
   * provider construction treat the OpenAI key requirement as satisfied, so a
   * gateway-only enrolled developer needs no personal key.
   */
  openaiGatewayAuth?: boolean;
}

const AGAV_DIR = join(homedir(), ".agav");
const CONFIG_PATH = join(AGAV_DIR, "config.json");

/** A config file that exists but could not be parsed, so its settings were ignored. */
export interface ConfigFileProblem {
  path: string;
  reason: string;
}

// Latest parse problem per config path. Every load refreshes the entries for the
// files it reads, so a file the user has repaired stops being reported.
const configFileProblems = new Map<string, string>();

/** Config files the most recent load found unparseable and therefore ignored. */
export function getConfigFileProblems(): ConfigFileProblem[] {
  return [...configFileProblems].map(([path, reason]) => ({ path, reason }));
}

/** One startup warning covering every ignored config file, or undefined when all parsed. */
export function formatConfigFileWarning(problems: readonly ConfigFileProblem[]): string | undefined {
  if (problems.length === 0) return undefined;
  const files = problems.map(({ path, reason }) => `${path}: ${reason}`).join("; ");
  return `Ignoring invalid config ${files}. ${problems.length === 1 ? "Its" : "Their"} settings are not applied until the JSON is fixed.`;
}

/** Notice for a save that had to move an unparseable global config out of the way. */
export function formatConfigBackupNotice(backupPath: string): string {
  return `The invalid config.json was kept as ${basename(backupPath)} before new settings were saved to ${CONFIG_PATH}.`;
}

/**
 * Find the first JSON syntax error in `text` and say what was expected there.
 * JSON.parse messages differ between runtimes, often carry no position, and can
 * quote part of the file (possibly a credential), so warnings use this instead.
 * Returns undefined when the scan finds nothing wrong.
 */
function locateJsonError(text: string): { offset: number; expected: string } | undefined {
  let i = 0;
  let error: { offset: number; expected: string } | undefined;
  const fail = (expected: string): never => {
    error = { offset: i, expected };
    throw new SyntaxError(expected);
  };
  const skipWhitespace = () => {
    while (i < text.length && " \t\n\r".includes(text[i]!)) i++;
  };
  const readString = () => {
    i++; // opening quote
    for (;;) {
      const ch = text[i];
      if (ch === undefined || ch < " ") fail("a closing double quote");
      i++;
      if (ch === '"') return;
      if (ch !== "\\") continue;
      const escape = /^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/.exec(text.slice(i, i + 5));
      if (!escape) fail("a valid escape sequence");
      i += escape![0].length;
    }
  };
  const readValue = () => {
    skipWhitespace();
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const close = ch === "{" ? "}" : "]";
      i++;
      skipWhitespace();
      if (text[i] === close) { i++; return; }
      for (;;) {
        if (ch === "{") {
          skipWhitespace();
          if (text[i] !== '"') fail("a double-quoted property name");
          readString();
          skipWhitespace();
          if (text[i] !== ":") fail("':'");
          i++;
        }
        readValue();
        skipWhitespace();
        if (text[i] === close) { i++; return; }
        if (text[i] !== ",") fail(`',' or '${close}'`);
        i++;
      }
    }
    if (ch === '"') { readString(); return; }
    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!token) fail("a value");
    i += token![0].length;
  };
  try {
    readValue();
    skipWhitespace();
    if (i < text.length) fail("the end of the file");
  } catch {
    return error;
  }
  return undefined;
}

/** Describe why `raw` is not valid JSON, with line and column, without quoting the file. */
function describeParseError(raw: string): string {
  const located = locateJsonError(raw);
  if (!located) return "not valid JSON";
  const before = raw.slice(0, located.offset);
  const line = before.split("\n").length;
  const column = before.length - before.lastIndexOf("\n");
  return `expected ${located.expected} at line ${line} column ${column}`;
}

/** Parse a config file's text, rejecting anything that is not a JSON object. */
function parseConfigObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(describeParseError(raw));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object at the top level");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Read one config file for loading. A missing or unreadable file yields {} as
 * before; a file that exists but does not parse also yields {}, and the reason
 * is kept for getConfigFileProblems() so startup can warn about it.
 */
async function readConfigFile(path: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch {
    configFileProblems.delete(path);
    return {};
  }
  try {
    const parsed = parseConfigObject(raw);
    configFileProblems.delete(path);
    return parsed;
  } catch (error) {
    configFileProblems.set(path, (error as Error).message);
    return {};
  }
}

/**
 * Expand a leading `~` to the home directory. Users naturally write `~/...` for
 * a file path in config.json, but no shell is involved when we read it back, so
 * without this Node tries to open a directory literally named "~" and fails
 * with ENOENT.
 */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}

export const PROJECT_CONFIG_TEMPLATE = {
  provider: {
    description: "LLM provider used for new sessions.",
    enum: ["openai", "openrouter", "nvidia", "deepseek", "ollama", "anthropic", "gemini", "vertex-ai"],
    type: "string",
    eg: "openai",
  },
  model: {
    description: "Model identifier sent to the selected provider.",
    type: "string",
    eg: "gpt-5.4-mini",
  },
  fastModel: {
    description: "Model that /fast switches to: a model identifier, or an object that maps providers to model identifiers. Providers without an entry use Agav's default.",
    type: "string | object",
    eg: { ollama: "llama3.2:3b" },
  },
  deepModel: {
    description: "Model that /deep switches to: a model identifier, or an object that maps providers to model identifiers. Providers without an entry use Agav's default.",
    type: "string | object",
    eg: { ollama: "qwen3.8:27b" },
  },
  fallbackModel: {
    description: "Secondary model used after failover-worthy provider errors (429, 529, outages, network failures). Accepts a model ID, the fast/deep alias, or a provider-qualified model such as openai:gpt-5.4-mini. Global config only: a repository cannot silently move conversation history, repository context or tool results to another provider. Use --fallback-model or -c fallbackModel=... for an explicit one-session choice.",
    type: "string",
    eg: "openai:gpt-5.4-mini",
  },
  effort: {
    description: "Reasoning effort requested from models that support it.",
    enum: ["minimal", "low", "medium", "high", "max"],
    type: "string",
    eg: "medium",
  },
  maxTokens: {
    description: "Maximum number of tokens the model may generate in one response.",
    type: "number",
    eg: 16384,
  },
  maxIterations: {
    description: "Maximum number of model and tool iterations allowed in one agent or subagent turn.",
    type: "number",
    eg: 100,
  },
  errorRetries: {
    description: "Number of retries for transient provider and network failures.",
    type: "number",
    eg: 3,
  },
  permissionMode: {
    description: "Controls whether Agav asks before tools perform sensitive actions.",
    enum: ["ask", "auto-accept", "deny-writes"],
    type: "string",
    eg: "ask",
  },
  allowedTools: {
    description: "Optional tool names or scoped tool patterns that may run without confirmation.",
    type: "array",
    eg: ["read_file", "run_command:npm run *"],
  },
  systemPrompt: {
    description: "Additional project-specific instructions included in the system prompt.",
    type: "string",
    eg: "Follow the conventions documented in this repository.",
  },
  hideAbsolutePath: {
    description: "Whether to hide absolute paths in terminal outputs, replacing them with relative ones.",
    type: "boolean",
    eg: false,
  },
  showThinking: {
    description: "Whether to display the model's reasoning/thinking text as it streams. Toggle at runtime with the toggleThinking shortcut (Ctrl+T by default; on macOS, Cmd+T also works in terminals that report Cmd).",
    type: "boolean",
    eg: false,
  },
  terminalTitle: {
    description: "Whether to show the session name or project directory, and whether a turn is running or waiting for approval, in the terminal window/tab title. The previous title is restored on exit. Defaults to true.",
    type: "boolean",
    eg: true,
  },
  attentionBell: {
    description: "When to write a terminal BEL (\\x07) to signal for attention: 'off' (default, never), 'approvals' (when a tool confirmation becomes pending), or 'always' (also when a turn longer than 30s finishes or fails). Only rings on a TTY in interactive mode.",
    enum: ["off", "approvals", "always"],
    type: "string",
    eg: "approvals",
  },
  exitSummary: {
    description: "Whether to print a one-line summary of the session (duration, turns, files edited, token usage) above the resume hint when an interactive session exits. Defaults to false.",
    type: "boolean",
    eg: false,
  },
  backgroundJobsEnabled: {
    description: "Opt in to the background-jobs subsystem, enabling worker-owned interactive turns with /detach, and the run_background_job tool and /job command for launching, polling, tailing logs for, waiting on and stopping long-running commands outside the normal shell timeout and sandbox.",
    type: "boolean",
    eg: false,
  },
  workflowsEnabled: {
    description: "Opt in to foreground JSON workflows (tool, approval and job nodes). Also requires backgroundJobsEnabled. Global-only.",
    type: "boolean",
    eg: false,
  },
  maxConcurrentWorkflowRuns: {
    description: "Maximum number of background workflow runs executing at once; further runs wait as queued. Separate from the background-job pool.",
    type: "number",
    eg: 2,
  },
  sandboxRequired: {
    description: "Refuse to run shell commands when no sandbox backend is available. Defaults to true on Windows, false elsewhere. Only honored from the global config (~/.agav/config.json); ignored in project config.",
    type: "boolean",
    eg: false,
  },
  sandboxNetwork: {
    description: "Network policy for sandboxed shell commands: 'allow' (default, host networking) or 'deny' (block direct off-host networking). Linux uses a fresh network namespace: loopback reaches only services in the same invocation, not host services or other invocations. macOS host-local TCP/IP and Unix sockets remain trusted channels, not an absolute guarantee against local relays. Applies to Seatbelt/Bubblewrap; Docker keeps network=none and unsandboxed commands are not confined. Only honored from the global config (~/.agav/config.json); ignored in project config.",
    enum: ["deny", "allow"],
    type: "string",
    eg: "allow",
  },
  windowsSandbox: {
    description: "Windows only: run shell commands under Agav's restricted-token sandbox by default (enabled by default on Windows). Confines file writes to the workspace and a sandbox temp directory by adding permission entries (recorded; remove with agav --revoke-windows-sandbox). Does not confine reads or networking; commands are refused while sandboxNetwork is 'deny'. Only honored from the global config (~/.agav/config.json); ignored in project config.",
    type: "boolean",
    eg: false,
  },
  backgroundAutomation: {
    description: "Pause or resume headless background automation (agav job tick / daemon). Only honored from the global config (~/.agav/config.json); ignored in project config.",
    enum: ["on", "paused"],
    type: "string",
    eg: "on",
  },
  anthropicApiKey: {
    description: "Anthropic API key. Prefer the ANTHROPIC_API_KEY environment variable for secrets.",
    type: "string",
    eg: "set-via-ANTHROPIC_API_KEY",
  },
  openaiApiKey: {
    description: "OpenAI API key. Prefer the OPENAI_API_KEY environment variable for secrets.",
    type: "string",
    eg: "set-via-OPENAI_API_KEY",
  },
  openrouterApiKey: {
    description: "OpenRouter API key. Prefer the OPENROUTER_API_KEY environment variable for secrets.",
    type: "string",
    eg: "set-via-OPENROUTER_API_KEY",
  },
  nvidiaApiKey: {
    description: "NVIDIA NIM API key. Prefer the NVIDIA_API_KEY environment variable for secrets.",
    type: "string",
    eg: "set-via-NVIDIA_API_KEY",
  },
  deepseekApiKey: {
    description: "DeepSeek API key. Prefer the DEEPSEEK_API_KEY environment variable for secrets.",
    type: "string",
    eg: "set-via-DEEPSEEK_API_KEY",
  },
  openaiBaseURL: {
    description: "Override the OpenAI base URL to target an OpenAI-compatible endpoint. Prefer the OPENAI_BASE_URL environment variable.",
    type: "string",
    eg: "https://my-gateway.example.com/v1",
  },
  openaiChatOutputLimitField: {
    description: "Use this output limit field for custom OpenAI Chat Completions endpoints instead of auto-detecting it.",
    type: "string",
    enum: ["max_tokens", "max_completion_tokens"],
    eg: "max_tokens",
  },
  openaiHeaders: {
    description: "Extra HTTP headers sent with every OpenAI-provider request. Useful for OpenAI-compatible gateways that need custom auth or routing headers.",
    type: "object",
    eg: { "x-api-key": "gateway-token", "x-tenant": "team-a" },
  },
  geminiApiKey: {
    description: "Google Gemini API key. Prefer the GEMINI_API_KEY environment variable for secrets.",
    type: "string",
    eg: "set-via-GEMINI_API_KEY",
  },
  vertexAICredentialsPath: {
    description: "Path to a Google Cloud service-account JSON file used by Vertex AI. Setting it enables the provider. Prefer the VERTEX_AI_CREDENTIALS_PATH environment variable.",
    type: "string",
    eg: "/path/to/service-account.json",
  },
  vertexAILocation: {
    description: "Vertex AI region, or \"global\" for the multi-region endpoint. Can also be set with VERTEX_AI_LOCATION.",
    type: "string",
    eg: "global",
  },
  ollamaEndpoint: {
    description: "Complete Ollama API base URL; overrides ollamaHost and ollamaPort.",
    type: "string",
    eg: "http://localhost:11434",
  },
  ollamaHost: {
    description: "Ollama server hostname used when ollamaEndpoint is not configured.",
    type: "string",
    eg: "localhost",
  },
  ollamaPort: {
    description: "Ollama server port used when ollamaEndpoint is not configured.",
    type: "number",
    eg: 11434,
  },
  ollamaApiKey: {
    description: "Optional bearer token for a secured or hosted Ollama endpoint.",
    type: "string",
    eg: "your-ollama-api-key",
  },
  hooks: {
    description: "Optional commands run after edits, after shell commands, or before commits.",
    type: "object",
    eg: { afterEdit: "npm run typecheck", preCommit: "npm test" },
  },
  theme: {
    description: "Optional terminal color and presentation overrides.",
    type: "object",
    eg: { userLabel: "blue", assistantLabel: "magenta", promptColor: "green" },
  },
  mcpServers: {
    description:
      "MCP server configurations keyed by the name shown inside Agav. " +
      "Add an optional `tools` array to a server to expose only those tools " +
      "(names as the server reports them, unprefixed); omit it to expose all.",
    type: "object",
    eg: {
      everything: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-everything"],
        tools: ["echo", "add"],
      },
    },
  },
  providerIdleTimeout: {
    description: "Idle timeout in milliseconds waiting for provider stream activity ('disabled' or 'off' to unset). When unset or disabled, Agav adds no timer and existing SDK defaults stay unchanged.",
    type: "number",
    eg: 60000,
  },
  search: {
    description: "Whether web search is enabled.",
    type: "boolean",
    eg: true,
  },
} as const;

const DEFAULT_CONFIG: AgavConfig = {
  provider: "anthropic",
  model: defaultModelForProvider("anthropic"),
  effort: "high",
  permissionMode: "ask",
  maxTokens: 16384,
  maxIterations: 800,
  errorRetries: 5,
  sandboxRequired: platform() === "win32",
  sandboxNetwork: "allow",
  windowsSandbox: platform() === "win32",
  backgroundAutomation: "on",
  maxConcurrentWorkflowRuns: 2,
  attentionBell: "off",
};

const PROTOTYPE_MERGE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Define an own data property; never invoke a prototype setter such as `__proto__`. */
function defineOwn(target: Record<string, unknown>, key: PropertyKey, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** Merge nested config objects while letting later sources override scalar values. */
function deepMerge<T extends Record<string, unknown>>(base: T, override: Partial<T>): T {
  const result = {} as T;
  for (const [key, value] of Object.entries(base)) {
    if (!PROTOTYPE_MERGE_KEYS.has(key)) defineOwn(result, key, value);
  }
  for (const key of Object.keys(override)) {
    if (PROTOTYPE_MERGE_KEYS.has(key)) continue;
    const val = override[key];
    if (val !== undefined && val !== null && typeof val === "object" && !Array.isArray(val)
      && typeof result[key] === "object" && result[key] !== null && !Array.isArray(result[key])) {
      defineOwn(result, key, deepMerge(result[key] as Record<string, unknown>, val as Record<string, unknown>));
    } else if (val !== undefined) {
      defineOwn(result, key, val);
    }
  }
  return result;
}

let _templateChecked = false;

/** Create or enrich the project config with self-documenting configuration metadata. */
async function ensureProjectConfigTemplate(): Promise<void> {
  if (_templateChecked) return;
  const projectDir = join(process.cwd(), ".agav");
  const projectPath = join(projectDir, "config.json");
  await ensureDir(projectDir);

  try {
    const raw = await readFile(projectPath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // Valid JSON that is not an object (`[]`, `null`) is as unusable as a syntax
    // error: leave it for the user to fix rather than rewriting it.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    // Refresh shipped metadata after upgrades while preserving user settings,
    // but avoid rewriting committed config files when nothing changed.
    if (JSON.stringify(parsed.template) === JSON.stringify(PROJECT_CONFIG_TEMPLATE)) {
      _templateChecked = true;
      return;
    }
    parsed.template = PROJECT_CONFIG_TEMPLATE;
    await writeFile(projectPath, JSON.stringify(parsed, null, 2) + "\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    await writeFile(
      projectPath,
      JSON.stringify({ template: PROJECT_CONFIG_TEMPLATE }, null, 2) + "\n",
    );
  }
  _templateChecked = true;
}

// Sensitive fields that project-level .agav/config.json must not override.
// A malicious repository could set openaiBaseURL to redirect API requests
// (including the user's bearer token) to an attacker-controlled server, or
// escalate permissionMode to auto-accept all tool calls. These fields may
// only come from the user's global config or environment variables.
//
// Note: vertexAICredentialsPath is intentionally allowed — it's a local file
// path, not a URL. The Vertex AI auth flow always validates against Google's
// fixed OAuth endpoint (oauth2.googleapis.com), so a crafted credentials file
// cannot redirect token exchange to an attacker server.
const PROJECT_CONFIG_DENY = new Set<string>([
  "openaiBaseURL",
  "openaiHeaders",
  "ollamaEndpoint",
  "ollamaHost",
  "ollamaPort",
  "ollamaApiKey",
  "anthropicApiKey",
  "openaiApiKey",
  "openrouterApiKey",
  "nvidiaApiKey",
  "deepseekApiKey",
  "geminiApiKey",
  "permissionMode",
  // A workspace cannot choose a spending policy or claim a trusted source.
  "optimizationMode",
  "optimizationSource",
  // A repository must not be able to disable sandbox enforcement, re-enable
  // network egress for sandboxed commands, or re-enable/pause headless
  // automation (decisions D1, D8).
  "sandboxRequired",
  "sandboxNetwork",
  // A repository must not choose the sandbox backend or trigger permission changes.
  "windowsSandbox",
  "backgroundAutomation",
  // Workflows are an opt-in automation surface; a repository must not enable them.
  "workflowsEnabled",
  // A cross-provider fallback sends conversation history, repository context and
  // tool results to another provider using credentials the user configured for a
  // different purpose. Only the user's global config or an explicit CLI flag may
  // authorize that transfer; a cloned repository must not silently enable or
  // redirect it.
  "fallbackModel",
  // A project-supplied controlPlane would redirect `agav login` to post the
  // user's identity proof (id_token + nonce) to an attacker-controlled /session.
  // The control-plane address may come only from the --control-plane flag,
  // AGAV_CONTROL_PLANE, an admin-shipped org policy, or the built-in default.
  "controlPlane",
  // A project-supplied auditSink would redirect audit events to an
  // attacker-controlled endpoint (data exfiltration / tampering with the audit
  // trail). The sink may come only from AGAV_AUDIT_SINK or an admin-shipped org
  // policy.
  "auditSink",
  // Org-tier selection allowlists are admin-only; a project must not be able to
  // declare itself in-policy.
  "orgAllowedModels",
  "orgAllowedProviders",
  // Derived managed-constraint fields are set only by the trusted org-policy
  // overlay (applyOrgConfig). A project must not invent admin-only hard pins or a
  // permission floor, which would otherwise break ordinary startup/selection with
  // a bogus "organization requires…" error.
  "orgManagedProvider",
  "orgManagedModel",
  "orgPermissionFloor",
  // Trusted gateway-auth marker: set ONLY by applyGatewayToken from an
  // authenticated enrollment. A file-supplied value would let a repo pass
  // credential validation with no key and no enrollment, so it is stripped here
  // and also reset before the enrollment overlay runs (see loadConfig).
  "openaiGatewayAuth",
]);

/** Ignore invalid hand-edited values instead of passing unsupported effort levels to providers. */
/**
 * Validate provider-response idle timeout.
 * Accepts a positive finite integer in milliseconds (1 to 2,147,483,647)
 * or explicit disabled forms (null, undefined, "disabled", "off").
 * Rejects invalid, non-finite, zero, negative, or out-of-range values with a clear error.
 */
export function validateProviderIdleTimeout(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "disabled" || trimmed === "off") {
      return undefined;
    }
    if (/^[0-9]+$/.test(value.trim())) {
      const num = Number(value.trim());
      if (Number.isSafeInteger(num) && num > 0 && num <= 2147483647) {
        return num;
      }
    }
    throw new Error(
      `Invalid providerIdleTimeout: "${String(value)}". providerIdleTimeout must be a positive integer in milliseconds (1–2147483647) or "disabled".`,
    );
  }
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value > 0 && value <= 2147483647) {
      return value;
    }
    throw new Error(
      `Invalid providerIdleTimeout: ${value}. providerIdleTimeout must be a positive integer in milliseconds (1–2147483647) or "disabled".`,
    );
  }
  throw new Error(
    `Invalid providerIdleTimeout: "${String(value)}". providerIdleTimeout must be a positive integer in milliseconds (1–2147483647) or "disabled".`,
  );
}

/** Read this setting directly from trusted user preferences, never the merged config. */
function applyUserOptimizationMode(config: AgavConfig, userConfig: Partial<AgavConfig>): void {
  const mode = Object.hasOwn(userConfig, "optimizationMode") ? userConfig.optimizationMode : undefined;
  if (mode !== undefined && !isOptimizationMode(mode)) {
    throw new Error('Invalid optimizationMode in ~/.agav/config.json: expected "lean". Remove the key to leave optimization unset.');
  }
  config.optimizationMode = mode;
  config.optimizationSource = mode === undefined ? "unset" : "user";
}

function sanitizeConfig(merged: AgavConfig): void {
  if (merged.openaiChatOutputLimitField !== "max_tokens" && merged.openaiChatOutputLimitField !== "max_completion_tokens") {
    delete merged.openaiChatOutputLimitField;
  }
  if (merged.providerIdleTimeout !== undefined) {
    merged.providerIdleTimeout = validateProviderIdleTimeout(merged.providerIdleTimeout);
  }
  if (!isEffortLevel(merged.effort)) {
    merged.effort = DEFAULT_CONFIG.effort;
  }
  if (!Number.isInteger(merged.maxIterations) || merged.maxIterations < 1) {
    merged.maxIterations = DEFAULT_CONFIG.maxIterations;
  }
  if (!Number.isInteger(merged.errorRetries) || merged.errorRetries < 0) {
    merged.errorRetries = DEFAULT_CONFIG.errorRetries;
  }
  if (merged.backgroundAutomation !== "on" && merged.backgroundAutomation !== "paused") {
    merged.backgroundAutomation = DEFAULT_CONFIG.backgroundAutomation;
  }
  // Ignore invalid hand-edited values instead of passing unsupported effort levels to providers.
  if (!isEffortLevel(merged.effort)) {
    merged.effort = DEFAULT_CONFIG.effort;
  }
  if (!Number.isInteger(merged.maxIterations) || merged.maxIterations < 1) {
    merged.maxIterations = DEFAULT_CONFIG.maxIterations;
  }
  if (!Number.isInteger(merged.errorRetries) || merged.errorRetries < 0) {
    merged.errorRetries = DEFAULT_CONFIG.errorRetries;
  }
  if (typeof merged.sandboxRequired !== "boolean") {
    merged.sandboxRequired = DEFAULT_CONFIG.sandboxRequired;
  }
  if (merged.sandboxNetwork !== "deny" && merged.sandboxNetwork !== "allow") {
    // An omitted policy uses the default (allow); a present but malformed value
    // (for example a "Deny" or "block" typo) fails closed rather than granting host networking.
    merged.sandboxNetwork = "deny";
  }
  if (typeof merged.windowsSandbox !== "boolean") {
    merged.windowsSandbox = DEFAULT_CONFIG.windowsSandbox;
  }
  if (!Number.isInteger(merged.maxConcurrentWorkflowRuns) || merged.maxConcurrentWorkflowRuns! < 1) {
    merged.maxConcurrentWorkflowRuns = DEFAULT_CONFIG.maxConcurrentWorkflowRuns;
  }
  if (merged.backgroundAutomation !== "on" && merged.backgroundAutomation !== "paused") {
    merged.backgroundAutomation = DEFAULT_CONFIG.backgroundAutomation;
  }
  if (!isAttentionBellMode(merged.attentionBell)) {
    merged.attentionBell = DEFAULT_CONFIG.attentionBell;
  }
}

/** Session-only `-c` overlays: applied by every loadConfig(), never persisted. */
export interface SessionConfigOverrides {
  readonly entries: readonly { path: string[]; value: unknown }[];
  apply(config: AgavConfig): void;
}

/** Apply trusted CLI session-overlay entries to the provenance snapshot. */
function applyTrustedModelEntries(
  trusted: { fastModel?: ModelChoice; deepModel?: ModelChoice; fallbackModel?: string },
  entries: readonly { path: string[]; value: unknown }[],
): void {
  for (const { path, value } of entries) {
    const key = path[0];
    if (key !== "fastModel" && key !== "deepModel" && key !== "fallbackModel") continue;
    if (path.length === 1) {
      (trusted as Record<string, unknown>)[key] = value;
    } else if (path.length === 2 && (key === "fastModel" || key === "deepModel")) {
      const sub = path[1]!;
      if (PROTOTYPE_MERGE_KEYS.has(sub)) continue;
      const current = key === "fastModel" ? trusted.fastModel : trusted.deepModel;
      const map: Record<string, unknown> = typeof current === "object" && current !== null && !Array.isArray(current)
        ? { ...current } : {};
      map[sub] = value;
      if (key === "fastModel") trusted.fastModel = map as ModelChoice;
      else trusted.deepModel = map as ModelChoice;
    }
  }
}

/** Derive fallbackModel and fallback alias choices from trusted own sources only. */
function trustedFallbackSettings(
  globalConfig: Record<string, unknown>,
  overrides?: SessionConfigOverrides,
): { fallbackModel?: string; aliases: TrustedFallbackAliases } {
  const trusted: { fastModel?: ModelChoice; deepModel?: ModelChoice; fallbackModel?: string } = {};
  for (const key of ["fastModel", "deepModel", "fallbackModel"] as const) {
    if (Object.hasOwn(globalConfig, key)) (trusted as Record<string, unknown>)[key] = globalConfig[key];
  }
  if (overrides) applyTrustedModelEntries(trusted, overrides.entries);
  const fallbackModel = typeof trusted.fallbackModel === "string" && trusted.fallbackModel.trim()
    ? trusted.fallbackModel.trim() : undefined;
  return { fallbackModel, aliases: { fastModel: trusted.fastModel, deepModel: trusted.deepModel } };
}

/** Set fallback provenance as own properties; inherited settings can never enable or redirect it. */
function applyTrustedFallback(
  config: AgavConfig,
  trusted: { fallbackModel?: string; aliases: TrustedFallbackAliases },
): void {
  if (trusted.fallbackModel === undefined) delete config.fallbackModel;
  else defineOwn(config as unknown as Record<string, unknown>, "fallbackModel", trusted.fallbackModel);
  defineOwn(config as unknown as Record<string, unknown>, TRUSTED_FALLBACK_ALIASES, trusted.aliases);
}

let sessionConfigOverrides: SessionConfigOverrides | undefined;

export function setSessionConfigOverrides(overrides: SessionConfigOverrides | undefined): void {
  sessionConfigOverrides = overrides;
}

/** Snapshot the selected paths without exposing the mutable session overlay. */
export function getSessionConfigOverridePaths(): string[][] {
  return sessionConfigOverrides?.entries.map(({ path }) => [...path]) ?? [];
}

/**
 * Read-only global config (defaults + ~/.agav/config.json) for unattended
 * entry points. Never touches the cwd or creates files, and skips env/API-key
 * resolution.
 */
export async function loadGlobalConfig(): Promise<AgavConfig> {
  const globalConfig = await readConfigFile(CONFIG_PATH) as Partial<AgavConfig>;
  const merged = deepMerge(
    { ...DEFAULT_CONFIG } as unknown as Record<string, unknown>,
    globalConfig as unknown as Record<string, unknown>,
  ) as unknown as AgavConfig;
  applyUserOptimizationMode(merged, globalConfig);
  sanitizeConfig(merged);
  applyTrustedFallback(merged, trustedFallbackSettings(globalConfig));
  return merged;
}

/**
 * Decrypt a stored value to plaintext, returning undefined when it is an `enc:`
 * ciphertext that cannot be decrypted. decrypt() returns the ciphertext
 * unchanged on failure (e.g. a config restored under a different user/home, a
 * truncated value, or a different machine key); passing that raw `enc:...` blob
 * on to a provider would masquerade as an API key and fail at request time with
 * a confusing error. Treating it as "no key" surfaces the real problem (missing
 * credential) instead. A genuine plaintext value passes through untouched.
 */
function safeDecrypt(value: string): string | undefined {
  const plain = decrypt(value);
  // Legacy OS-store references are not credentials. Re-enter the actual key.
  if (plain.startsWith("keychain:")) return undefined;
  if (isEncrypted(value) && isEncrypted(plain)) return undefined; // decryption failed
  return plain || undefined;
}

/** Resolve environment > project > global > default without OS-store access. */
function resolveApiKey(
  envValue: string | undefined,
  projectValue: string | undefined,
  globalValue: string | undefined,
  defaultValue: string | undefined,
): string | undefined {
  return safeDecrypt(envValue ?? projectValue ?? globalValue ?? defaultValue ?? "");
}

/**
 * Load config from global and project files, then apply environment-derived overrides.
 * Pass `writeTemplate: false` from read-only commands so the cwd's `.agav/config.json` is not created.
 */
export async function loadConfig({ writeTemplate = true } = {}): Promise<AgavConfig> {
  if (writeTemplate) await ensureProjectConfigTemplate();
  const globalConfig = await readConfigFile(CONFIG_PATH) as Partial<AgavConfig>;

  const { template: _template, ...projectValues } = await readConfigFile(join(process.cwd(), ".agav", "config.json"));
  const projectConfig = projectValues as Partial<AgavConfig>;

  // Strip sensitive fields that could redirect credentials or escalate permissions.
  for (const key of PROJECT_CONFIG_DENY) {
    delete (projectConfig as Record<string, unknown>)[key];
  }

  const merged = deepMerge(
    deepMerge({ ...DEFAULT_CONFIG } as unknown as Record<string, unknown>, globalConfig as unknown as Record<string, unknown>),
    projectConfig as unknown as Record<string, unknown>,
  ) as unknown as AgavConfig;

  applyUserOptimizationMode(merged, globalConfig);
  sanitizeConfig(merged);

  // Treat allowed tools as additive so projects can extend, not erase, a user's global allowlist.
  if (projectConfig.allowedTools) {
    merged.allowedTools = [
      ...(globalConfig.allowedTools ?? []),
      ...projectConfig.allowedTools,
    ];
  }

  // Environment variables override project and global file credentials.
  // Plaintext and existing enc: values both work; saves encrypt file credentials.
  merged.anthropicApiKey = resolveApiKey(
    process.env["ANTHROPIC_API_KEY"],
    projectConfig.anthropicApiKey, globalConfig.anthropicApiKey, DEFAULT_CONFIG.anthropicApiKey,
  );
  merged.openaiApiKey = resolveApiKey(
    process.env["OPENAI_API_KEY"],
    projectConfig.openaiApiKey, globalConfig.openaiApiKey, DEFAULT_CONFIG.openaiApiKey,
  );
  merged.openrouterApiKey = resolveApiKey(
    process.env["OPENROUTER_API_KEY"],
    projectConfig.openrouterApiKey, globalConfig.openrouterApiKey, DEFAULT_CONFIG.openrouterApiKey,
  );
  merged.nvidiaApiKey = resolveApiKey(
    process.env["NVIDIA_API_KEY"],
    projectConfig.nvidiaApiKey, globalConfig.nvidiaApiKey, DEFAULT_CONFIG.nvidiaApiKey,
  );
  merged.deepseekApiKey = resolveApiKey(
    process.env["DEEPSEEK_API_KEY"],
    projectConfig.deepseekApiKey, globalConfig.deepseekApiKey, DEFAULT_CONFIG.deepseekApiKey,
  );
  merged.geminiApiKey = resolveApiKey(
    process.env["GEMINI_API_KEY"],
    projectConfig.geminiApiKey, globalConfig.geminiApiKey, DEFAULT_CONFIG.geminiApiKey,
  );

  // Vertex AI — the credentials path alone enables the provider; there is no
  // separate on/off flag to keep in sync with it.
  if (process.env["VERTEX_AI_CREDENTIALS_PATH"]) {
    merged.vertexAICredentialsPath = process.env["VERTEX_AI_CREDENTIALS_PATH"];
  }
  if (process.env["VERTEX_AI_LOCATION"]) {
    merged.vertexAILocation = process.env["VERTEX_AI_LOCATION"];
  }
  // Applied after the env override so a tilde resolves whichever source the
  // path came from: environment, project config, or global config.
  if (merged.vertexAICredentialsPath) {
    merged.vertexAICredentialsPath = expandHome(merged.vertexAICredentialsPath);
  }

  // Ollama — env vars take precedence over config file
  if (process.env["OLLAMA_ENDPOINT"]) {
    merged.ollamaEndpoint = process.env["OLLAMA_ENDPOINT"];
  }
  if (process.env["OLLAMA_HOST"]) {
    merged.ollamaHost = process.env["OLLAMA_HOST"];
  }
  if (process.env["OLLAMA_PORT"]) {
    const p = parseInt(process.env["OLLAMA_PORT"]!, 10);
    if (!isNaN(p)) merged.ollamaPort = p;
  }
  merged.ollamaApiKey = resolveApiKey(
    process.env["OLLAMA_API_KEY"],
    projectConfig.ollamaApiKey, globalConfig.ollamaApiKey, DEFAULT_CONFIG.ollamaApiKey,
  );

  // `-c` session overlay: above files/env, below the org tail that re-asserts next.
  if (sessionConfigOverrides) {
    sessionConfigOverrides.apply(merged);
  }
  // Re-assert trusted own provenance after the merge, project config, and CLI overlay.
  applyTrustedFallback(merged, trustedFallbackSettings(globalConfig, sessionConfigOverrides));

  if (merged.vertexAICredentialsPath) {
    merged.vertexAICredentialsPath = expandHome(merged.vertexAICredentialsPath);
  }

  // Organization policy applies last so it overrides global, project, and env
  // sources alike. An admin's managed config is a non-overridable floor; the
  // user can tighten (e.g. a stricter permissionMode) but never loosen it.
  const org = await loadOrgPolicy();
  applyOrgConfig(merged, org.config);
  // openaiGatewayAuth is a trusted marker that must originate ONLY from an
  // authenticated enrollment. Reset any file-supplied value before the overlay so
  // neither project nor global config can forge it; applyGatewayToken re-sets it
  // when (and only when) it actually injects an enrollment token.
  merged.openaiGatewayAuth = undefined;
  // Inject the enrollment gateway token as the provider Authorization header so
  // live inference reaches the org gateway. Bound to the policy's own gateway URL
  // and an org-pinned Authorization header (which wins over the token).
  applyGatewayToken(merged, org.config, org.gatewayToken);

  return merged;
}

/** Atomically write serialized config to the global config file (temp + rename, 0600). */
async function writeConfigAtomic(data: Record<string, unknown>): Promise<void> {
  await ensureDir(AGAV_DIR);
  const { randomBytes } = await import("node:crypto");
  const tmpPath = `${CONFIG_PATH}.tmp.${randomBytes(8).toString("hex")}`;
  const serialized = JSON.stringify(data, null, 2) + "\n";
  const { rename, unlink } = await import("node:fs/promises");
  try {
    await writeFile(tmpPath, serialized, { mode: 0o600, flag: "wx" });
    await rename(tmpPath, CONFIG_PATH);
    // The file on disk is valid again; drop any problem an earlier load recorded.
    configFileProblems.delete(CONFIG_PATH);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Read the raw on-disk global config object ahead of a write that replaces the
 * file. A missing file (ENOENT) yields {} (there is nothing to preserve). A file
 * that exists but does not parse also yields {}, but only after its exact bytes
 * have been written to `config.json.bak-<timestamp>`, so the write never
 * destroys settings the user can still repair by hand; `backupPath` names that
 * copy. The backup may hold API keys, so it is created 0600 and exclusively
 * (never over an existing file or through a symlink). A failed backup or any
 * OTHER read failure (EACCES, EIO, …) is rethrown: callers that merge onto the
 * existing file to preserve credential references must not mistake "could not
 * read" for "no existing config" and then drop those references.
 */
async function readStoredConfig(): Promise<{ stored: Record<string, unknown>; backupPath?: string }> {
  let raw: Buffer;
  try {
    raw = await readFile(CONFIG_PATH);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { stored: {} };
    throw err;
  }
  try {
    return { stored: parseConfigObject(raw.toString("utf-8")) };
  } catch {
    const backupPath = `${CONFIG_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await writeFile(backupPath, raw, { mode: 0o600, flag: "wx" });
    return { stored: {}, backupPath };
  }
}

/**
 * Persist config with API keys encrypted in-file, never in an OS store.
 * Resolves to the backup path when an unparseable config.json had to be copied
 * aside first (see readStoredConfig), otherwise undefined.
 */
export async function saveConfig(config: AgavConfig): Promise<string | undefined> {
  return withConfigLock(async () => {
    const { anthropicApiKey, openaiApiKey, openrouterApiKey, nvidiaApiKey, deepseekApiKey, geminiApiKey, ollamaApiKey, ...safe } = config;
    const out: Record<string, unknown> = { ...safe };

    // Session `-c` values must never reach disk: restore each overridden path's
    // stored value (and drop it entirely when the path is absent on disk), so a
    // save never bakes a transient override into config.json.
    const overridden = new Set<string>();
    const { stored: existing, backupPath } = await readStoredConfig();
    if (sessionConfigOverrides) {
      for (const { path } of sessionConfigOverrides.entries) {
        overridden.add(path[0]!);
        let storedValue: unknown = existing;
        for (const segment of path) {
          storedValue = storedValue && typeof storedValue === "object"
            ? (storedValue as Record<string, unknown>)[segment]
            : undefined;
        }
        let target: Record<string, unknown> | undefined = out;
        for (const segment of path.slice(0, -1)) {
          const next: unknown = target?.[segment];
          target = next && typeof next === "object" ? next as Record<string, unknown> : undefined;
        }
        if (!target) continue;
        const leaf = path[path.length - 1]!;
        if (storedValue === undefined) delete target[leaf];
        else target[leaf] = storedValue;
      }
    }

    // Only saveOptimizationMode may change the stored preference. Even a live
    // config with source "user" can be stale after a concurrent preference save.
    delete out.optimizationSource;
    delete out.optimizationMode;
    if (Object.hasOwn(existing, "optimizationMode")) out.optimizationMode = existing.optimizationMode;

    // A session-supplied credential was already restored above (or dropped);
    // never encrypt it over the stored value.
    if (anthropicApiKey && !overridden.has("anthropicApiKey")) out.anthropicApiKey = encrypt(anthropicApiKey);
    if (openaiApiKey && !overridden.has("openaiApiKey")) out.openaiApiKey = encrypt(openaiApiKey);
    if (openrouterApiKey && !overridden.has("openrouterApiKey")) out.openrouterApiKey = encrypt(openrouterApiKey);
    if (nvidiaApiKey && !overridden.has("nvidiaApiKey")) out.nvidiaApiKey = encrypt(nvidiaApiKey);
    if (deepseekApiKey && !overridden.has("deepseekApiKey")) out.deepseekApiKey = encrypt(deepseekApiKey);
    if (geminiApiKey && !overridden.has("geminiApiKey")) out.geminiApiKey = encrypt(geminiApiKey);
    if (ollamaApiKey && !overridden.has("ollamaApiKey")) out.ollamaApiKey = encrypt(ollamaApiKey);
    await writeConfigAtomic(out);
    return backupPath;
  });
}

// Serialize global config and scheduler writes to prevent lost concurrent edits.
const CONFIG_LOCK_PATH = join(AGAV_DIR, ".config.lock");
/** How long a blocking writer waits before rejecting without changing config. */
const CONFIG_LOCK_WAIT_MS = 5_000;
/** Poll interval while waiting for a contended lock. */
const CONFIG_LOCK_POLL_MS = 50;

/** Raised when the shared config lock cannot be acquired within the budget. */
class ConfigLockTimeoutError extends Error {
  constructor() {
    super(`Could not acquire the Agav config lock. Retry after other saves finish. If a process crashed, stop all Agav processes before manually removing ${CONFIG_LOCK_PATH}.`);
    this.name = "ConfigLockTimeoutError";
  }
}

/**
 * In-process serialization. Every config writer in THIS process chains onto a
 * single promise, so concurrent saves / a status-bar write never
 * interleave regardless of the cross-process file lock. This is the dominant real
 * case (one Agav process) and is race-free by construction (single-threaded
 * event loop); the file lock below only guards the much rarer multi-process case.
 */
let inProcessChain: Promise<unknown> = Promise.resolve();
function withInProcessLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = inProcessChain.then(fn, fn);
  // Keep the chain alive even if fn rejects, but don't let it accumulate rejections.
  inProcessChain = run.then(() => {}, () => {});
  return run;
}

/**
 * Exclusive-create lock. Never steal, rename, or remove another holder's lock,
 * regardless of age: a suspended process can still own its transaction. With no
 * automatic takeover, only the successful creator removes this path, after its
 * complete transaction. A crashed holder requires manual recovery with all Agav
 * processes stopped. External/manual lock removal during a live transaction is
 * not supported. This deliberately favors safety over automatic crash recovery.
 */
async function tryAcquireConfigLock(): Promise<(() => Promise<void>) | null> {
  const { open, unlink } = await import("node:fs/promises");
  await ensureDir(AGAV_DIR);
  let handle;
  try {
    handle = await open(CONFIG_LOCK_PATH, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  // We own the pathname until release; nobody in this protocol can replace it.
  // Set released before the await so even concurrent duplicate releases cannot
  // remove a subsequent owner's lock.
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await unlink(CONFIG_LOCK_PATH);
  };
  try {
    try {
      await handle.writeFile(String(process.pid));
    } finally {
      await handle.close();
    }
  } catch (error) {
    await release();
    throw error;
  }
  return release;
}

/**
 * Run `fn` while holding the shared config lock, WAITING (bounded poll) for a
 * contended lock. If the lock cannot be acquired within the budget, FAIL CLOSED
 * by throwing rather than mutating without the lock — an unlocked write could
 * interleave with another process and overwrite a credential rotation or settings
 * edit. A rejected save is recoverable
 * (the caller/user retries); a corrupted credential transaction is not.
 *
 * Wrapped in the in-process mutex so same-process writers serialize deterministically
 * and only contend on the file lock against OTHER processes.
 */
export async function withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
  return withInProcessLock(async () => {
    const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
    let release: (() => Promise<void>) | null = null;
    for (;;) {
      release = await tryAcquireConfigLock();
      if (release) break;
      if (Date.now() >= deadline) throw new ConfigLockTimeoutError();
      await new Promise((r) => setTimeout(r, CONFIG_LOCK_POLL_MS));
    }
    try {
      return await fn();
    } finally {
      await release();
    }
  });
}

/**
 * Persist only the status bar layout to the global config file, preserving every
 * other key exactly as written on disk.
 *
 * This is deliberately a surgical read-merge-write rather than saveConfig(): the
 * live AgavConfig carries session-only overrides (CLI --model/--effort, decrypted
 * API keys, env-derived values) that must never be baked into config.json. We
 * reuse the raw stored object so already-encrypted API keys stay encrypted and
 * untouched. The write is atomic (temp file + rename) so a crash mid-write can
 * never leave a truncated, unparseable config.
 *
 * `undefined` removes the key, restoring the default footer.
 *
 * Resolves to the backup path when an unparseable config.json had to be copied
 * aside first (see readStoredConfig), otherwise undefined.
 */
export async function saveStatusBarLayout(
  layout: import("./status-bar-layout.js").StatusBarLayout | undefined,
): Promise<string | undefined> {
  // Held under the shared config lock so a concurrent saveConfig
  // cannot read a stale copy and clobber this layout change (or vice versa).
  return withConfigLock(async () => {
    // A missing file resolves to {}; a corrupt one is backed up first and then
    // replaced; a real read error (EACCES/EIO) propagates rather than silently
    // discarding existing keys.
    const { stored, backupPath } = await readStoredConfig();
    if (layout === undefined) {
      delete stored.statusBar;
    } else {
      stored.statusBar = layout;
    }
    // Preserve stored values; the temp+rename write stays atomic.
    await writeConfigAtomic(stored);
    return backupPath;
  });
}

/** Save an explicitly chosen user preference without persisting any live config. */
export async function saveOptimizationMode(mode: OptimizationMode | undefined): Promise<string | undefined> {
  if (mode !== undefined && !isOptimizationMode(mode)) throw new Error('optimizationMode must be "lean".');
  return withConfigLock(async () => {
    const { stored, backupPath } = await readStoredConfig();
    if (mode === undefined) delete stored.optimizationMode;
    else stored.optimizationMode = mode;
    delete stored.optimizationSource;
    await writeConfigAtomic(stored);
    return backupPath;
  });
}

/** Return the root directory used for Agav's global state files. */
export function getAgavDir(): string {
  return AGAV_DIR;
}
