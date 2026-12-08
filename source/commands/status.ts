import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import { loadSession } from "../config/history.js";
import { getContextLimits } from "../utils/tokens.js";
import { getSandboxName } from "../utils/sandbox.js";
import { resolvedCwd } from "../utils/fs.js";
import { computeContextOccupancy, resolveContextWindow } from "./context-usage.js";
import { formatSessionTitle } from "./history.js";
import type { StoredAccount } from "../account/types.js";
import { describeInstructionSources, type InstructionSources } from "../utils/project-instructions.js";
import { loadMemories } from "../config/memory.js";

/** Load the signed-in consumer Agav account for /status. Never throws. */
async function loadConsumerAccount(): Promise<StoredAccount | undefined> {
  try {
    const { loadStoredAccount } = await import("../account/account-store.js");
    return await loadStoredAccount();
  } catch {
    return undefined;
  }
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

const DETAIL_INDENT = " ".repeat(16);

/**
 * The Instructions line and a note for each instruction file that exists but is
 * not used. Paths and sizes only: the files' contents are never shown.
 */
function instructionLines(sources: InstructionSources | undefined): string[] {
  if (!sources) return ["  Instructions: unavailable"];
  const used = [
    ...(sources.global ? [`global ${sources.global.path} (${fmtBytes(sources.global.bytes)})`] : []),
    ...(sources.project ? [`project ${sources.project.path} (${fmtBytes(sources.project.bytes)})`] : []),
  ];
  return [
    `  Instructions: ${used.length > 0 ? used.join(" · ") : "none"}`,
    ...sources.skipped.map((file) =>
      `${DETAIL_INDENT}skipped ${file.path}: ${file.reason === "empty" ? "empty" : "AGAV.md takes precedence"}`,
    ),
  ];
}

function pct(n: number, total: number): string {
  return total > 0 ? `${((n / total) * 100).toFixed(1)}%` : "0.0%";
}

export const statusCommand: SlashCommand = {
  name: "status",
  description: "Show session status, model, and resource usage at a glance",
  autoSubmit: true,
  usage: "Usage: /status\n\nShows active session ID and title, model, reasoning effort, permissions, working directory, token usage, MCP servers, loaded instruction files, and saved memories.",
  async execute(_args: string, context: CommandContext): Promise<CommandResult> {
    await resolveContextWindow(context);

    const limits = getContextLimits(context.config?.model ?? "", context.conversation?.getContextWindow?.());
    const maxTokens = limits.maxTokens;
    // Share the occupancy math with /context so the two cannot drift: it counts
    // the effective prompt, skills, tool schemas, and messages — not just
    // conversation.tokenCount, which understated usage (#563).
    const { usedTokens } = await computeContextOccupancy(context);
    const mcpCount = context.getDebugState?.()?.mcpServers?.length ?? 0;

    // Prefer the live session permission mode: a generic "Always" approval widens
    // it beyond `config.permissionMode`, so reading config alone would report
    // "ask" while writes are actually auto-accepted.
    const permissionMode =
      context.getEffectivePermissionMode?.() ?? context.config?.permissionMode ?? "ask";

    // The signed-in consumer Agav account, if any. Read best-effort: a missing or
    // unreadable store must never break /status, so loadStoredAccount never throws.
    const account = await loadConsumerAccount();

    // Best-effort like the account: an unreadable file or memory directory must
    // not break /status.
    const instructions = await describeInstructionSources().catch(() => undefined);
    const memoryCount = await loadMemories().then((m) => m.length, () => undefined);

    const rawSessionId = context.currentSessionId;
    // A malformed history ID must not inject terminal controls or extra lines.
    const sessionId = typeof rawSessionId === "string" && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(rawSessionId)
      ? rawSessionId
      : undefined;
    const savedSession = sessionId ? await loadSession(sessionId) : null;
    const title = savedSession && savedSession.id === sessionId ? formatSessionTitle(savedSession.title) : undefined;
    const lines: string[] = [
      "\x1b[1mSession Status\x1b[0m",
      "",
      `  Session:      ${sessionId ? sessionId.slice(0, 8) : "Unsaved"}`,
      ...(sessionId ? [`  Full ID:      ${sessionId}`] : []),
      ...(title ? [`  Title:        ${title}`] : []),
      `  Model:        ${context.config?.model ?? "unknown"} (${context.config?.provider ?? "unknown"})`,
      `  Effort:       ${context.config?.effort ?? "medium"}`,
      `  Permissions:  ${permissionMode} · ${getSandboxName()}`,
      `  Directory:    ${resolvedCwd()}`,
      `  Token usage:  ${fmtTokens(usedTokens)} / ${fmtTokens(maxTokens)} (${pct(usedTokens, maxTokens)})`,
      `  MCP servers:  ${mcpCount} connected`,
      ...instructionLines(instructions),
      `  Memories:     ${memoryCount === undefined ? "unavailable" : `${memoryCount} saved`}`,
    ];

    if (account) {
      const who = account.email ?? account.accountId;
      // A cached identity snapshot from sign-in — not a live entitlement check.
      lines.push(`  Agav account: ${who} (signed in)`);
    }

    // preservePaths keeps the absolute Directory path intact: the terminal path
    // formatter would otherwise collapse the working directory back to ".".
    return { type: "message", text: lines.join("\n"), preservePaths: true };
  },
};
