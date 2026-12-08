import type { ContentBlock, Message, ToolSchema } from "../providers/types.js";
import { estimateTokens } from "./tokens.js";

/**
 * Estimated cumulative input by component (`/usage`).
 *
 * Provider usage arrives per request, so it cannot say which part of a request
 * the input went to. These are estimates computed from the content Agav itself
 * assembled and sent: each request is split at the boundaries where Agav built
 * it, every piece is counted under exactly one component, and content resent on
 * a later request is counted again. The numbers are deliberately kept apart from
 * the provider totals — they need not add up to them and are not a billing or
 * cache breakdown.
 */
export const USAGE_COMPONENTS = [
  "basePrompt",
  "skillCatalog",
  "skillInstructions",
  "memory",
  "builtinTools",
  "mcpTools",
  "conversation",
  "toolResults",
  "other",
] as const;

export type UsageComponent = typeof USAGE_COMPONENTS[number];

export const USAGE_COMPONENT_LABELS: Record<UsageComponent, string> = {
  basePrompt: "Base system prompt and project instructions",
  skillCatalog: "Skill catalog",
  skillInstructions: "Loaded skill instructions",
  memory: "Injected memory",
  builtinTools: "Built-in tool schemas",
  mcpTools: "MCP tool schemas",
  conversation: "Conversation text",
  toolResults: "Tool results",
  other: "Other / unattributed",
};

export type UsageComponents = Record<UsageComponent, number>;

/** A span of a system prompt, in UTF-16 offsets, that belongs to one component. */
export interface PromptSegment {
  component: UsageComponent;
  start: number;
  end: number;
}

/** Numeric attribution only; no prompt or tool-result text is kept. */
export interface UsageAttribution {
  version: 1;
  /** Model requests that were attributed. */
  requests: number;
  components: UsageComponents;
  /**
   * The session recorded usage before attribution existed (a legacy session or
   * worker record), so the breakdown covers only the requests made since.
   */
  partial?: true;
}

/** Opening of the per-turn context block appended to a user message (see `formatTurnContext`). */
const TURN_CONTEXT_OPENING = "<environment-context>";
/** Tool rounds rewritten as text after a request-prefix change (see `ConversationState.prepareThinkingPrefix`). */
const HISTORICAL_TOOL_RESULT_OPENING = "[Previous tool result ";

export function emptyUsageComponents(): UsageComponents {
  return Object.fromEntries(USAGE_COMPONENTS.map((component) => [component, 0])) as UsageComponents;
}

export function emptyUsageAttribution(partial = false): UsageAttribution {
  return { version: 1, requests: 0, components: emptyUsageComponents(), ...(partial ? { partial: true } : {}) };
}

/** Add one request's estimate to a running total, returning a new total. */
export function addRequestAttribution(total: UsageAttribution | undefined, request: UsageComponents): UsageAttribution {
  const base = total ?? emptyUsageAttribution();
  const components = { ...base.components };
  for (const component of USAGE_COMPONENTS) components[component] += request[component];
  return { ...base, requests: base.requests + 1, components };
}

/** Recorded totals and their attribution, which are always stored and replaced together. */
export interface RecordedUsage {
  tokenUsage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  usageAttribution?: UsageAttribution;
}

/**
 * Whether `next` includes everything recorded in `previous`. Totals and the
 * attributed request count only ever grow, so a pair that is lower in any of
 * them comes from a stale copy and must not replace the recorded one.
 */
export function includesRecordedUsage(next: RecordedUsage, previous: RecordedUsage): boolean {
  const fields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
  if (fields.some((field) => (next.tokenUsage?.[field] ?? 0) < (previous.tokenUsage?.[field] ?? 0))) return false;
  return (next.usageAttribution?.requests ?? 0) >= (previous.usageAttribution?.requests ?? 0);
}

/** Whether recorded totals contain any usage at all. */
export function hasRecordedUsage(usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | undefined): boolean {
  return !!usage && usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens > 0;
}

/**
 * Validate attribution read from disk. Anything malformed is treated as missing,
 * so the breakdown is reported as unavailable rather than shown with bad numbers.
 */
export function normalizeUsageAttribution(value: unknown): UsageAttribution | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<UsageAttribution>;
  if (record.version !== 1 || !isCount(record.requests) || !record.components || typeof record.components !== "object") return undefined;
  const components = emptyUsageComponents();
  for (const component of USAGE_COMPONENTS) {
    const count = (record.components as Partial<UsageComponents>)[component] ?? 0;
    if (!isCount(count)) return undefined;
    components[component] = count;
  }
  return { version: 1, requests: record.requests, components, ...(record.partial === true ? { partial: true } : {}) };
}

/**
 * The attribution a session should start from: its saved attribution, or — when
 * it already recorded usage without one — an empty breakdown marked partial so
 * the earlier usage is reported as unattributed instead of being reconstructed.
 */
