import { EFFORT_LEVELS, expandHome, formatConfigFileWarning, getConfigFileProblems, isEffortLevel, loadConfig, validateProviderIdleTimeout, setSessionConfigOverrides, type AgavConfig } from "./config/config.js";
import { applyConfigOverrides, describeConfigOverrides, parseConfigOverride, type ConfigOverride } from "./config/cli-overrides.js";
import { findClosest } from "./utils/suggestions.js";
import { parseMaxTurns, parseOllamaPort } from "./utils/cli-args.js";
import { resolveOptimizationPolicy, type OptimizationMode } from "./agent/optimization.js";
import type { LLMProvider } from "./providers/types.js";
import type { FetchedModel } from "./commands/model.js";
import type { AgavRunUsage } from "./utils/trajectory.js";
import type { OutputSchema } from "./utils/output-schema.js";
import type { ProviderName } from "./config/startup.js";
import type { SessionExitSummary } from "./utils/turn-summary.js";
import {
  INPUT_FORMATS,
  OUTPUT_FORMATS,
  STREAM_JSON_VERSION,
  createCommandEvent,
  createErrorEvent,
  createResultEvent,
  createUserMessageEvent,
  formatJsonLine,
  isInputFormat,
  isOutputFormat,
  mapAgentEvent,
  parseStreamInputLine,
  serializeError,
  type InputFormat,
  type OutputFormat,
  type SerializedError,
  type StreamOutputEvent,
} from "./utils/stream-json.js";

const KNOWN_FLAGS = [
  "--help", "-h", "--version", "-v", "--provider", "-p", "--model", "-m",
  "--effort", "--cost-efficient", "--auto-accept", "-y", "--stream", "--output-schema", "--output-format", "--input-format",
  "--include-partial-messages", "--replay-user-messages", "--deny-writes",
  "--resume", "-r", "--ollama-host", "--ollama-port", "--ollama-endpoint",
  "--cwd", "--ollama-api-key", "--print", "-P", "--permission", "--openai-api", "--fallback-model", "--max-turns", "--trajectory", "--export-jsonl", "--export-openai",
  "--name", "--search","--provider-idle-timeout","--sandbox-required",
  "--sandbox-allow-network","--sandbox-no-network","--revoke-windows-sandbox","--config", "-c"
];

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0) as number[]);
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + (a[i - 1] !== b[j - 1] ? 1 : 0),
      );
  return dp[m]![n]!;
}

function findClosestFlag(input: string): string | undefined {
  return findClosest(input, KNOWN_FLAGS);
}

function parseProviderIdleTimeout(raw: string): number | null {
  try {
    const validated = validateProviderIdleTimeout(raw);
    return validated ?? null;
  } catch {
    process.stderr.write("Error: --provider-idle-timeout must be a positive integer in milliseconds (1–2147483647) or \"disabled\".\n");
    process.exit(1);
  }
}

/** Choose between providers which expose the same model during interactive startup. */
async function pickProviderForModel(model: string, matches: FetchedModel[]): Promise<FetchedModel | null> {
  const { joinHints, keyHint } = await import("./utils/key-labels.js");
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  let selected = 0;

  const lineCount = matches.length + 3;
  let rendered = false;
  const render = () => {
    if (rendered) process.stdout.write(`\x1b[${lineCount}A`);
    rendered = true;
    process.stdout.write(`\x1b[2K  Select provider for ${model}\n`);
    process.stdout.write(`\x1b[2K  ${joinHints([keyHint(["up", "down"], "navigate"), keyHint("enter", "select"), keyHint("escape", "cancel")])}\n`);
    process.stdout.write("\x1b[2K\n");
    for (let i = 0; i < matches.length; i++) {
      process.stdout.write(`\x1b[2K${i === selected ? "  ❯" : "   "} ${matches[i]!.provider}\n`);
    }
  };
  render();

  return new Promise((resolve) => {
    const cleanup = () => {
      stdin.setRawMode(wasRaw ?? false);
      stdin.removeListener("data", onData);
      stdin.pause();
      process.stdout.write(`\x1b[${lineCount}A`);
      for (let i = 0; i < lineCount; i++) process.stdout.write("\x1b[2K\n");
      process.stdout.write(`\x1b[${lineCount}A`);
    };
    const onData = (data: Buffer) => {
      const key = data.toString();
      if (key === "\x1b" || key === "\x03") { cleanup(); resolve(null); return; }
      if (key === "\r" || key === "\n") { const match = matches[selected]!; cleanup(); resolve(match); return; }
      if (key === "\x1b[A" || key === "k") { selected = (selected - 1 + matches.length) % matches.length; render(); return; }
      if (key === "\x1b[B" || key === "j") { selected = (selected + 1) % matches.length; render(); return; }
    };
    stdin.on("data", onData);
  });
}

export type ResumeLookupResult<T extends { id: string }> =
  | { kind: "empty" }
  | { kind: "match"; session: T }
  | { kind: "ambiguous"; prefix: string }
  | { kind: "not_found"; prefix: string };

/** Resolve an explicit `--resume <id|prefix>` lookup against saved sessions. */
export function resolveResumeLookup<T extends { id: string }>(
  sessions: T[],
  resume: true | string,
): ResumeLookupResult<T> {
  if (resume === true) {
    return { kind: "empty" };
  }
  const prefix = String(resume);
  const matches = sessions.filter((s) => s.id.startsWith(prefix));
  const match = sessions.find((s) => s.id === prefix) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!match && matches.length > 1) {
    return { kind: "ambiguous", prefix };
  }
  if (!match) {
    return { kind: "not_found", prefix };
  }
  return { kind: "match", session: match };
}

