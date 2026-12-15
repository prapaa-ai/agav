import type { CommandContext } from "./types.js";
import { estimateTokens, knownContextLimits } from "../utils/tokens.js";
import { DEFAULT_UNKNOWN_CONTEXT_WINDOW } from "../agent/loop.js";
import { buildSystemPrompt } from "../utils/system-prompt.js";
import { getCachedSkills, buildSkillCatalog } from "../skills/loader.js";

/**
 * A single estimated breakdown of what currently occupies the context window.
 *
 * This is deliberately the one place the occupancy math lives: `/context` renders
 * the full table from it and `/status` reports the `used`/`max` summary, so the
 * two commands can never drift (the bug in #563 was `/status` counting only
 * `conversation.tokenCount`).
 */
export interface ContextOccupancy {
  /** Tokens for the system prompt (or effective per-turn prompt, which embeds skills). */
  systemTokens: number;
  /** Tokens for non-MCP (built-in) tool schemas. */
  builtinToolTokens: number;
  /** Tokens for MCP tool schemas. */
  mcpToolTokens: number;
  /** Tokens for the skill catalog, or 0 when the effective prompt already embeds it. */
  skillTokens: number;
  /** Tokens for committed conversation messages. */
  messageTokens: number;
  /** Sum of all occupancy components. */
  usedTokens: number;
  /** Built-in (non-MCP) tools in the registry. */
  builtinTools: ReturnType<CommandContext["toolRegistry"]["list"]>;
  /** MCP tools in the registry (by server metadata, not a name prefix). */
  mcpTools: ReturnType<CommandContext["toolRegistry"]["list"]>;
  /** Cached skills. */
  skills: ReturnType<typeof getCachedSkills>;
  /**
   * The effective per-turn prompt captured by the running loop, if any. When
   * undefined the system/skill estimate is name-based and skills are counted
   * separately; when present the prompt already embeds the skill catalog.
   */
  effectivePrompt: string | undefined;
}

/**
 * Compute the estimated context-window occupancy for the current session. Shared
 * by `/context` and `/status` so both report the same numbers.
 */
export async function computeContextOccupancy(
  context: Pick<CommandContext, "conversation" | "config" | "toolRegistry">,
): Promise<ContextOccupancy> {
  const effectivePrompt = context.conversation.getSystemPrompt();
  const systemPrompt = effectivePrompt ?? context.config.systemPrompt ?? await buildSystemPrompt();
  const systemTokens = estimateTokens(systemPrompt);

  const allTools = context.toolRegistry.list();
  const mcpTools = allTools.filter(t => t.mcpServerName !== undefined || t.schema.name === "mcp_read_resource");
  const mcpNames = new Set(mcpTools.map(t => t.schema.name));
  const builtinTools = allTools.filter(t => !mcpNames.has(t.schema.name));

  const schemas = context.toolRegistry.getSchemas();
  let builtinToolTokens = 0;
  let mcpToolTokens = 0;
  for (const s of schemas) {
    const tokens = estimateTokens(s.name) + estimateTokens(s.description ?? "") + estimateTokens(JSON.stringify(s.inputSchema ?? {}));
    if (mcpNames.has(s.name)) {
      mcpToolTokens += tokens;
    } else {
      builtinToolTokens += tokens;
    }
  }

  const skills = getCachedSkills();
  const skillCatalog = buildSkillCatalog(skills);
  // Stable context already embeds the skill catalog in an effective prompt.
  const skillTokens = effectivePrompt === undefined && skillCatalog ? estimateTokens(skillCatalog) : 0;

  const messageTokens = context.conversation.tokenCount;
  const usedTokens = systemTokens + builtinToolTokens + mcpToolTokens + skillTokens + messageTokens;

  return {
    systemTokens,
    builtinToolTokens,
    mcpToolTokens,
    skillTokens,
    messageTokens,
    usedTokens,
    builtinTools,
    mcpTools,
    skills,
    effectivePrompt,
  };
}

/** Footer fill as a whole percentage; undefined when no source knows the window for `model`. */
export function contextFillPercent(
  usedTokens: number | undefined,
  model: string,
  conversation: Pick<CommandContext["conversation"], "getContextWindow" | "hasAssumedContextWindow">,
): number | undefined {
  if (usedTokens === undefined) return undefined;
  const window = conversation.getContextWindow();
  if (window === DEFAULT_UNKNOWN_CONTEXT_WINDOW && conversation.hasAssumedContextWindow(model)) return undefined;
  const limits = knownContextLimits(model, window);
  return limits && Math.round((usedTokens / limits.maxTokens) * 100);
}

/**
 * Resolve the real context window reported by the provider into the conversation
 * state, so subsequent occupancy math uses it. Shared by `/context` and `/status`
 * (both previously duplicated this). No-op when a manual or already-resolved
 * window is present, or when the provider cannot report one.
 */
export async function resolveContextWindow(context: CommandContext): Promise<void> {
  const manualOverride = context.conversation.getManualContextWindow(context.config.model);
  if (manualOverride !== undefined) {
    context.conversation.setContextWindow(manualOverride);
    return;
  }
  if (context.conversation.getContextWindow() !== undefined || !context.provider?.getContextWindow) return;

  const selectionVersion = context.getModelSelectionVersion?.();
  try {
    const reported = await context.provider.getContextWindow(context.config.model);
    if (reported !== undefined && reported > 0
      && (selectionVersion === undefined || context.getModelSelectionVersion?.() === selectionVersion)) {
      context.conversation.setContextWindow(reported);
    }
  } catch {
    // Metadata is optional; retain the name-based estimate when lookup fails.
  }
}

/** Round a token count to a compact "~180k" style label. */
function roughTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}m`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/**
 * After a model switch, warn when the current conversation already exceeds or
 * nearly fills `model`'s context window (80%, the same threshold
 * `getContextLimits` uses). The window comes from a manual override, the
 * caller's catalog entry, or the active provider's metadata; when none of
 * those knows it, no warning is produced. Never throws: returns "" on any
 * failure so the switch itself is never blocked.
 */
export async function contextWindowSwitchWarning(
  context: CommandContext,
  model: string,
  options: { knownWindow?: number; providerChanged?: boolean } = {},
): Promise<string> {
  try {
    let window = context.conversation.getManualContextWindow?.(model) ?? options.knownWindow;
    if (window === undefined && !options.providerChanged && context.provider?.getContextWindow) {
      window = await context.provider.getContextWindow(model);
    }
    if (window === undefined || !(window > 0)) return "";
    const { usedTokens } = await computeContextOccupancy(context);
    if (usedTokens < window * 0.8) return "";
    return `Conversation uses ~${roughTokens(usedTokens)} tokens; ${model} has ${roughTokens(window)}. Run /compact before continuing.`;
  } catch {
    return "";
  }
}