export function restoreUsageAttribution(
  saved: unknown,
  tokenUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | undefined,
): UsageAttribution | undefined {
  return normalizeUsageAttribution(saved) ?? (hasRecordedUsage(tokenUsage) ? emptyUsageAttribution(true) : undefined);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Shift segments built for a substring to their position in the enclosing prompt. */
export function offsetPromptSegments(segments: PromptSegment[], offset: number): PromptSegment[] {
  return segments.map((segment) => ({ ...segment, start: segment.start + offset, end: segment.end + offset }));
}

/**
 * Estimate a system prompt. Each segment is counted under its own component and
 * every character outside the segments under `fallback`, so no text is counted
 * twice. Overlapping or out-of-range segments are clipped rather than trusted.
 */
export function attributeSystemPrompt(
  prompt: string | undefined,
  segments: PromptSegment[] = [],
  fallback: UsageComponent = "basePrompt",
): UsageComponents {
  const totals = emptyUsageComponents();
  if (!prompt) return totals;
  const ordered = [...segments].sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const segment of ordered) {
    const start = Math.max(cursor, Math.min(segment.start, prompt.length));
    const end = Math.max(start, Math.min(segment.end, prompt.length));
    if (start > cursor) totals[fallback] += estimateTokens(prompt.slice(cursor, start));
    if (end > start) totals[segment.component] += estimateTokens(prompt.slice(start, end));
    cursor = Math.max(cursor, end);
  }
  if (cursor < prompt.length) totals[fallback] += estimateTokens(prompt.slice(cursor));
  return totals;
}

/** Estimate tool schemas the way `/context` does, split into built-in and MCP. */
export function attributeToolSchemas(schemas: ToolSchema[], isMcpTool: (name: string) => boolean): UsageComponents {
  const totals = emptyUsageComponents();
  for (const schema of schemas) {
    const tokens = estimateTokens(schema.name) + estimateTokens(schema.description ?? "") + estimateTokens(JSON.stringify(schema.inputSchema ?? {}));
    totals[isMcpTool(schema.name) ? "mcpTools" : "builtinTools"] += tokens;
  }
  return totals;
}

/**
 * Estimate request messages. Text is conversation, except the per-turn context
 * block Agav appends to the newest user message (other) and tool rounds that a
 * prefix change rewrote as text (tool results). Tool results — including their
 * images — count as tool results; tool calls and replayed thinking count as
 * conversation. Per-message overhead goes to the component of the first content
 * it frames, so nothing is counted twice. `claimText` may assign a text block's
 * tokens to other components (a skill's instructions and its arguments, for
 * example); it matches on content, so it also applies to compacted copies.
 */
export function attributeMessages(messages: Message[], claimText?: TextClaim): UsageComponents {
  const totals = emptyUsageComponents();
  for (const message of messages) {
    let overheadComponent: UsageComponent | undefined;
    for (const block of message.content) {
      const claimed = block.type === "text" && block.text ? claimText?.(block.text) : undefined;
      if (claimed) {
        for (const component of USAGE_COMPONENTS) {
          const tokens = claimed[component] ?? 0;
          if (tokens <= 0) continue;
          totals[component] += tokens;
          overheadComponent ??= component;
        }
        continue;
      }
      const component = blockComponent(block);
      overheadComponent ??= component;
      totals[component] += estimateBlock(block);
    }
    totals[overheadComponent ?? "conversation"] += 4; // role and formatting
  }
  return totals;
}

/** Splits a known text block's tokens across components; `undefined` leaves it to the default rules. */
export type TextClaim = (text: string) => Partial<UsageComponents> | undefined;

function blockComponent(block: ContentBlock): UsageComponent {
  if (block.type === "tool_result") return "toolResults";
  if (block.type === "text" && block.text) {
    if (block.text.startsWith(TURN_CONTEXT_OPENING)) return "other";
    if (block.text.startsWith(HISTORICAL_TOOL_RESULT_OPENING)) return "toolResults";
  }
  return "conversation";
}

/** Mirrors `estimateMessageTokens` per block, plus replayed thinking text. */
function estimateBlock(block: ContentBlock): number {
  let total = 0;
  if (block.text) total += estimateTokens(block.text);
  if (block.thinking) total += estimateTokens(block.thinking);
  if (block.toolResult && !block.toolResultContent) total += estimateTokens(block.toolResult);
  if (block.toolInput) total += estimateTokens(JSON.stringify(block.toolInput));
  if (block.toolName) total += estimateTokens(block.toolName) + 2;
  if (block.toolCallId) total += 3;
  if (block.imageData) total += Math.ceil(block.imageData.length / 1.5 / 750);
  if (block.toolResultContent) {
    for (const inner of block.toolResultContent) total += estimateBlock(inner);
  }
  return total;
}

export interface RequestAttributionInput {
  systemPrompt?: string;
  systemPromptSegments?: PromptSegment[];
  /** Component for system-prompt text outside the segments. */
  systemPromptFallback?: UsageComponent;
  tools?: ToolSchema[];
  isMcpTool?: (name: string) => boolean;
  messages: Message[];
  claimText?: TextClaim;
}

/** Estimate one request from the content actually sent with it. */
export function attributeRequest(input: RequestAttributionInput): UsageComponents {
  const totals = emptyUsageComponents();
  const parts = [
    attributeSystemPrompt(input.systemPrompt, input.systemPromptSegments, input.systemPromptFallback),
    attributeToolSchemas(input.tools ?? [], input.isMcpTool ?? (() => false)),
    attributeMessages(input.messages, input.claimText),
  ];
  for (const part of parts) {
    for (const component of USAGE_COMPONENTS) totals[component] += part[component];
  }
  return totals;
}