export function parseArgs(argv: string[]) {
  const flags: Record<string, any> = {};
  flags._ = [];
  let i = 0;
  let subcommandSeen = false;
  let dashDashSeen = false;
  const consumedOptions: string[] = [];

  while (i < argv.length) {
    const arg = argv[i]!;
    const positionalCount = flags._.length;
    if (dashDashSeen) {
      flags._.push(arg);
      i++;
      continue;
    }
    if (arg === "--") {
      // Keep the boundary separately from positionals for delegated handlers.
      if (flags.agents || flags.skills || flags.mcp) {
        flags.delegatedSeparatorIndex = flags._.length;
      }
      dashDashSeen = true;
      i++;
      continue;
    }
    
    if (flags.workflows || flags.cloud) {
      // Workflow / cloud operands and options belong to their own strict parsers.
      flags._.push(arg);
    } else if ((arg === "--help" || arg === "-h") && flags.job) {
      // `agav job [tick|daemon] --help` is handled by job-cli's own usage output.
      flags._.push(arg);
    } else if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--version" || arg === "-v") {
      flags.version = true;
    } else if (arg === "--provider" || arg === "-p") {
      const nextArg = argv[i + 1];
      if (!nextArg?.trim() || nextArg.startsWith("-")) {
        process.stderr.write(`Error: ${arg} requires a provider name.\n`);
        process.exit(1);
      }
      flags.provider = argv[++i]!;
    } else if (arg === "--model" || arg === "-m") {
      const nextArg = argv[i + 1];
      if (!nextArg?.trim() || nextArg.startsWith("-")) {
        process.stderr.write(`Error: ${arg} requires a model name.\n`);
        process.exit(1);
      }
      flags.model = argv[++i]!;
    } else if (arg.startsWith("--provider=")) {
      const val = arg.slice("--provider=".length);
      if (!val.trim()) {
        process.stderr.write("Error: --provider requires a provider name.\n");
        process.exit(1);
      }
      flags.provider = val;
    } else if (arg === "--fallback-model") {
      const nextArg = argv[i + 1];
      if (!nextArg?.trim() || nextArg.startsWith("-")) {
        process.stderr.write("Error: --fallback-model requires a model name.\n");
        process.exit(1);
      }
      flags.fallbackModel = argv[++i]!;
    } else if (arg.startsWith("--model=")) {
      const val = arg.slice("--model=".length);
      if (!val.trim()) {
        process.stderr.write("Error: --model requires a model name.\n");
        process.exit(1);
      }
      flags.model = val;
    } else if (arg.startsWith("--fallback-model=")) {
      const val = arg.slice("--fallback-model=".length);
      if (!val.trim()) {
        process.stderr.write("Error: --fallback-model requires a model name.\n");
        process.exit(1);
      }
      flags.fallbackModel = val;
    } else if (arg === "--effort" || arg.startsWith("--effort=")) {
      const effort = arg === "--effort" ? argv[++i] : arg.slice("--effort=".length);
      const trimmedEffort = effort?.trim();
      if (!trimmedEffort || trimmedEffort.startsWith("-")) {
        process.stderr.write("Error: --effort requires a reasoning effort level.\n");
        process.exit(1);
      }
      flags.effort = effort;
    } else if (arg === "--cost-efficient") {
      flags.optimize = "lean";
    } else if (arg === "--auto-accept" || arg === "-y") {
      flags.autoAccept = true;
    } else if (arg === "--stream") {
      flags.stream = true;
    } else if (arg === "--output-schema") {
      const schema = argv[i + 1];
      if (!schema?.trim() || schema.startsWith("-")) {
        process.stderr.write("Error: --output-schema requires a non-empty JSON schema or @file path.\n");
        process.exit(1);
      }
      flags.outputSchema = argv[++i]!;
    } else if (arg.startsWith("--output-schema=")) {
      const schema = arg.slice("--output-schema=".length);
      if (!schema.trim() || schema.startsWith("-")) {
        process.stderr.write("Error: --output-schema requires a non-empty JSON schema or @file path.\n");
        process.exit(1);
      }
      flags.outputSchema = schema;
    } else if (arg === "--output-format" || arg.startsWith("--output-format=")) {
      const val = arg === "--output-format" ? argv[++i] : arg.slice("--output-format=".length);
      if (!val || !isOutputFormat(val)) {
        process.stderr.write(`Error: --output-format must be one of: ${OUTPUT_FORMATS.join(", ")}.\n`);
        process.exit(1);
      }
      flags.outputFormat = val;
    } else if (arg === "--input-format" || arg.startsWith("--input-format=")) {
      const val = arg === "--input-format" ? argv[++i] : arg.slice("--input-format=".length);
      if (!val || !isInputFormat(val)) {
        process.stderr.write(`Error: --input-format must be one of: ${INPUT_FORMATS.join(", ")}.\n`);
        process.exit(1);
      }
      flags.inputFormat = val;
    } else if (arg === "--include-partial-messages") {
      flags.includePartialMessages = true;
    } else if (arg === "--replay-user-messages") {
      flags.replayUserMessages = true;
    } else if (arg === "--name") {
      const nextArg = argv[i + 1];
      if (nextArg !== undefined && !nextArg.startsWith("-")) {
        flags.name = argv[++i]!;
      } else {
        flags.name = "";
      }
    } else if (arg.startsWith("--name=")) {
      flags.name = arg.slice("--name=".length);
    } else if (arg === "--trajectory" || arg.startsWith("--trajectory=")) {
      const path = arg === "--trajectory" ? argv[++i] : arg.slice("--trajectory=".length);
      if (!path?.trim() || (arg === "--trajectory" && path.startsWith("-"))) {
        process.stderr.write("Error: --trajectory requires a non-empty file path.\n");
        process.exit(1);
      }
      flags.trajectoryPath = path;
    } else if (/^--export-(?:jsonl|openai)(?:=|$)/.test(arg)) {
      const flag = arg.split("=", 1)[0]!;
      const path = arg === flag ? argv[++i] : arg.slice(flag.length + 1);
      if (!path?.trim() || (arg === flag && path.startsWith("-"))) {
        process.stderr.write(`Error: ${flag} requires a non-empty file path.\n`);
        process.exit(1);
      }
      const format = flag === "--export-openai" ? "openai" : "distillation";
      if (flags.exportFormat && flags.exportFormat !== format) {
        process.stderr.write("Error: Choose --export-jsonl or --export-openai, not both.\n");
        process.exit(1);
      }
      flags.exportFormat = format;
      flags.exportJsonlPath = path;
    } else if (arg === "--cwd") {
      const nextArg = argv[i + 1];
      if (!nextArg || nextArg.startsWith("-")) {
        process.stderr.write(`error: --cwd requires a directory argument\n`);
        process.exit(1);
      }
      flags.cwd = argv[++i] ?? "";
    } else if (arg.startsWith("--cwd=")) {
      const val = arg.slice("--cwd=".length);
      if (!val) {
        process.stderr.write(`error: --cwd requires a directory argument\n`);
        process.exit(1);
      }
      flags.cwd = val;
    } else if (arg === "--deny-writes") {
      flags.denyWrites = true;
    } else if (arg === "--sandbox-required") {
      flags.sandboxRequired = true;
    } else if (arg === "--revoke-windows-sandbox") {
      flags.revokeWindowsSandbox = true;
    } else if (arg === "--sandbox-allow-network") {
      flags.sandboxNetwork = "allow";
    } else if (arg === "--sandbox-no-network") {
      flags.sandboxNetwork = "deny";
    } else if (arg === "--sandbox-network" || arg.startsWith("--sandbox-network=")) {
      const val = arg.includes("=") ? arg.slice("--sandbox-network=".length) : argv[++i];
      if (val !== "deny" && val !== "allow") {
        process.stderr.write(`error: --sandbox-network must be 'deny' or 'allow'\n`);
        process.exit(1);
      }
      flags.sandboxNetwork = val;
    } else if (arg === "--resume" || arg === "-r") {
      flags.resume = argv[i + 1] && !argv[i + 1]!.startsWith("-") ? argv[++i]! : true;
    } else if (arg === "--ollama-host") {
      flags.ollamaHost = argv[++i] ?? "";
    } else if (arg.startsWith("--ollama-host=")) {
      flags.ollamaHost = arg.slice("--ollama-host=".length);
    } else if (arg === "--ollama-port") {
      flags.ollamaPort = parseOllamaPort(argv[++i] ?? "");
    } else if (arg.startsWith("--ollama-port=")) {
      flags.ollamaPort = parseOllamaPort(arg.slice("--ollama-port=".length));
    } else if (arg === "--ollama-endpoint") {
      flags.ollamaEndpoint = argv[++i] ?? "";
    } else if (arg.startsWith("--ollama-endpoint=")) {
      flags.ollamaEndpoint = arg.slice("--ollama-endpoint=".length);
    } else if (arg === "--ollama-api-key") {
      flags.ollamaApiKey = argv[++i] ?? "";
    } else if (arg.startsWith("--ollama-api-key=")) {
      flags.ollamaApiKey = arg.slice("--ollama-api-key=".length);
    } else if (arg === "--print" || arg === "-P") {
      flags.print = true;
      subcommandSeen = true;
    } else if (arg === "--permission") {
      flags.permission = argv[++i] ?? "";
    } else if (arg.startsWith("--permission=")) {
      flags.permission = arg.slice("--permission=".length);
    } else if (arg === "--openai-api" || arg.startsWith("--openai-api=")) {
      const val = arg === "--openai-api" ? argv[++i] : arg.slice("--openai-api=".length);
      if (val !== "chat" && val !== "responses") {
        // Do not echo the value: it may be the next flag, or something private.
        process.stderr.write("Error: --openai-api must be \"chat\" or \"responses\".\n");
        process.exit(1);
      }
      flags.openaiApi = val;
    } else if (arg === "--max-turns") {
      flags.maxTurns = parseMaxTurns(argv[++i] ?? "");
    } else if (arg.startsWith("--max-turns=")) {
      flags.maxTurns = parseMaxTurns(arg.slice("--max-turns=".length));
    } else if (arg === "--provider-idle-timeout") {
      const nextArg = argv[i + 1];
      if (nextArg === undefined || nextArg.startsWith("-")) {
        process.stderr.write("Error: --provider-idle-timeout requires an argument: a positive integer in milliseconds (1–2147483647) or \"disabled\".\n");
        process.exit(1);
      }
      flags.providerIdleTimeout = parseProviderIdleTimeout(argv[++i]!);
    } else if (arg.startsWith("--provider-idle-timeout=")) {
      flags.providerIdleTimeout = parseProviderIdleTimeout(arg.slice("--provider-idle-timeout=".length));
    } else if (arg === "--search") {
      flags.search = true;
    } else if (arg === "-c" || arg === "--config") {
      const nextArg = argv[i + 1];
      if (nextArg === undefined) {
        process.stderr.write("Error: -c/--config expects key=value (e.g. -c effort=low).\n");
        process.exit(1);
      }
      i++;
      (flags.configOverrides ??= [] as ConfigOverride[]).push(parseConfigOverride(nextArg));
    } else if (arg.startsWith("--config=")) {
      (flags.configOverrides ??= [] as ConfigOverride[]).push(parseConfigOverride(arg.slice("--config=".length)));
    } else if (arg === "update" && !subcommandSeen) {
      flags.update = true;
      subcommandSeen = true;
    } else if (arg === "agents" && !subcommandSeen) {
      flags.agents = true;
      subcommandSeen = true;
    } else if (arg === "skills" && !subcommandSeen) {
      flags.skills = true;
      subcommandSeen = true;
    } else if (arg === "sessions" && !subcommandSeen) {
      flags.sessions = true;
      subcommandSeen = true;
    } else if (arg === "mcp" && !subcommandSeen) {
      flags.mcp = true;
      subcommandSeen = true;
    } else if (arg === "login" && !subcommandSeen) {
      flags.login = true;
      subcommandSeen = true;
    } else if (arg === "logout" && !subcommandSeen) {
      flags.logout = true;
      subcommandSeen = true;
    } else if (arg === "run" && !subcommandSeen) {
      flags.run = true;
      subcommandSeen = true;
    } else if (arg === "workflows" && !subcommandSeen) {
      flags.workflows = true;
      subcommandSeen = true;
    } else if (arg === "job" && !subcommandSeen) {
      flags.job = true;
      subcommandSeen = true;
    } else if (arg === "cloud" && !subcommandSeen) {
      flags.cloud = true;
      subcommandSeen = true;
    } else if (arg === "app-server" && !subcommandSeen) {
      flags.appServer = true;
      subcommandSeen = true;
    } else if (arg.startsWith("-")) {
      if (subcommandSeen && (flags.agents || flags.skills || flags.mcp || flags.sessions || flags.job || flags.cloud || flags.login || flags.logout || flags.appServer)) {
        flags._.push(arg);
      } else {
        const suggestion = findClosestFlag(arg);
        process.stderr.write(`error: unknown flag ${arg}${suggestion ? `\nDid you mean ${suggestion}?` : ""}\n`);
        process.exit(2);
      }
    } else {
      flags._.push(arg);
    }
    // Options passed through to a subcommand are validated there.
    if (arg.startsWith("-") && flags._.length === positionalCount) consumedOptions.push(arg.split("=", 1)[0]!);
    i++;
  }

  if (flags.outputSchema !== undefined && !flags.print && !flags.help && !flags.version) {
    process.stderr.write("Error: --output-schema is only supported with --print (-P).\n");
    process.exit(1);
  }

  // Agent options have no effect on a rename. Reject them instead of saving a name next to a flag that was dropped.
  if (flags.sessions && flags._[0] === "rename" && !flags.help && !flags.version) {
    const unsupported = consumedOptions.find((option) => option !== "--cwd");
    if (unsupported) {
      process.stderr.write(`Error: ${unsupported} is not supported with "agav sessions rename".\n`);
      process.exit(1);
    }
  }

  const nonInteractive = Boolean(flags.print || flags.run);
  const skipModeChecks = Boolean(flags.help || flags.version);
  if (!nonInteractive && !skipModeChecks) {
    if (flags.outputFormat !== undefined) {
      process.stderr.write("Error: --output-format is only supported with run or --print (-P).\n");
      process.exit(1);
    }
    if (flags.inputFormat !== undefined) {
      process.stderr.write("Error: --input-format is only supported with run or --print (-P).\n");
      process.exit(1);
    }
    if (flags.includePartialMessages) {
      process.stderr.write("Error: --include-partial-messages is only supported with run or --print (-P).\n");
      process.exit(1);
    }
    if (flags.replayUserMessages) {
      process.stderr.write("Error: --replay-user-messages is only supported with run or --print (-P).\n");
      process.exit(1);
    }
  }
  if (!skipModeChecks && flags.outputFormat === "stream-json") {
    if (flags.stream) {
      process.stderr.write("Error: --output-format stream-json cannot be combined with --stream.\n");
      process.exit(1);
    }
    if (flags.outputSchema !== undefined) {
      process.stderr.write("Error: --output-format stream-json cannot be combined with --output-schema.\n");
      process.exit(1);
    }
  }
  if (!skipModeChecks && flags.includePartialMessages && flags.outputFormat !== "stream-json") {
    process.stderr.write("Error: --include-partial-messages requires --output-format stream-json.\n");
    process.exit(1);
  }
  if (!skipModeChecks && flags.replayUserMessages && flags.outputFormat !== "stream-json") {
    process.stderr.write("Error: --replay-user-messages requires --output-format stream-json.\n");
    process.exit(1);
  }

  if (flags.trajectoryPath && !flags.run && !flags.print && !flags.help && !flags.version) {
    process.stderr.write("Error: --trajectory is only supported with run or --print (-P).\n");
    process.exit(1);
  }

  if (flags.exportJsonlPath && !flags.run && !flags.print && !flags.help && !flags.version) {
    process.stderr.write("Error: --export-jsonl and --export-openai are only supported with run or --print (-P).\n");
    process.exit(1);
  }

  if (flags.name !== undefined && (flags.run || flags.print)) {
    process.stderr.write("Error: --name is only supported for interactive sessions.\n");
    process.exit(1);
  }

  const pos = flags._ as string[];
  if (flags.update) {
    if (pos.length > 0) flags.updateVersion = pos[0];
    if (pos.length > 1) {
      process.stderr.write(`error: agav update accepts at most 1 argument\n`);
      process.exit(1);
    }
  }
  if (flags.agents && pos.length > 0) flags.agentsCommand = pos[0];
  if (flags.skills && pos.length > 0) flags.skillsCommand = pos[0];
  if (flags.sessions && pos.length > 0) flags.sessionsCommand = pos[0];
  if (flags.mcp && pos.length > 0) flags.mcpCommand = pos[0];
  if (flags.run && pos.length > 0) flags.runPrompt = pos.join(" ");
  if (flags.print && pos.length > 0) flags.printPrompt = pos.join(" ");
  // Recognize login/logout even when they arrive as the first positional — e.g.
  // after a `--` separator that package managers inject (`pnpm start -- login`),
  // which routes the token past the subcommand branch into positionals. Only when
  // no other subcommand is active, so an argument to another command (for example
  // `agav mcp logout <name>`) is never mistaken for the enterprise subcommand.
  const anotherSubcommand = flags.update || flags.agents || flags.skills ||
    flags.sessions || flags.mcp || flags.run || flags.job || flags.cloud || flags.workflows || flags.print || flags.appServer;
  if (!anotherSubcommand && !flags.login && !flags.logout && (pos[0] === "login" || pos[0] === "logout")) {
    flags[pos[0]] = true;
    pos.shift();
  }

  // These dispatch (and exit) before any session overlay exists, so a -c override
  // would be silently dropped. Reject instead.
  const earlyExit = flags.login ? "login" : flags.logout ? "logout" : flags.job ? "job" : flags.cloud ? "cloud" : flags.mcp ? "mcp" : flags.workflows ? "workflows" : flags.appServer ? "app-server" : "";
  const nonAgentCommand = earlyExit || (flags.agents ? "agents" : flags.skills ? "skills" : flags.sessions ? "sessions" : flags.update ? "update" : "");
  let configOptimizationMode: OptimizationMode | undefined;
  for (const { path, value } of (flags.configOverrides as ConfigOverride[] | undefined) ?? []) {
    if (path[0] !== "optimizationMode") continue;
    const mode = value as OptimizationMode; // already validated by parseConfigOverride
    configOptimizationMode = mode;
  }
  if ((flags.optimize !== undefined || configOptimizationMode !== undefined) && (nonAgentCommand || flags.revokeWindowsSandbox)) {
    const option = flags.optimize === undefined ? "-c optimizationMode" : "--cost-efficient";
    process.stderr.write(`Error: ${option} is not supported with "agav ${nonAgentCommand || "--revoke-windows-sandbox"}". Use it for interactive, run, or print mode.\n`);
    process.exit(1);
  }
  if (earlyExit && flags.configOverrides?.length) {
    const keys = (flags.configOverrides as ConfigOverride[]).map((o) => o.path.join(".")).join(", ");
    const hint = flags.login ? " Use --control-plane <url> to choose the control plane." : "";
    process.stderr.write(`Error: -c/--config is not supported with "agav ${earlyExit}" (got: ${keys}).${hint}\n`);
    process.exit(1);
  }

  if (!flags.update && !flags.agents && !flags.skills && !flags.sessions && !flags.mcp && !flags.run && !flags.job && !flags.cloud && !flags.workflows && !flags.print && !flags.login && !flags.logout && !flags.appServer && pos.length > 0) {
     process.stderr.write(`error: unexpected arguments: ${pos.join(" ")}\n`);
     process.exit(1);
  }

  return flags;
}

