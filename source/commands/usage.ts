import type { SlashCommand, CommandResult } from "./types.js";
import { USAGE_COMPONENTS, USAGE_COMPONENT_LABELS, hasRecordedUsage } from "../utils/usage-attribution.js";

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function pct(n: number, total: number): string {
  return total > 0 ? `${((n / total) * 100).toFixed(1)}%` : "0.0%";
}

const ESTIMATE_NOTE = [
  "  Estimated from the content Agav sent with each attributed request. Content",
  "  resent on a later request is counted again. These are not provider token",
  "  counts, need not match the input total above, and are not a billing or",
  "  cache breakdown. Subagents and background jobs are not included.",
];

/** Handles the /usage command: where this session's tokens went, without calling a model. */
export const usageCommand: SlashCommand = {
  name: "usage",
  description: "Show where this session's tokens went",
  argumentHint: "[--json]",
  usage: "Usage: /usage [--json]\n\nShows the session's recorded token totals and an estimate of cumulative\ninput by component (system prompt, skills, memory, tool schemas,\nconversation and tool results) across its model requests.\nFor what occupies the context window right now, use /context.",
  async execute(args: string, context): Promise<CommandResult> {
    const output = args.trim();
    if (output && output !== "--json") {
      return { type: "message", text: "Usage: /usage [--json]" };
    }

    const { tokenUsage, usageAttribution } = context.getDebugState();

    if (output === "--json") {
      return {
        type: "message",
        text: JSON.stringify({
          totals: {
            inputTokens: tokenUsage.inputTokens,
            outputTokens: tokenUsage.outputTokens,
            cacheReadTokens: tokenUsage.cacheReadTokens,
            cacheWriteTokens: tokenUsage.cacheWriteTokens,
          },
          estimatedInputByComponent: usageAttribution
            ? { requests: usageAttribution.requests, partial: usageAttribution.partial === true, components: usageAttribution.components }
            : null,
        }),
      };
    }

    const lines: string[] = [];
    lines.push("\x1b[1mSession usage\x1b[0m");
    lines.push("");
    lines.push("\x1b[1mRecorded totals\x1b[0m \x1b[2m(reported by the provider, all requests)\x1b[0m");
    const totals: [string, number][] = [
      ["Input", tokenUsage.inputTokens],
      ["Output", tokenUsage.outputTokens],
      ["Cache read", tokenUsage.cacheReadTokens],
      ["Cache write", tokenUsage.cacheWriteTokens],
    ];
    for (const [label, tokens] of totals) {
      lines.push(`  ${label.padEnd(14)} ${fmtTokens(tokens).padStart(8)}`);
    }

    lines.push("");
    const requests = usageAttribution?.requests ?? 0;
    lines.push(`\x1b[1mEstimated cumulative input by component\x1b[0m \x1b[2m(${requests} request${requests === 1 ? "" : "s"})\x1b[0m`);

    if (!usageAttribution || requests === 0) {
      if (usageAttribution?.partial || hasRecordedUsage(tokenUsage)) {
        lines.push("  Breakdown unavailable: the recorded usage predates attribution or came");
        lines.push("  from requests that are not attributed. New requests will be broken down.");
      } else {
        lines.push("  No model requests yet in this session.");
      }
      return { type: "message", text: lines.join("\n") };
    }

    const estimatedTotal = USAGE_COMPONENTS.reduce((sum, component) => sum + usageAttribution.components[component], 0);
    const labelWidth = Math.max(...USAGE_COMPONENTS.map((component) => USAGE_COMPONENT_LABELS[component].length));
    for (const component of USAGE_COMPONENTS) {
      const tokens = usageAttribution.components[component];
      lines.push(`  ${USAGE_COMPONENT_LABELS[component].padEnd(labelWidth)} ${fmtTokens(tokens).padStart(8)}  ${pct(tokens, estimatedTotal).padStart(6)}`);
    }
    lines.push("  \x1b[2m" + "─".repeat(labelWidth + 17) + "\x1b[0m");
    lines.push(`  ${"Estimated total".padEnd(labelWidth)} ${fmtTokens(estimatedTotal).padStart(8)}`);

    lines.push("");
    if (usageAttribution.partial) {
      lines.push("  \x1b[33mIncomplete: this session recorded usage before the breakdown was\x1b[0m");
      lines.push("  \x1b[33mavailable, so only later requests are included.\x1b[0m");
    }
    lines.push(...ESTIMATE_NOTE.map((line) => `\x1b[2m${line}\x1b[0m`));

    return { type: "message", text: lines.join("\n") };
  },
};