/** Read piped stdin input so non-interactive mode can combine it with an explicit prompt. */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8").trim();
}

/** Run non-interactive agent execution in text, json, or stream-json mode. */
export async function runPipeMode(
  prompt: string,
  config: AgavConfig,
  provider: LLMProvider,
  options: {
    trajectoryPath?: string;
    exportJsonlPath?: string;
    exportFormat?: import("./utils/sft-export.js").SftExportFormat;
    stream?: boolean;
    outputSchema?: OutputSchema;
    stdinContent?: string;
    includeDynamicContext?: boolean;
    permissionOverride?: import("./config/config.js").PermissionMode;
    allowedToolsOverride?: string[];
    outputFormat?: OutputFormat;
    inputFormat?: InputFormat;
    // Accepted as a no-op alias for #218; stream-json emits partial events by default (#1428).
    includePartialMessages?: boolean;
    replayUserMessages?: boolean;
    inputStream?: NodeJS.ReadableStream;
  } = {},
): Promise<number> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const usage: AgavRunUsage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  const {
    stream = false,
    outputSchema,
    outputFormat = "text",
    inputFormat = "text",
    replayUserMessages = false,
  } = options;
  const isStreamJsonOut = outputFormat === "stream-json";
  const isJsonOut = outputFormat === "json";
  const isStructuredOut = isStreamJsonOut || isJsonOut;
  const isStreamJsonIn = inputFormat === "stream-json";

  const emitEvent = (event: StreamOutputEvent) => {
    process.stdout.write(formatJsonLine(event));
  };
  const flushStdout = async (): Promise<boolean> => {
    if (!isStructuredOut) return true;
    try {
      const { writeStdout } = await import("./cli/sessions-cli.js");
      await writeStdout("");
      return true;
    } catch (error) {
      process.stderr.write(`Error: Failed to write output: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
  };
  const failStructured = async (message: string, reason?: string): Promise<number> => {
    const err = serializeError(message, reason);
    if (isStreamJsonOut) emitEvent(createErrorEvent(err.message, err.reason));
    if (isStructuredOut) {
      emitEvent(createResultEvent({
        status: "error",
        text: "",
        usage,
        durationMs: Date.now() - startedAtMs,
        error: err,
      }));
      await flushStdout();
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    return 1;
  };

  const stdinContent = isStreamJsonIn ? "" : (options.stdinContent ?? await readStdin());

  const { expandFileMentions } = await import("./utils/file-mentions.js");
  let expansion = { expanded: "", contentBlocks: undefined as import("./providers/types.js").ContentBlock[] | undefined, warnings: [] as string[] };
  if (prompt || !isStreamJsonIn) {
    try {
      expansion = await expandFileMentions(prompt, { cwd: process.cwd() });
    } catch (err) {
      return await failStructured(err instanceof Error ? err.message : String(err));
    }
    for (const warning of expansion.warnings) process.stderr.write(`Warning: ${warning}\n`);
  }

  let fullPrompt = expansion.expanded;
  if (stdinContent) {
    const prefix = `<stdin>\n${stdinContent}\n</stdin>\n\n`;
    fullPrompt = prefix + (expansion.expanded || "Respond to the above input.");
  }

  if (!fullPrompt && !isStreamJsonIn) {
    return await failStructured("No prompt provided. Usage: agav run \"your prompt\" or agav -P \"your prompt\"");
  }

  const [
    { createToolRegistry },
    { ConversationState },
    { clampPermissionMode },
    { runAgentLoop },
    { icons },
    { getToolLabel },
    { NO_EDITS_PROMPT, schemaRetryPrompt },
    { createOutputValidator, formatValidationErrors, validateOutput },
    { writeAgavTrajectory },
    { buildOpenAISftRecord, describeMissingReasoning, formatOpenAISftJsonl, writeSftJsonlFile },
  ] = await Promise.all([
    import("./tools/registry-factory.js"),
    import("./agent/conversation.js"),
    import("./config/org-config.js"),
    import("./agent/loop.js"),
    import("./utils/color.js"),
    import("./utils/tool-labels.js"),
    import("./agent/internal-prompts.js"),
    import("./utils/output-schema.js"),
    import("./utils/trajectory.js"),
    import("./utils/sft-export.js"),
  ]);

  const toolRegistry = createToolRegistry(config);
  // Headless execution has no session plan creation or plan context injection.
  // Do not advertise an updater that cannot work (or mutate another session's plan).
  toolRegistry.unregister("update_plan");
  const conversation = new ConversationState(!!(options.trajectoryPath || options.exportJsonlPath));
  conversation.setModel(config.model);

  let effectiveSystemPrompt = config.systemPrompt ?? "";
  if (options.includeDynamicContext) {
    const { refreshDynamicContext } = await import("./utils/system-prompt.js");
    const dynamicCtx = await refreshDynamicContext();
    if (dynamicCtx) effectiveSystemPrompt += "\n\n" + dynamicCtx;
  }

  const schemaJson = outputSchema === undefined ? undefined : JSON.stringify(outputSchema);
  const systemPrompt = schemaJson === undefined
    ? effectiveSystemPrompt
    : `${effectiveSystemPrompt}\n\nYour final response MUST be valid JSON matching this schema: ${schemaJson}. Return only the JSON value, with no markdown fences or commentary.`;

  // Clamp the headless mode (default or explicit --permission override) to the
  // org floor: `agav -P` / `agav run` must not auto-accept writes below a managed
  // deny-writes/ask policy.
  const permissionMode = clampPermissionMode(
    options.permissionOverride ?? "auto-accept",
    config.orgPermissionFloor,
  );
  let iterationsBudget = { remaining: config.maxIterations, total: config.maxIterations };
  let activeController: AbortController | null = null;

  const optimizationPolicy = resolveOptimizationPolicy(config);
  const runTurn = async (
    turnPrompt: string,
    streamText: boolean,
  ): Promise<{ finalText: string; exitCode: number; wroteStreamText: boolean; lastError?: SerializedError }> => {
    let finalText = "";
    let wroteStreamText = false;
    let exitCode = 0;
    let lastError: SerializedError | undefined;
    let madeEdits = false;
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      madeEdits = false;
      activeController = new AbortController();
      const loop = runAgentLoop({
        optimizationPolicy,
        provider,
        conversation,
        toolRegistry,
        model: config.model,
        systemPrompt,
        effort: config.effort,
        maxTokens: config.maxTokens,
        iterationsBudget: iterationsBudget,
        permissionMode,
        permissionFloor: config.orgPermissionFloor,
        // print/run mode has no human to confirm background jobs.
        headless: true,
        allowedTools: options.allowedToolsOverride,
        providerIdleTimeout: config.providerIdleTimeout,
        // Keep default text mode unchanged; wire hooks consistently across structured modes.
        ...(isStructuredOut ? { hooks: config.hooks } : {}),
        ...(isStreamJsonOut ? { liveToolOutput: true } : {}),
        ...(isStreamJsonIn ? { signal: activeController.signal } : {}),
      });

      try {
        for await (const event of loop) {
          if (event.type === "usage") {
            usage.input_tokens += event.inputTokens;
            usage.output_tokens += event.outputTokens;
            usage.cache_read_tokens += event.cacheReadTokens ?? 0;
            usage.cache_write_tokens += event.cacheWriteTokens ?? 0;
          } else if (event.type === "assistant_message_complete") {
            finalText = event.text;
          } else if (event.type === "tool_call_start") {
            if (event.toolName === "edit_file" || event.toolName === "write_file") {
              madeEdits = true;
            }
          } else if (event.type === "error") {
            lastError = serializeError(event.error, event.reason);
            exitCode = 1;
          }

          if (isStreamJsonOut) {
            emitEvent(mapAgentEvent(event));
            continue;
          }
          if (isJsonOut) {
            if (event.type === "failover") process.stderr.write(`  ${icons.warning} ${event.message}\n`);
            continue;
          }

          switch (event.type) {
            case "streaming_text":
              if (streamText) {
                process.stdout.write(event.text);
                wroteStreamText = true;
              }
              break;
            case "tool_call_start":
              process.stderr.write(`  ${icons.pending} ${getToolLabel(event.toolName)}...\n`);
              break;
            case "tool_result":
              if (event.isError) {
                process.stderr.write(`  ${icons.error} ${getToolLabel(event.toolName)}: ${event.output.slice(0, 100)}\n`);
              } else {
                process.stderr.write(`  ${icons.success} ${getToolLabel(event.toolName)}\n`);
              }
              break;
            case "compacted":
              process.stderr.write(`  ${icons.warning} Auto-compacted: ${event.droppedCount} messages summarized\n`);
              break;
            case "retry":
              process.stderr.write(`  ${icons.warning} ${event.message}\n`);
              break;
            case "failover":
              process.stderr.write(`  ${icons.warning} ${event.message}\n`);
              break;
            case "error":
              process.stderr.write(`Error: ${event.error.message}\n`);
              break;
          }
        }
      } finally {
        activeController = null;
      }

      // If the agent made edits or errored out, we're done
      if (madeEdits || exitCode !== 0 || attempt >= maxRetries) break;

      // Only re-prompt for edits if the user's prompt (not piped content) implies a change
      const expectsEdits = /\b(fix|patch|change|update|modify|edit|write|add|remove|delete|refactor|implement|create|replace|rewrite|migrate)\b/.test(turnPrompt.toLowerCase());
      if (!expectsEdits) break;

      // Stop instead of queuing another agent request once the allowance is exhausted.
      if (iterationsBudget.remaining <= 0) {
        if (!isStructuredOut) {
          process.stderr.write(`  ${icons.warning} Iteration budget exhausted (--max-turns=${config.maxIterations}); skipping no-edit retry.\n`);
        }
        lastError = { message: `Iteration budget exhausted (--max-turns=${config.maxIterations}).`, reason: "iterations_exhausted" };
        if (isStreamJsonOut) emitEvent(createErrorEvent(lastError.message, lastError.reason));
        exitCode = 1;
        break;
      }

      // Re-prompt: agent analyzed but didn't edit
      if (!isStructuredOut) {
        process.stderr.write(`  ${icons.warning} No edits made — re-prompting (attempt ${attempt + 2}/${maxRetries + 1})...\n`);
      }
      conversation.addInternalUserMessage(NO_EDITS_PROMPT);
    }

    return { finalText, exitCode, wroteStreamText, lastError };
  };

  const executeSingleTurn = async (
    rawPrompt: string,
    messageText: string,
    contentBlocks?: import("./providers/types.js").ContentBlock[],
    emitTurnResult = true,
  ): Promise<{ exitCode: number; text: string; error?: SerializedError }> => {
    const turnStartedAt = Date.now();
    conversation.addUserMessage(messageText, contentBlocks, undefined, rawPrompt);
    if (isStreamJsonOut && replayUserMessages) {
      emitEvent(createUserMessageEvent(rawPrompt));
    }

    // Schema output must stay buffered so an invalid first attempt never contaminates stdout.
    let result = await runTurn(rawPrompt, !isStructuredOut && stream && outputSchema === undefined);
    let structuredOutput: unknown;
    let error = result.lastError;
    let exitCode = result.exitCode;

    if (exitCode === 0 && outputSchema !== undefined) {
      let validate;
      try {
        validate = createOutputValidator(outputSchema);
      } catch (err) {
        const msg = `Invalid JSON Schema: ${err instanceof Error ? err.message : String(err)}`;
        error = serializeError(msg);
        exitCode = 1;
        if (!isStructuredOut) process.stderr.write(`Error: ${msg}\n`);
      }

      if (validate) {
        let validation = validateOutput(result.finalText, validate);
        if (!validation.valid) {
          const details = formatValidationErrors(validation);
          if (iterationsBudget.remaining <= 0) {
            const msg = `Response failed JSON Schema validation: ${details}. Iteration budget exhausted (--max-turns=${config.maxIterations}); skipping schema-correction retry.`;
            error = serializeError(msg, "iterations_exhausted");
            exitCode = 1;
            if (!isStructuredOut) process.stderr.write(`Error: ${msg}\n`);
          } else {
            if (!isStructuredOut) process.stderr.write(`Schema validation failed; retrying once: ${details}\n`);
            conversation.addInternalUserMessage(schemaRetryPrompt(details));
            result = await runTurn(rawPrompt, false);
            exitCode = result.exitCode;
            error = result.lastError;
            if (exitCode === 0) validation = validateOutput(result.finalText, validate);
          }
        }

        if (exitCode === 0) {
          if (!validation.valid) {
            const msg = `Response failed JSON Schema validation after retry: ${formatValidationErrors(validation)}`;
            error = serializeError(msg);
            exitCode = 1;
            if (!isStructuredOut) process.stderr.write(`Error: ${msg}\n`);
          } else {
            structuredOutput = validation.value;
            if (!isStructuredOut) process.stdout.write(`${JSON.stringify(validation.value)}\n`);
          }
        }
      }
    } else if (!isStructuredOut && exitCode === 0) {
      if (stream && result.wroteStreamText) {
        process.stdout.write("\n");
      } else if (result.finalText) {
        process.stdout.write(result.finalText + "\n");
      }
    }

    if (emitTurnResult && isStructuredOut) {
      emitEvent(createResultEvent({
        status: exitCode === 0 ? "success" : "error",
        text: result.finalText,
        usage,
        durationMs: Date.now() - turnStartedAt,
        error,
        structuredOutput,
      }));
    }
    return { exitCode, text: result.finalText, error };
  };

  const execute = async (): Promise<number> => {
    if (!isStreamJsonIn) {
      return (await executeSingleTurn(prompt, fullPrompt, expansion.contentBlocks)).exitCode;
    }

    const { createInterface } = await import("node:readline");
    const rl = createInterface({
      input: options.inputStream ?? process.stdin,
      crlfDelay: Infinity,
    });

    const messageQueue: Array<{
      rawPrompt: string;
      messageText: string;
      contentBlocks?: import("./providers/types.js").ContentBlock[];
    }> = [];
    let shutdownRequested = false;
    let runningTurn = false;
    let activeTurnPromise: Promise<void> | null = null;
    let lastExitCode = 0;
    let lastResultText = "";
    let lastResultError: SerializedError | undefined;

    const handleCommand = async (command: string, args?: string) => {
      const normalized = command.replace(/^\//, "").toLowerCase();
      if (normalized === "clear") {
        conversation.clear();
        if (isStreamJsonOut) emitEvent(createCommandEvent("/clear"));
      } else if (normalized === "compact") {
        const compacted = await conversation.compactIfNeeded(true);
        if (isStreamJsonOut) {
          emitEvent({ v: STREAM_JSON_VERSION, type: "compacted", droppedCount: compacted.droppedCount });
        }
      } else {
        const err = `Unsupported headless command: ${command}${args ? ` ${args}` : ""}`;
        lastExitCode = 1;
        lastResultError = serializeError(err);
        if (isStreamJsonOut) emitEvent(createErrorEvent(err));
        else if (!isJsonOut) process.stderr.write(`Error: ${err}\n`);
      }
    };

    const startDrain = () => {
      if (runningTurn || shutdownRequested) return;
      runningTurn = true;
      activeTurnPromise = (async () => {
        try {
          while (messageQueue.length > 0 && !shutdownRequested) {
            const next = messageQueue.shift()!;
            iterationsBudget = { remaining: config.maxIterations, total: config.maxIterations };
            const turn = await executeSingleTurn(next.rawPrompt, next.messageText, next.contentBlocks, isStreamJsonOut);
            lastResultText = turn.text;
            lastResultError = turn.error;
            if (turn.exitCode !== 0) lastExitCode = turn.exitCode;
          }
        } finally {
          runningTurn = false;
          activeTurnPromise = null;
        }
      })();
    };

    if (fullPrompt) {
      messageQueue.push({ rawPrompt: prompt, messageText: fullPrompt, contentBlocks: expansion.contentBlocks });
      startDrain();
    }

    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;

      const parsed = parseStreamInputLine(line);
      if (!parsed.ok) {
        lastExitCode = 1;
        lastResultError = serializeError(parsed.error);
        if (isStreamJsonOut) emitEvent(createErrorEvent(parsed.error));
        else if (!isJsonOut) process.stderr.write(`Error: ${parsed.error}\n`);
        continue;
      }

      const input = parsed.event;
      if (input.type === "control") {
        if (input.action === "abort") {
          activeController?.abort(new Error("Aborted by control message"));
        } else if (input.action === "shutdown") {
          shutdownRequested = true;
          activeController?.abort(new Error("Shutdown requested"));
          rl.close();
          break;
        }
        continue;
      }

      if (input.type === "command") {
        if (activeTurnPromise) await activeTurnPromise;
        await handleCommand(input.command, input.args);
        continue;
      }

      // Queue all message events sequentially so back-to-back inputs never drop.
      messageQueue.push({ rawPrompt: input.text, messageText: input.text });
      startDrain();
    }

    if (activeTurnPromise) await activeTurnPromise;
    if (isJsonOut) {
      emitEvent(createResultEvent({
        status: lastExitCode === 0 ? "success" : "error",
        text: lastResultText,
        usage,
        durationMs: Date.now() - startedAtMs,
        error: lastResultError,
      }));
    }
    return lastExitCode;
  };

  let exitCode: number;
  try {
    exitCode = await execute();
  } catch (error) {
    if (!options.trajectoryPath && !options.exportJsonlPath) {
      await flushStdout();
      throw error;
    }
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    exitCode = 1;
  }
  if (!(await flushStdout())) exitCode = 1;
  if (options.trajectoryPath) {
    try {
      await writeAgavTrajectory(options.trajectoryPath, {
        model: config.model,
        provider: config.provider,
        startedAt,
        finishedAt: new Date().toISOString(),
        usage,
        messages: conversation.getTranscript(),
      });
    } catch (error) {
      process.stderr.write(`Error: Failed to write trajectory: ${error instanceof Error ? error.message : String(error)}\n`);
      exitCode = 1;
    }
  }
  if (options.exportJsonlPath) {
    try {
      const { record, reasoning } = buildOpenAISftRecord(conversation.getTranscript(), {
        format: options.exportFormat,
        systemPrompt: conversation.getSystemPrompt(),
        tools: conversation.getTools(),
      });
      if (record) {
        await writeSftJsonlFile(options.exportJsonlPath, formatOpenAISftJsonl([record]));
        const reasoningWarning = options.exportFormat !== "openai" && describeMissingReasoning(reasoning);
        if (reasoningWarning) process.stderr.write(`Warning: ${reasoningWarning}\n`);
      } else {
        process.stderr.write("No trainable assistant turn; JSONL output was not written.\n");
        exitCode = 1;
      }
    } catch (error) {
      process.stderr.write(`Error: Failed to write JSONL export: ${error instanceof Error ? error.message : String(error)}\n`);
      exitCode = 1;
    }
  }
  return exitCode;
}

let startupFinished = false;

/**
 * Whether provider/model resolution finished. Lets the top-level handler in
 * cli.tsx avoid blaming a mid-session crash on startup.
 */
export function hasStartupFinished(): boolean {
  return startupFinished;
}

export async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const startupCwd = process.cwd();

  let exitCode = 0;
  if (typeof flags.cwd === "string") {
    const { resolve } = await import("node:path");
    const { statSync } = await import("node:fs");
    const targetDir = resolve(process.cwd(), flags.cwd);

    let isDir = false;
    try {
      isDir = statSync(targetDir).isDirectory();
    } catch {
      // Ignored, isDir remains false
    }

    if (isDir) {
      try {
        process.chdir(targetDir);
      } catch (error) {
        process.stderr.write(`error: unable to access directory ${flags.cwd}\n`);
        exitCode = 1;
        if (!flags.help) process.exit(1);
      }
    } else {
      process.stderr.write(`error: directory does not exist or is not a directory: ${flags.cwd}\n`);
      exitCode = 1;
      if (!flags.help) process.exit(1);
    }
  }

  if (flags.help) {
    console.log(`
  Agav — terminal-native AI agent

  Usage
    $ agav [options]
    $ agav run "prompt"            Non-interactive agent mode (CI/scripting)
    $ agav update                  Update to the latest version
    $ agav agents [command]        Manage service agents
    $ agav skills [command]        Manage skills
    $ agav sessions list [--json] [-n N]  List saved sessions, most recent first
    $ agav sessions show <id-or-prefix> [--json]  Show saved session metadata
    $ agav sessions export <id|--all> [-o path] [--sanitize] [--format jsonl|openai]  Export training JSONL
    $ agav sessions rename <id-or-prefix> <name>  Rename a saved session
    $ agav sessions delete <id> [--dry-run]  Delete a saved session (alias: rm)
    $ agav mcp list [--json]       List configured MCP servers without connecting
    $ agav mcp auth <name>         Sign in to an OAuth-protected MCP server
    $ agav mcp logout <name>       Remove cached MCP OAuth credentials
    $ agav workflows help          Background JSON/YAML tool/approval/job workflows (opt-in)
    $ agav job tick                Evaluate due background schedules once and exit
    $ agav app-server --stdio      Start JSON-RPC 2.0 server over stdio
    $ agav --print "prompt"
    $ cat file | agav -P "explain this"

  Options
    --provider, -p       LLM provider: anthropic, openai, openrouter, nvidia, deepseek, gemini, vertex-ai, or ollama (default: anthropic)
    --model, -m          Model name (default: claude-sonnet-4-20250514 / gpt-4o / llama3.2)
    --fallback-model <model>
                         Fallback model used after 429, 529, 5xx, or network failures.
                         Accepts a model ID, the fast/deep alias, or provider:model
                         (for example openai:gpt-5.4-mini) to switch provider.
    --name <title>       Set initial name for the session
    --cwd <dir>          Set the working directory for the session
    --effort             Reasoning effort: minimal, low, medium, high, or max (default: high)
    --cost-efficient     Enable cost-efficient (Lean) mode for this invocation (interactive, run, or print).
                         Also accepts -c optimizationMode=lean. Flags are never saved.
                         Without a flag, uses ~/.agav/config.json (never workspace config);
                         unset preserves existing behavior.
    --ollama-host        Ollama host (default: localhost)
    --ollama-port        Ollama port (default: 11434)
    --ollama-endpoint    Full Ollama base URL, e.g. http://192.168.1.5:11434
    --ollama-api-key     API key for Ollama (sets Authorization: Bearer header)
    --print, -P          Non-interactive mode: run prompt, print result, exit
    --stream             Stream text to stdout in real time with --print
    --output-format <f>  Headless output format: text, json, or stream-json (default: text)
                         stream-json emits one v:1 JSON object per line on stdout (stderr for diagnostics):
                           streaming_text {text} | thinking {text} | assistant_message_complete {text}
                           tool_call_start {toolName, toolCallId} | tool_call_input_delta {toolCallId, argsJson}
                           tool_output {toolCallId, output} | tool_result {toolName, toolCallId?, output, isError, diffLines?}
                           hook_start {hook, toolName, toolCallId} | hook_end {hook, toolName, toolCallId, hasOutput, output?}
                           usage {inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?}
                           retry {message, delayMs?, reason?, attempt?, maxRetries?}
                           failover {message, reason, from, to}
                           compacted {droppedCount} | planning {plan} | steer_applied {directives}
                           turn_complete {stepLimit?} | error {error: {message, reason?}}
                           result {status: "success"|"error", text, usage, durationMs, error?}
                         Cannot be combined with --stream or --output-schema.
    --input-format <f>   Headless stdin format: text or stream-json (default: text)
                         stream-json accepts NDJSON: message {text} | command {command, args?} | control {action: "abort"|"shutdown"}
    --include-partial-messages
                         Accepted with stream-json (streaming_text/thinking are emitted directly)
    --replay-user-messages
                         Re-emit user inputs as {v:1, type:"message", role:"user", text} in stream-json mode
    --output-schema      Require pipe-mode output to match an inline JSON Schema or @file
    --openai-api         OpenAI API mode: responses or chat (default: responses)
    --permission         JSON tool permissions for run mode only (or set AGAV_PERMISSION
                         env var); does NOT set the interactive session permission mode
    --resume, -r [id]    Resume a session (list if no id, prefix match if given)
    --auto-accept, -y    Session permission mode: auto-accept (skip tool confirmations)
    --deny-writes        Session permission mode: deny-writes (block write operations)
                         The session mode persists across resumes; change it in-session
                         with /permission. Resuming without -y/--deny-writes keeps the
                         saved mode.
    --sandbox-required   Refuse run_command calls that would run without an OS-level sandbox
    --sandbox-network <deny|allow>
                         Default allow uses host networking. deny blocks direct off-host networking;
                         macOS permits host-local TCP/IP and Unix sockets; Linux permits loopback
                         only within the same invocation, not host-local services.
                         Aliases: --sandbox-no-network, --sandbox-allow-network
    --revoke-windows-sandbox
                         Windows: remove the permission entries the opt-in
                         windowsSandbox backend added to workspaces, then exit
    --help, -h           Show this help
    --version, -v        Show version
    --trajectory <path> Export run/print transcript, token usage, and timing as JSON
    --export-jsonl <path> Export distillation JSONL with available reasoning
    --export-openai <path> Export strict OpenAI supervised fine-tuning JSONL without reasoning
    --max-turns <number> Cap agent-loop model requests per prompt (interactive, print, and run)
                         Shared allowance for subagents, native agents, and skills;
                         continuations and retries retain it, new prompts reset it.
                         Tool execution itself does not spend an additional turn.
    --search             Enable web search tool for this session
    --config, -c k=v     Override one config value for this session (repeatable).
                         Layers over config files and env; dedicated flags win.
                         Supports dotted paths: -c theme.promptColor=blue.
                         Values are session-only and never saved to config.json.

  Agent Commands
    $ agav agents list             List installed agents
    $ agav agents install <url>    Install agent from git URL or local path
    $ agav agents remove <name>    Uninstall an agent
    $ agav agents enable <name>    Enable an agent
    $ agav agents disable <name>   Disable an agent

  Skill Commands
    $ agav skills list             List all skills (bundled, global, project)
    $ agav skills add <url|path>   Install a skill from a URL or local path
    $ agav skills remove <name>    Uninstall a global skill
    $ agav skills disable <name>   Disable a skill (bundled skills included)
    $ agav skills enable <name>    Re-enable a disabled skill
    $ agav skills info <name>      Show a skill's details (disabled skills too)
    $ agav skills clear            Remove all user-installed skills

  Examples
    $ agav
    $ agav --provider openai --model gpt-4o
    $ agav -c effort=low -c maxIterations=200
    $ agav --provider vertex-ai --model vertex/gemini-3.5-flash
    $ agav run "review the code in src/"
    $ agav run --permission '{"bash":"deny"}' "check for security issues"
    $ agav -P "what does this project do?"
    $ agav -P --stream "explain this repository"
    $ cat error.log | agav -P "explain this error"
    $ agav agents install https://github.com/user/repo/agents/jira
    $ agav agents list
`);
    process.exit(exitCode);
  }

  if (flags.version) {
    const { VERSION } = await import("./version.js");
    console.log(VERSION);
    process.exit(0);
  }

  // Remove the ACEs the opt-in Windows sandbox recorded. No provider or TUI needed.
  if (flags.revokeWindowsSandbox) {
    if (process.platform !== "win32") {
      process.stderr.write("error: --revoke-windows-sandbox is only available on Windows\n");
      process.exit(1);
    }
    const { revokeWindowsSandboxGrants } = await import("./utils/windows-sandbox.js");
    try {
      const { revoked, failed } = revokeWindowsSandboxGrants();
      for (const path of revoked) console.log(`Revoked: ${path}`);
      for (const { path, error } of failed) process.stderr.write(`Failed: ${path}: ${error}\n`);
      if (revoked.length === 0 && failed.length === 0) console.log("No Windows sandbox permission entries are recorded.");
      process.exit(failed.length > 0 ? 1 : 0);
    } catch (error) {
      process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  }

  // Force update: agav update
  if (flags.update) {
    const { forceUpdate } = await import("./utils/auto-update.js");
    const targetVersion = typeof flags.updateVersion === "string" ? flags.updateVersion : undefined;
    const ok = await forceUpdate(targetVersion);
    process.exit(ok ? 0 : 1);
    return;
  }

  // MCP commands do not require an LLM provider or a running TUI.
  if (flags.mcp) {
    const { runMCPCommand } = await import("./cli/mcp-cli.js");
    const args = (flags._ as string[]).slice(1);
    if (typeof flags.delegatedSeparatorIndex === "number") {
      args.splice(Math.max(0, flags.delegatedSeparatorIndex - 1), 0, "--");
    }
    const exitCode = await runMCPCommand(flags.mcpCommand, args);
    process.exit(exitCode);
    return;
  }

  // Foreground workflows need neither an LLM provider nor the interactive host.
  if (flags.workflows) {
    const { isWorkflowHelp, runWorkflowsCli } = await import("./cli/workflows-cli.js");
    if (isWorkflowHelp(flags._ as string[])) {
      process.exitCode = await runWorkflowsCli(flags._ as string[]);
      return;
    }
    const { clampPermissionMode } = await import("./config/org-config.js");
    const config = await loadConfig();
    // Clamp to the org floor: `-y` must not loosen a managed permission policy.
    if (flags.autoAccept) config.permissionMode = clampPermissionMode("auto-accept", config.orgPermissionFloor);
    if (flags.denyWrites) config.permissionMode = "deny-writes";
    if (flags.sandboxRequired) config.sandboxRequired = true;
    if (flags.sandboxNetwork) config.sandboxNetwork = flags.sandboxNetwork;
    process.exitCode = await runWorkflowsCli([...(flags._ as string[])], { config });
    return;
  }

  // Sign-in does not require an LLM provider or a running TUI. `/login` routes
  // between the consumer Agav account (explicit --key / --consumer; --account for
  // logout) and enterprise enrollment (everything else), using one shared,
  // option-aware parser so an enterprise option's VALUE is never mistaken for a
  // consumer key.
  if (flags.login || flags.logout) {
    // Pass the remaining positionals UNCHANGED (the consumed subcommand is never
    // among them). Do NOT filter stray "login"/"logout" tokens: a malformed
    // command like `agav logout login --key` must be rejected as an unexpected
    // operand, not silently reinterpreted into a credential-clearing action.
    const args = flags._ as string[];
    const { parseConsumerArgs } = await import("./account/account-login.js");
    const parsedConsumer = parseConsumerArgs(args);
    // A bare agav_sk_ operand / unknown consumer flag is a parse error; surface it.
    if ("error" in parsedConsumer) {
      console.error(parsedConsumer.error);
      process.exit(1);
      return;
    }
    // Routing differs by verb: `agav login` defaults to the CONSUMER account
    // (parser default); `agav logout` defaults to ENTERPRISE, with consumer
    // sign-out requiring an explicit --account/--consumer flag.
    const explicitConsumer = /(^|\s)--(account|consumer)(\s|$)/.test(args.join(" "));
    const isConsumer = flags.logout ? explicitConsumer : parsedConsumer.consumer;

    if (isConsumer) {
      const { runConsumerLoginCli } = await import("./cli/account-cli.js");
      const exitCode = await runConsumerLoginCli(flags.logout ? "logout" : "login", args);
      process.exit(exitCode);
      return;
    }

    const { runLoginCommand } = await import("./cli/login-cli.js");
    const exitCode = await runLoginCommand(flags.logout ? "logout" : "login", args);
    process.exit(exitCode);
    return;
  }

  // Headless background jobs: agav job <command>
  if (flags.job) {
    const { runJobCli } = await import("./cli/job-cli.js");
    process.exit(await runJobCli([...(flags._ as string[])]));
    return;
  }

  // Remote Agav Cloud platform sessions: agav cloud <command>
  if (flags.cloud) {
    const { runCloudCli } = await import("./cli/cloud-cli.js");
    process.exit(await runCloudCli([...(flags._ as string[])]));
    return;
  }

  // Agent management: agav agents <command>
  if (flags.agents) {
    const { runAgentsCommand } = await import("./cli/agents-cli.js");
    const agentsCommand = typeof flags.agentsCommand === "string" ? flags.agentsCommand : undefined;
    const delegatedArgs = (flags._ as string[]).slice(1);
    if (typeof flags.delegatedSeparatorIndex === "number") {
      delegatedArgs.splice(Math.max(0, flags.delegatedSeparatorIndex - 1), 0, "--");
    }
    const exitCode = await runAgentsCommand(agentsCommand, delegatedArgs);
    process.exit(exitCode);
    return;
  }

  // Skill management: agav skills <command>
  if (flags.skills) {
    const { runSkillsCommand } = await import("./cli/skills-cli.js");
    const skillsCommand = typeof flags.skillsCommand === "string" ? flags.skillsCommand : undefined;
    const delegatedArgs = (flags._ as string[]).slice(1);
    if (typeof flags.delegatedSeparatorIndex === "number") {
      delegatedArgs.splice(Math.max(0, flags.delegatedSeparatorIndex - 1), 0, "--");
    }
    const exitCode = await runSkillsCommand(skillsCommand, delegatedArgs);
    process.exit(exitCode);
    return;
  }

  // Session management: agav sessions <command>
  if (flags.sessions) {
    const { runSessionsCommand } = await import("./cli/sessions-cli.js");
    const sessionsCommand = typeof flags.sessionsCommand === "string" ? flags.sessionsCommand : undefined;
    const delegatedArgs = (flags._ as string[]).slice(1);
    const exitCode = await runSessionsCommand(sessionsCommand, delegatedArgs);
    process.exit(exitCode);
    return;
  }

  // Long-lived JSON-RPC server for desktop/IDE clients: agav app-server --stdio
  if (flags.appServer) {
    const { runAppServerCommand } = await import("./app-server/stdio.js");
    const exitCode = await runAppServerCommand([...(flags._ as string[])]);
    process.exit(exitCode);
    return;
  }


  const [
    { tempOutputManager },
    { createProvider },
    { markCleanExit, markCleanExitSync },
    { loadTheme },
    { loadKeybindings, setKeyHintCapabilities },
    { dim },
    { stopAllA2AAgents },
    { createOutputValidator, loadOutputSchema },
    {
      defaultModelForProvider,
      isProviderName,
      noProviderCredentialsError,
      providerConfigurationError,
      resolveInitialSessionName,
      resolveResumePermissionMode,
      resolveStartupSelection,
      selectConfiguredProvider,
    },
    { fallbackConfigurationError },
    { applyGatewayToken, applyOrgConfig, clampPermissionMode, loadOrgPolicy },
  ] = await Promise.all([
    import("./utils/temp-output.js"),
    import("./providers/registry.js"),
    import("./config/session-state.js"),
    import("./config/theme.js"),
    import("./config/keybindings.js"),
    import("./utils/color.js"),
    import("./agents/a2a-client.js"),
    import("./utils/output-schema.js"),
    import("./config/startup.js"),
    import("./config/fallback.js"),
    import("./config/org-config.js"),
  ]);

  tempOutputManager.pruneStale();

  // Auto-update check (silent on failure, skipped in CI/pipe mode)
  try {
    const { checkAndUpdate } = await import("./utils/auto-update.js");
    await checkAndUpdate(startupCwd);
  } catch {
    // Never block startup on update failures
  }

  let outputSchema: OutputSchema | undefined;
  if (flags.print && typeof flags.outputSchema === "string") {
    try {
      outputSchema = await loadOutputSchema(flags.outputSchema);
      createOutputValidator(outputSchema);
    } catch (error) {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  }

  const config = await loadConfig();
  const keybindings = await loadKeybindings();

  // Interactive sessions show startup warnings in the notice row; other modes
  // have no UI for them, so they go to stderr straight away.
  let startupWarning: string | undefined;
  const warnAtStartup = (message: string) => {
    if (flags.print || flags.run || !process.stdin.isTTY) process.stderr.write(message);
    else startupWarning = (startupWarning ?? "") + message;
  };
  // If startup exits before the UI renders (for example no credentials because
  // config.json was ignored), the held warnings would be lost: print them then.
  const flushStartupWarning = () => {
    if (startupWarning) process.stderr.write(startupWarning);
  };
  process.once("exit", flushStartupWarning);
  // A config file that exists but does not parse is ignored, never silently.
  const configFileWarning = formatConfigFileWarning(getConfigFileProblems());
  if (configFileWarning) warnAtStartup(`Warning: ${configFileWarning}\n`);

  // -c/--config: session-only overlays over config files/env. Provider/model overrides
  // also pin against the last-session restore (but skip --model's catalog routing).
  const configOverrides = flags.configOverrides as ConfigOverride[] | undefined;

  // Original pairing, captured before -c rewrites it: the startup resolver compares
  // against this to detect a provider change and re-pick the model.
  const providerBeforeOverrides = config.provider;
  const modelBeforeOverrides = config.model;

  const optimize = flags.optimize as OptimizationMode | undefined;
  const invocationOverrides: ConfigOverride[] = [...(configOverrides ?? [])];
  if (optimize !== undefined) {
    invocationOverrides.push({ path: ["optimizationMode"], value: optimize, optimizationSource: "--cost-efficient" });
  }
  if (typeof flags.fallbackModel === "string") {
    // Dedicated flags outrank -c. Register the effective value as a session-only
    // overlay so worker handoff, later loadConfig() calls and saveConfig() all
    // preserve its precedence and lifetime.
    invocationOverrides.push({ path: ["fallbackModel"], value: flags.fallbackModel });
  }
  if (invocationOverrides.length) {
    // Keep both invocation settings visible to later loadConfig() consumers.
    setSessionConfigOverrides({
      entries: invocationOverrides,
      apply: (cfg) => applyConfigOverrides(cfg, invocationOverrides),
    });
    applyConfigOverrides(config, invocationOverrides);
    // Same as loadConfig's tail: an override may carry a raw `~`.
    if (config.vertexAICredentialsPath) {
      config.vertexAICredentialsPath = expandHome(config.vertexAICredentialsPath);
    }
    // Org policy outranks every CLI layer — re-run loadConfig's org tail so -c cannot
    // overwrite pins, the permission floor, the allowedTools merge, or gateway auth.
    const org = await loadOrgPolicy();
    applyOrgConfig(config, org.config);
    applyGatewayToken(config, org.config, org.gatewayToken);
    // Interactive only; print/run output stays machine-readable.
    if (configOverrides?.length && !flags.print && !flags.run && process.stdin.isTTY) {
      process.stderr.write(dim(`  session overrides: ${describeConfigOverrides(configOverrides)}\n`));
    }
  }
  const configOverrideProvider = configOverrides?.some((o) => o.path.length === 1 && o.path[0] === "provider")
    ? config.provider : undefined;
  const configOverrideModel = configOverrides?.some((o) => o.path.length === 1 && o.path[0] === "model")
    && typeof config.model === "string" && config.model
    ? config.model : undefined;

  let cliProvider: ProviderName | undefined;
  if (typeof flags.provider === "string") {
    const p = flags.provider;
    if (!isProviderName(p)) {
      console.error(`Unknown provider: ${p}. Use "anthropic", "openai", "openrouter", "gemini", "vertex-ai", or "ollama".`);
      process.exit(1);
    }
    cliProvider = p;
  } else if (configOverrideProvider !== undefined && isProviderName(configOverrideProvider)) {
    cliProvider = configOverrideProvider;
  }

  // When the organization policy allows exactly one provider and the user did not
  // name one, treat that provider as the selection. This keeps the single allowed
  // provider authoritative through startup routing, so an in-policy --model does
  // not get re-routed to a disallowed provider by the model catalog.
  if (!cliProvider && config.orgAllowedProviders?.length === 1) {
    cliProvider = config.orgAllowedProviders[0];
  }

  // Apply explicit CLI connection overrides last so they win over config and environment defaults.
  if (typeof flags.openaiApi === "string" && (flags.openaiApi === "chat" || flags.openaiApi === "responses")) {
    config.openaiApi = flags.openaiApi;
  }
  if (typeof flags.ollamaEndpoint === "string" && flags.ollamaEndpoint) {
    config.ollamaEndpoint = flags.ollamaEndpoint as string;
  }
  if (typeof flags.ollamaHost === "string" && flags.ollamaHost) {
    config.ollamaHost = flags.ollamaHost as string;
  }
  if (typeof flags.ollamaPort === "number") {
    config.ollamaPort = flags.ollamaPort;
  }
  if (typeof flags.ollamaApiKey === "string" && flags.ollamaApiKey) {
    config.ollamaApiKey = flags.ollamaApiKey as string;
  }
  if (typeof flags.effort === "string") {
    if (!isEffortLevel(flags.effort)) {
      console.error(`Unknown effort level: ${flags.effort}. Use ${EFFORT_LEVELS.map((e) => `"${e}"`).join(", ")}.`);
      process.exit(1);
    }
    config.effort = flags.effort;
  }
  if (flags.providerIdleTimeout !== undefined) {
    config.providerIdleTimeout = flags.providerIdleTimeout === null ? undefined : flags.providerIdleTimeout;
  }
  if (flags.search === true) {
    config.search = true;
  }
  if (typeof flags.fallbackModel === "string") {
    config.fallbackModel = flags.fallbackModel;
  }

  if (!config.systemPrompt) {
    const { buildSystemPrompt } = await import("./utils/system-prompt.js");
    config.systemPrompt = await buildSystemPrompt();
  }

  if (flags.autoAccept) {
    // Clamp to the org floor: `-y` must not loosen a managed permission policy.
    config.permissionMode = clampPermissionMode("auto-accept", config.orgPermissionFloor);
  } else if (flags.denyWrites) {
    config.permissionMode = "deny-writes";
  }

  if (flags.sandboxRequired) {
    config.sandboxRequired = true;
  }
  if (flags.sandboxNetwork) {
    config.sandboxNetwork = flags.sandboxNetwork;
  }
  {
    const { setSandboxRequired, setSandboxNetwork, setWindowsSandboxEnabled, detectSandboxBackend } = await import("./utils/sandbox.js");
    const { applySandboxRequiredPolicy } = await import("./utils/sandbox-startup.js");
    // Before the sandboxRequired check, so detection sees the opt-in backend.
    setWindowsSandboxEnabled(config.windowsSandbox === true);
    // D1: warn, don't refuse to start; run_command enforces per invocation.
    applySandboxRequiredPolicy({
      flagSet: flags.sandboxRequired === true,
      configValue: config.sandboxRequired,
      detectBackend: detectSandboxBackend,
      setRequired: setSandboxRequired,
      warn: warnAtStartup,
    });
    setSandboxNetwork(config.sandboxNetwork === "deny" ? "deny" : "allow");
  }

  loadTheme(config.theme);

  // Resolve an optional resume target before rendering so the app starts with restored context.
  let resumeMessages: import("./providers/types.js").Message[] | undefined;
  let resumeSessionId: string | undefined;
  let resumeTokenUsage: import("./config/history.js").SessionTokenUsage | undefined;
  let resumeUsageAttribution: import("./utils/usage-attribution.js").UsageAttribution | undefined;
  let resumeCompacted: boolean | undefined;
  let resumeSessionName: string | undefined;
  let resumeRuntime: import("./config/history.js").SessionRecord["runtime"];
  let resumePermissionMode: import("./config/config.js").PermissionMode | undefined;
  let resumeDraft: string | undefined;
  let resumeSelection: import("./config/history.js").SessionRecord | undefined;

  if (flags.resume) {
    const { listResumableSessions, loadResumableSession } = await import("./sessions/history.js");
    const sessions = await listResumableSessions(flags.resume === true ? undefined : String(flags.resume));

    if (flags.resume === true) {
      if (sessions.length === 0) {
        console.error("\n  No saved sessions found.\n");
        process.exit(0);
      }
      const { pickSession, START_NEW_SESSION } = await import("./utils/session-picker.js");
      const picked = await pickSession(sessions);
      if (!picked) {
        process.exit(0);
      }
      // "Start new" leaves every resume* value unset, so startup continues
      // exactly as if --resume had not been passed.
      if (picked !== START_NEW_SESSION) {
        const session = await loadResumableSession(picked.id);
        if (!session) {
          console.error("\n  Failed to load session.\n");
          process.exit(1);
        }
        resumeMessages = session.messages;
        resumeSessionId = session.id;
        resumeTokenUsage = session.tokenUsage;
        resumeUsageAttribution = session.usageAttribution;
        resumeCompacted = session.compacted;
        resumeSessionName = session.name;
        resumeRuntime = session.runtime;
        resumePermissionMode = session.permissionMode;
        resumeDraft = session.draft;
        resumeSelection = session;
      }
    } else {
      // ID prefix given — find matching session
      const lookup = resolveResumeLookup(sessions, flags.resume);
      if (lookup.kind === "ambiguous") {
        console.error(`\n  Ambiguous session ID prefix "${lookup.prefix}". Use a longer ID.\n`);
        process.exit(1);
      }
      if (lookup.kind !== "match") {
        const prefix = lookup.kind === "not_found" ? lookup.prefix : String(flags.resume);
        console.error(`\n  No session matching "${prefix}". Use --resume to list all.\n`);
        process.exit(1);
      }
      const session = await loadResumableSession(lookup.session.id);
      if (!session) {
        console.error(`\n  Failed to load session ${lookup.session.id}.\n`);
        process.exit(1);
      }
      console.error(`\n  Resuming: ${session.title} (${session.messages.length} msgs)\n`);
      resumeMessages = session.messages;
      resumeSessionId = session.id;
      resumeTokenUsage = session.tokenUsage;
      resumeUsageAttribution = session.usageAttribution;
      resumeCompacted = session.compacted;
      resumeSessionName = session.name;
      resumeRuntime = session.runtime;
      resumePermissionMode = session.permissionMode;
      resumeDraft = session.draft;
      resumeSelection = session;
    }
  }


  // Restore the pre-(-c) pairing so the resolver's providerChanged check sees the change;
  // -c provider/model travel as cliProvider/cliModel inputs instead.
  if (configOverrides?.length) {
    config.provider = providerBeforeOverrides;
    config.model = modelBeforeOverrides;
  }

  // Keep config.permissionMode as the launch default for /new. Only the resumed
  // session receives the saved mode, with CLI overrides and org policy applied.
  if (resumeSelection) {
    resumePermissionMode = resolveResumePermissionMode(config, {
      cliPermissionMode: flags.autoAccept || flags.denyWrites
        || configOverrides?.some((o) => o.path.length === 1 && o.path[0] === "permissionMode")
        ? config.permissionMode : undefined,
      savedPermissionMode: resumePermissionMode,
    });
  }

  Object.assign(config, await resolveStartupSelection(config, {
    cliProvider,
    cliModel: typeof flags.model === "string" ? flags.model : configOverrideModel,
    session: resumeSelection,
  }));

  // An explicit provider and a provider-qualified model remain authoritative.
  // Otherwise, reuse the /model catalog to route an explicit model to the
  // provider that actually offers it.
  const cliModel = typeof flags.model === "string" && flags.model ? flags.model : undefined;
  if (!cliProvider && !resumeSelection && cliModel) {
    const { fetchAvailableModels, findMatchingModels } = await import("./commands/model.js");
    const { models } = await fetchAvailableModels(config);
    const matches = findMatchingModels(models, cliModel);
    if (matches.length === 1) {
      // Keep the provider catalog's canonical identifier. Vertex lists models
      // as `vertex/gemini-*`; retaining that prefix makes the startup choice
      // unambiguous and routes the subsequent request through Vertex AI.
      config.provider = matches[0]!.provider as ProviderName;
      config.model = matches[0]!.id;
    } else if (matches.length > 1) {
      if (!process.stdin.isTTY) {
        process.stderr.write(`\n  Agav — model ${JSON.stringify(cliModel)} is available from multiple providers: ${matches.map((match) => match.provider).join(", ")}. Use --provider to choose one.\n\n`);
        process.exit(1);
      }
      const picked = await pickProviderForModel(cliModel, matches);
      if (!picked) process.exit(0);
      config.provider = picked.provider as ProviderName;
      config.model = picked.id;
    }
  }

  // Plain `agav` may fall back to another configured provider. Explicit and
  // resumed selections are pinned and must report their own missing settings.
  if (!cliProvider && !resumeSelection) {
    // Keep an explicit --model: falling back to a different provider should not
    // silently discard the model the user asked for.
    const selected = selectConfiguredProvider(config, {
      keepModel: typeof flags.model === "string" || configOverrideModel !== undefined,
    });
    if (!selected) {
      process.stderr.write(`\n  Agav — ${noProviderCredentialsError()}\n\n`);
      process.exit(1);
    }
    Object.assign(config, selected);
  }

  const configurationError = providerConfigurationError(config);
  if (configurationError) {
    process.stderr.write(`\n  Agav — ${configurationError}\n\n`);
    process.exit(1);
  }

  // If Ollama is selected without a model, query the local server and choose one.
  if (config.provider === "ollama" && !config.model) {
    const ollamaBase = config.ollamaEndpoint ?? `http://${config.ollamaHost ?? "localhost"}:${config.ollamaPort ?? 11434}`;
    let models: string[] = [];
    try {
      const res = await fetch(`${ollamaBase}/api/tags`);
      if (res.ok) {
        const data = await res.json() as { models?: { name: string }[] };
        models = (data.models ?? []).map((model) => model.name).filter(Boolean);
      }
    } catch { }
    if (models.length === 0) {
      process.stderr.write("\n  Agav — no Ollama models found. Specify --model or run `ollama pull <model>`.\n\n");
      process.exit(1);
    }
    config.model = models[0] ?? defaultModelForProvider("ollama");
    // Auto-picking the first installed model is a guess, so name the others —
    // otherwise there is no hint that --model would have chosen differently.
    process.stderr.write(
      `\n  Agav — using Ollama model ${config.model}.`
      + (models.length > 1 ? ` Also installed: ${models.slice(1).join(", ")}.` : "")
      + "\n\n",
    );
  }

  if (config.fallbackModel) {
    const fallbackError = fallbackConfigurationError(config);
    if (fallbackError) {
      process.stderr.write(`\n  Agav — ${fallbackError}\n\n`);
      process.exit(1);
    }
  }

  startupFinished = true;
  // Overwrites the config instance when maxTurns is explicitly provided.
  if (flags.maxTurns !== undefined) {
    config.maxIterations = flags.maxTurns;
  }
  // Short-circuit into non-interactive mode before the Ink UI is rendered.
  if (flags.print) {
    const provider = createProvider(config);
    const exitCode = await runPipeMode(String(flags.printPrompt ?? ""), config, provider, {
      stream: flags.stream === true,
      outputSchema,
      outputFormat: flags.outputFormat,
      inputFormat: flags.inputFormat,
      includePartialMessages: flags.includePartialMessages === true,
      replayUserMessages: flags.replayUserMessages === true,
      trajectoryPath: flags.trajectoryPath,
      exportJsonlPath: flags.exportJsonlPath,
      exportFormat: flags.exportFormat,
    });
    process.exit(exitCode);
  }

  if (flags.run) {
    const provider = createProvider(config);
    const structured = flags.outputFormat === "json" || flags.outputFormat === "stream-json";
    const runOptions: Parameters<typeof runPipeMode>[3] = {
      stream: !structured,
      includeDynamicContext: true,
      outputFormat: flags.outputFormat,
      inputFormat: flags.inputFormat,
      includePartialMessages: flags.includePartialMessages === true,
      replayUserMessages: flags.replayUserMessages === true,
      trajectoryPath: flags.trajectoryPath,
      exportJsonlPath: flags.exportJsonlPath,
      exportFormat: flags.exportFormat,
    };

    // Parse permission from --permission flag or AGAV_PERMISSION env var
    const permissionJson = (typeof flags.permission === "string" && flags.permission)
      || process.env["AGAV_PERMISSION"];
    if (permissionJson) {
      try {
        const parsed = JSON.parse(permissionJson);
        const allowed = Object.entries(parsed)
          .filter(([k, v]) => k !== "*" && v === "allow")
          .map(([k]) => k);
        if (parsed["*"] === "deny") {
          // Explicit allowlist: auto-accept listed tools, hard-block everything else.
          // Empty allowlist = block all non-safe tools.
          runOptions.permissionOverride = "auto-accept";
          runOptions.allowedToolsOverride = allowed.length > 0 ? allowed : ["__none__"];
        } else {
          const hasDeny = Object.values(parsed).some((v) => v === "deny");
          runOptions.permissionOverride = hasDeny ? "deny-writes" : "auto-accept";
        }
      } catch {
        process.stderr.write("Error: Invalid JSON in --permission / AGAV_PERMISSION\n");
        process.exit(1);
      }
    }

    const exitCode = await runPipeMode(String(flags.runPrompt ?? ""), config, provider, runOptions);
    process.exit(exitCode);
    return;
  }

  // Every non-interactive path has returned by now, so the Ink UI is next.
  // Ink needs raw mode, which requires a TTY — without this guard a piped
  // stdin (e.g. an installer launching us through a pipe) surfaces as
  // an unreadable React stack trace instead of an actionable message.
  if (!process.stdin.isTTY) {
    process.stderr.write(
      "\n  Agav's interactive UI needs a terminal, but stdin is not a TTY.\n\n" +
      "    • Run `agav` directly from your shell.\n" +
      "    • For piped or scripted use:  agav -P \"your prompt\"\n" +
      "    • Just installed through a pipe? That pipe is still attached —\n" +
      "      open your terminal and run `agav`.\n\n",
    );
    process.exit(1);
  }

  /** Report active and unverified jobs, excluding abandoned records as the manager does by default. */
  async function backgroundJobExitLines(): Promise<string[]> {
    if (config.backgroundJobsEnabled !== true) return [];
    try {
      const { getSharedCoordinator } = await import("./background-jobs-integration.js");
      const { BackgroundJobError, isLiveLifecycle, isTerminalLifecycle } = await import("./background-jobs/types.js");
      const coordinator = await getSharedCoordinator();
      const pending = (await coordinator.list()).filter((job) => !job.abandonment && !isTerminalLifecycle(job.state));
      // Reconcile persisted state before reporting a job as active.
      const fresh = await Promise.all(pending.map((job) => coordinator.poll(job.jobId).catch((error: unknown) => {
        if (error instanceof BackgroundJobError && error.code === "not-found") return undefined;
        return { ...job, state: "unknown" as const };
      })));
      const active: string[] = [];
      const unverified: string[] = [];
      for (const job of fresh) {
        if (!job || job.abandonment || isTerminalLifecycle(job.state)) continue;
        (isLiveLifecycle(job.state) ? active : unverified).push(job.jobId);
      }
      const lines: string[] = [];
      if (active.length > 0) lines.push(`Active background jobs: ${active.join(", ")}  (inspect with /job)`);
      if (unverified.length > 0) lines.push(`Unverified background jobs: ${unverified.join(", ")}  (inspect with /job)`);
      return lines;
    } catch {
      return [];
    }
  }

  /** Print the most recent resumable session and any background job notices. */
  async function showResumeHint() {
    try {
      const { findLatestSession } = await import("./config/history.js");
      const latestSession = await findLatestSession();
      const jobLines = await Promise.race([
        backgroundJobExitLines(),
        new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 2000).unref()),
      ]);
      const lines: string[] = [];
      const exitSummary = config.exitSummary ? exitSummaryRef.current?.() : null;
      if (exitSummary) {
        const { formatSessionSummary } = await import("./utils/turn-summary.js");
        const summaryLine = formatSessionSummary(exitSummary);
        if (summaryLine) lines.push(summaryLine);
      }
      if (detachedSessionRef.current) {
        lines.push(`Session ${detachedSessionRef.current} continues in the background.`);
        lines.push(`To resume: agav --resume ${detachedSessionRef.current}`);
      } else if (latestSession) lines.push(`To resume: agav --resume ${latestSession.id}`);
      lines.push(...jobLines);
      if (lines.length > 0) process.stderr.write(`\n${lines.map((line) => dim(line)).join("\n")}\n\n`);
    } catch { }
  }

  const { createTerminalTitle, createTerminalBell } = await import("./utils/terminal-title.js");
  const terminalTitle = createTerminalTitle(process.stdout, config.terminalTitle);
  const terminalBell = createTerminalBell(process.stdout);

  // Mark clean exits so crash recovery only offers truly interrupted sessions.
  process.on("exit", () => {
    terminalTitle?.restore();
    markCleanExitSync();
    stopAllA2AAgents();
  });
  const shutdownRef: { current: (() => Promise<void>) | null } = { current: null };
  const detachedSessionRef: { current: string | null } = { current: null };
  const exitSummaryRef: { current: (() => SessionExitSummary) | null } = { current: null };
  let unmount: (() => void) | undefined;
  let signalShutdown: Promise<void> | undefined;
  const handleSignal = () => {
    // Repeated signals must not bypass foreground tool settlement.
    signalShutdown ??= (async () => {
      await shutdownRef.current?.();
      unmount?.();
    })();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const { getCurrentBranchLabel } = await import("./utils/git.js");
  const { detectKittyKeyboard } = await import("./utils/terminal-keyboard.js");
  // The keyboard probe waits on the terminal, so overlap it with the git lookup
  // rather than adding its timeout to startup. Both settle rather than reject.
  const [repoBranch, enhancedKeyboard] = await Promise.all([getCurrentBranchLabel(), detectKittyKeyboard()]);
  // Shortcut hints offer Cmd on macOS only when the terminal can report it.
  setKeyHintCapabilities({ enhancedKeyboard });

  const initialSessionName = resolveInitialSessionName(
    typeof flags.name === "string" ? flags.name : undefined,
    resumeSessionId ? { id: resumeSessionId, name: resumeSessionName } : undefined,
  );

  // First interactive launch after an update shows the changelog once. This is
  // reached only in interactive mode (print/run already exited above), so
  // non-interactive runs never display it or consume the pending display.
  // consumeChangelogDisplay never throws, so it cannot block startup.
  let showChangelogOnLaunch = false;
  try {
    const { consumeChangelogDisplay } = await import("./config/launch-state.js");
    showChangelogOnLaunch = await consumeChangelogDisplay();
  } catch {
    // Never block startup on changelog/launch-state failures.
  }

  // From here the notice row owns the startup warnings.
  process.off("exit", flushStartupWarning);
  const [{ render }, { default: App }] = await Promise.all([
    import("./ink/index.js"),
    import("./app.js"),
  ]);

  const instance = render(<App config={config} keybindings={keybindings} resumeMessages={resumeMessages} resumeExportContext={resumeSelection} resumeSessionId={resumeSessionId} resumeTokenUsage={resumeTokenUsage} resumeUsageAttribution={resumeUsageAttribution} resumeCompacted={resumeCompacted} resumeSessionName={initialSessionName} resumePermissionMode={resumePermissionMode} resumeDraft={resumeDraft} resumeRuntime={resumeRuntime} repoBranch={repoBranch ?? undefined} enhancedKeyboard={enhancedKeyboard} showChangelogOnLaunch={showChangelogOnLaunch} startupWarning={startupWarning} shutdownRef={shutdownRef} detachedSessionRef={detachedSessionRef} exitSummaryRef={exitSummaryRef} terminalTitle={terminalTitle} terminalBell={terminalBell} />, {
    // App owns Ctrl+C so foreground workflows can abort and checkpoint before exit.
    exitOnCtrlC: false,
    // Alt-screen keeps the UI self-contained (no scrollback pollution, no
    // flicker on terminals without DEC 2026). In-app scrolling is handled by
    // the ScrollBox viewport + mouse wheel, so native scrollback isn't needed.
    alternateScreen: true,
    kittyKeyboard: { mode: enhancedKeyboard ? "enabled" : "disabled", flags: ["disambiguateEscapeCodes"] },
  });

  unmount = instance.unmount;
  // A signal received during startup must still close the newly mounted UI.
  if (signalShutdown) await signalShutdown.then(() => instance.unmount());
  await instance.waitUntilExit();
  terminalTitle?.restore();
  await shutdownRef.current?.();
  await markCleanExit();
  stopAllA2AAgents();
  await showResumeHint();
  process.off("SIGINT", handleSignal);
  process.off("SIGTERM", handleSignal);

  // Ensure the process exits even if stray handles (timers, sockets, etc.)
  // are still referenced.  The "exit" event handler above will run
  // synchronously when process.exit() is called, so markCleanExitSync()
  // and stopAllA2AAgents() still fire.
  process.exit(0);
}
