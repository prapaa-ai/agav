import { createHash } from "node:crypto";
import { extname, resolve } from "node:path";
import type { ContentBlock, Message, StreamParams } from "../providers/types.js";
import { estimateTokens, getContextLimits, knownContextLimits } from "../utils/tokens.js";
import { attributeRequest } from "../utils/usage-attribution.js";
import { priceAttempt, type AttemptRecord, type ModelPricing, type NormalizedTokenUsage } from "./attempt-ledger.js";
import { isInternalUserMessage, STEER_DIRECTIVE_PREFIX } from "./internal-prompts.js";
import { leanFeatureEnabled } from "./optimization.js";

/**
 * Scoped Lean-mode provider-facing request view (F07 / C07 / C10 / C12 / F09).
 *
 * Pure helper (no filesystem I/O): inspects a `StreamParams` request and, for
 * Lean mode with the context feature enabled, returns either the original request unchanged
 * or a shallowly cloned request whose eligible plain-text `read_file` `tool_result`
 * blocks are conservatively deduplicated (C10) or bounded to fit fair parallel-batch
 * (C12) and whole-request (F07/C07) budgets.
 *
 * Known limitations:
 * - Uses Agav's heuristic token estimators (`attributeRequest` / `estimateTokens`) and
 *   `getContextLimits` (conservative 128k/100k fallback for unknown models), not live
 *   provider tokenizers or calibrated usage feedback.
 * - Bails out (returns `request` unchanged) whenever any message carries signed thinking
 *   (`thinking`, `redacted_thinking`, `signature`, `thinkingPrefix`) or opaque
 *   `providerMetadata` (such as Gemini/Vertex thought signatures or raw turn parts).
 * - Narrowly scoped to non-error plain-text `read_file` results in the current turn
 *   with no potentially-mutating tool calls at or after that read. Never probes the
 *   filesystem using paths from model/tool output, never touches diagnostics or
 *   non-`read_file` outputs, and never presents a disk re-read as a historical snapshot.
 * - C10 deduplication is restricted to exact repeated long `read_file` evidence (same
 *   tool options, byte-identical untruncated content retained in full in the most recent
 *   result, same turn with no intervening possible mutation, no comparison intent). To
 *   avoid uncertain warm-prefix cache penalties, earlier messages (`m < last`) are only
 *   considered when the request already exceeds `softTargetInputTokens`.
 * - Does not rewrite `tool_use` arguments (C09), compact system/tool boilerplate (C11,
 *   which requires construction-time trusted boundaries and thinking-prefix/attribution
 *   alignment outside `leanRequestView`), drop messages/images/errors/diagnostics, or
 *   assume provider cache hits. Loop-local replay and prefix economics are handled below.
 */

export const PROVIDER_REQUEST_OVERHEAD_TOKENS = 256;
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 8_192;
export const PARALLEL_BATCH_BUDGET_TOKENS = 12_000;
export const MIN_PREVIEW_TOKENS = 400;
export const MIN_DEDUP_READ_TOKENS = 400;
const MIN_SAVED_TOKENS = 150;

const LEAN_PREVIEW_MARKER = "[Lean context preview:";
const LEAN_PREVIEW_TRAILER_RE = /\n\n\[Lean context preview: [^\n]+\.\]$/;
const LEAN_DEDUP_MARKER = "[Lean context deduplicated:";
const LEAN_DEDUP_RE = /^\[Lean context deduplicated: [^\n]+\.\]$/;
const COMPARISON_INTENT_RE =
  /\b(?:compare|comparison|comparing|diff|diffs|before[\s-]+and[\s-]+after|regression)\b/i;

const ALLOWED_READ_FILE_OPTIONS = new Set([
  "path",
  "start_line",
  "end_line",
  "encoding",
]);

const DOCUMENT_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff",
  ".pdf", ".doc", ".docx", ".ppt", ".pptx",
]);

/**
 * Built-in local tools that are strictly read-only. Any tool outside this set
 * (e.g. write_file, edit_file, run_command, subagent, activate_skill, MCP tools)
 * may mutate files on disk and therefore disqualifies earlier/same-batch `read_file`
 * results from being bounded.
 */
const STRICT_READ_ONLY_TOOLS = new Set([
  "read_file",
  "grep_search",
  "find_files",
  "list_directory",
  "overview",
]);

export interface RequestTokenEstimate {
  readonly model: string;
  readonly contextWindow: number;
  readonly warningThreshold: number;
  readonly contextWindowKnown: boolean;
  readonly systemTokens: number;
  readonly toolTokens: number;
  readonly messageTokens: number;
  readonly mediaTokens: number;
  readonly providerOverheadTokens: number;
  readonly outputReserveTokens: number;
  readonly totalInputTokens: number;
  readonly totalTokens: number;
  readonly availableInputTokens: number;
  readonly softTargetInputTokens: number;
  readonly exceedsSoftTarget: boolean;
}

interface ReadFileRecoverySpec {
  readonly requestedPath: string;
  readonly startLine: number;
  readonly endLine?: number;
  readonly encoding?: string;
}

interface EligibleCandidate {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly toolCallId: string;
  readonly text: string;
  readonly tokens: number;
  readonly recovery: ReadFileRecoverySpec;
  /** Canonical key for exact-option C10 deduplication, or `undefined` if not C10-eligible. */
  readonly dedupOptionsKey?: string;
}

function isPseudoFilesystemPath(path: string): boolean {
  const normalized = resolve(path);
  return (
    normalized === "/proc" || normalized.startsWith("/proc/")
    || normalized === "/sys" || normalized.startsWith("/sys/")
    || normalized === "/dev" || normalized.startsWith("/dev/")
  );
}

function estimateMediaTokensInBlocks(blocks: readonly ContentBlock[]): number {
  let total = 0;
  for (const block of blocks) {
    if (block.imageData) {
      total += Math.ceil(block.imageData.length / 1.5 / 750);
    }
    if (block.toolResultContent) {
      total += estimateMediaTokensInBlocks(block.toolResultContent);
    }
  }
  return total;
}

/**
 * Estimate whole-request token usage across system prompt, tool schemas, messages/media,
 * framing overhead, and output headroom using Agav's existing token & attribution helpers.
 */
export function estimateRequestTokens(request: StreamParams): RequestTokenEstimate {
  const known = knownContextLimits(request.model);
  const limits = known ?? getContextLimits(request.model);
  const attributed = attributeRequest({
    systemPrompt: request.systemPrompt,
    tools: request.tools,
    messages: request.messages,
  });

  const systemTokens =
    attributed.basePrompt
    + attributed.skillCatalog
    + attributed.skillInstructions
    + attributed.memory;
  const toolTokens = attributed.builtinTools + attributed.mcpTools;
  const messageTokens = attributed.conversation + attributed.toolResults + attributed.other;
  const mediaTokens = request.messages.reduce(
    (sum, message) => sum + estimateMediaTokensInBlocks(message.content),
    0,
  );

  const outputReserveTokens =
    request.maxTokens !== undefined && Number.isFinite(request.maxTokens) && request.maxTokens > 0
      ? Math.min(Math.floor(request.maxTokens), limits.maxTokens)
      : Math.min(DEFAULT_OUTPUT_RESERVE_TOKENS, Math.floor(limits.maxTokens * 0.25));

  const providerOverheadTokens = PROVIDER_REQUEST_OVERHEAD_TOKENS;
  const totalInputTokens = systemTokens + toolTokens + messageTokens + providerOverheadTokens;
  const totalTokens = totalInputTokens + outputReserveTokens;
  const availableInputTokens = Math.max(0, limits.maxTokens - outputReserveTokens);
  const softTargetInputTokens = Math.min(limits.warningThreshold, availableInputTokens);

  return {
    model: request.model,
    contextWindow: limits.maxTokens,
    warningThreshold: limits.warningThreshold,
    contextWindowKnown: known !== undefined,
    systemTokens,
    toolTokens,
    messageTokens,
    mediaTokens,
    providerOverheadTokens,
    outputReserveTokens,
    totalInputTokens,
    totalTokens,
    availableInputTokens,
    softTargetInputTokens,
    exceedsSoftTarget: totalInputTokens > softTargetInputTokens,
  };
}

function blockHasProtectedReplayState(block: ContentBlock): boolean {
  if (block.type === "thinking" || block.type === "redacted_thinking") return true;
  if (typeof block.signature === "string" && block.signature.length > 0) return true;
  if (block.providerMetadata && Object.keys(block.providerMetadata).length > 0) return true;
  if (block.toolResultContent?.some(blockHasProtectedReplayState)) return true;
  return false;
}

function hasProtectedReplayState(messages: readonly Message[]): boolean {
  for (const message of messages) {
    if (typeof message.thinkingPrefix === "string" && message.thinkingPrefix.length > 0) {
      return true;
    }
    if (message.content.some(blockHasProtectedReplayState)) {
      return true;
    }
  }
  return false;
}

function isAlreadyLeanPreview(text: string): boolean {
  return LEAN_PREVIEW_TRAILER_RE.test(text);
}

function isAlreadyLeanDedup(text: string): boolean {
  return LEAN_DEDUP_RE.test(text);
}

function isPartialOrTruncatedReadOutput(text: string): boolean {
  return (
    isAlreadyLeanPreview(text)
    || isAlreadyLeanDedup(text)
    || (text.includes("[Warning: Line ") && text.includes("is too long; showing a bounded excerpt."))
    || text.includes("[Output truncated.")
  );
}

function isSteer(message: Message): boolean {
  return Boolean(message.internal && message.content.some(
    (block) => block.type === "text" && block.text?.startsWith(STEER_DIRECTIVE_PREFIX),
  ));
}

function hasComparisonIntentInCurrentTurn(messages: readonly Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user" || message.content.every((block) => block.type === "tool_result")) continue;
    const internal = isInternalUserMessage(message);
    if (internal && !isSteer(message)) continue;
    for (const block of message.content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const stripped = block.text.replace(/<environment-context>[\s\S]*?<\/environment-context>/g, "");
      if (COMPARISON_INTENT_RE.test(stripped)) return true;
    }
    if (!internal) break;
  }
  return false;
}

/**
 * Extract plain-text payload from a `tool_result` block. Returns `undefined` if the block
 * is an error, contains images/rich blocks, has inconsistent text representations, or is
 * already a lean preview or deduplicated reference.
 */
function extractPlainToolResultText(block: ContentBlock): string | undefined {
  if (block.type !== "tool_result") return undefined;
  if (block.isError === true) return undefined;
  if (block.imageData !== undefined || block.imageRef !== undefined) return undefined;
  if (block.providerMetadata && Object.keys(block.providerMetadata).length > 0) return undefined;
  if (typeof block.signature === "string" && block.signature.length > 0) return undefined;

  let text: string | undefined;
  if (block.toolResultContent !== undefined) {
    if (block.toolResultContent.length !== 1) return undefined;
    const inner = block.toolResultContent[0]!;
    if (
      inner.type !== "text"
      || typeof inner.text !== "string"
      || inner.imageData !== undefined
      || inner.imageRef !== undefined
      || (inner.providerMetadata && Object.keys(inner.providerMetadata).length > 0)
      || (typeof inner.signature === "string" && inner.signature.length > 0)
    ) {
      return undefined;
    }
    if (block.toolResult !== undefined && block.toolResult !== inner.text) {
      return undefined;
    }
    text = inner.text;
  } else if (typeof block.toolResult === "string") {
    text = block.toolResult;
  }

  if (!text || isAlreadyLeanPreview(text) || isAlreadyLeanDedup(text)) return undefined;
  return text;
}

interface PairedToolUse {
  readonly messageIndex: number;
  readonly block: ContentBlock;
}

/**
 * Build a map of unique preceding `tool_use` blocks by `toolCallId`.
 * Duplicate or missing IDs are marked `null` so uncertain pairing bails out safely.
 */
function indexToolUses(messages: readonly Message[]): Map<string, PairedToolUse | null> {
  const index = new Map<string, PairedToolUse | null>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type !== "tool_use") continue;
      const id = block.toolCallId;
      if (typeof id !== "string" || id.length === 0) continue;
      index.set(id, index.has(id) ? null : { messageIndex: i, block });
    }
  }
  return index;
}

/**
 * Find the latest message index where files on disk may have changed:
 * - any assistant message containing a tool_use outside `STRICT_READ_ONLY_TOOLS`
 *   (e.g. write_file, edit_file, run_command, subagent, activate_skill, MCP tools), OR
 * - any user message that is not purely `tool_result` blocks (a new human turn,
 *   between which external edits may have occurred).
 *
 * Only `read_file` calls whose `tool_use` message strictly follows the latest
 * non-read-only tool call AND whose `tool_result` has no later human turn are eligible.
 */
function findMutationBoundaries(messages: readonly Message[]): {
  latestMutatingToolMessageIndex: number;
  latestHumanTurnIndex: number;
} {
  let latestMutatingToolMessageIndex = -1;
  let latestHumanTurnIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type !== "tool_use") continue;
        if (!block.toolName || !STRICT_READ_ONLY_TOOLS.has(block.toolName)) {
          latestMutatingToolMessageIndex = i;
          break;
        }
      }
    } else if (message.role === "user") {
      const onlyToolResults =
        message.content.length > 0 && message.content.every((block) => block.type === "tool_result");
      if (!onlyToolResults && (!isInternalUserMessage(message) || isSteer(message))) {
        latestHumanTurnIndex = i;
      }
    }
  }

  return { latestMutatingToolMessageIndex, latestHumanTurnIndex };
}

function resolveRecoverySpec(
  toolUse: PairedToolUse,
  resultMessageIndex: number,
  text: string,
  boundaries: { latestMutatingToolMessageIndex: number; latestHumanTurnIndex: number },
): ReadFileRecoverySpec | undefined {
  const toolName = toolUse.block.toolName;
  const toolInput = toolUse.block.toolInput;

  // Narrow scope: only non-error plain-text read_file results in the current read-only tail.
  // Never probe filesystem paths parsed from tool/model output, and never touch diagnostics
  // or non-read_file tool outputs.
  if (toolName !== "read_file" || !toolInput || typeof toolInput.path !== "string") {
    return undefined;
  }

  const requestedPath = toolInput.path.trim();
  if (!requestedPath) return undefined;
  if (toolInput.start_page !== undefined || toolInput.end_page !== undefined) return undefined;
  if (DOCUMENT_EXTENSIONS.has(extname(requestedPath).toLowerCase())) return undefined;
  if (isPseudoFilesystemPath(requestedPath)) return undefined;
  // Do not trim single-line byte-capped excerpts where line-range retry cannot recover more.
  if (text.includes("[Warning: Line ") && text.includes("is too long; showing a bounded excerpt.")) {
    return undefined;
  }
  // If any potentially-mutating tool ran in this batch or later, or a new human turn
  // started after this read, do not treat the current file on disk as the original read.
  if (boundaries.latestMutatingToolMessageIndex >= toolUse.messageIndex) return undefined;
  if (boundaries.latestHumanTurnIndex > resultMessageIndex) return undefined;

  const rawStart = toolInput.start_line;
  const rawEnd = toolInput.end_line;
  const startLine =
    typeof rawStart === "number" && Number.isInteger(rawStart) && rawStart >= 1 ? rawStart : 1;
  const endLine =
    typeof rawEnd === "number" && Number.isInteger(rawEnd) && rawEnd >= startLine ? rawEnd : undefined;
  const encoding = typeof toolInput.encoding === "string" && toolInput.encoding.length > 0
    ? toolInput.encoding
    : undefined;

  return { requestedPath, startLine, endLine, encoding };
}

/**
 * Build a strict canonical key for C10 exact-option deduplication of `read_file` calls.
 * Returns `undefined` if the call is not strictly in the current turn, has unknown or
 * invalid options, or returned partial/truncated output.
 */
function buildDedupOptionsKey(
  toolUse: PairedToolUse,
  text: string,
  boundaries: { latestMutatingToolMessageIndex: number; latestHumanTurnIndex: number },
): string | undefined {
  if (toolUse.messageIndex <= boundaries.latestHumanTurnIndex) return undefined;
  if (boundaries.latestMutatingToolMessageIndex >= toolUse.messageIndex) return undefined;
  if (isPartialOrTruncatedReadOutput(text)) return undefined;

  const toolInput = toolUse.block.toolInput;
  if (!toolInput || typeof toolInput.path !== "string") return undefined;

  for (const [key, value] of Object.entries(toolInput)) {
    if (value !== undefined && !ALLOWED_READ_FILE_OPTIONS.has(key)) {
      return undefined;
    }
  }

  const requestedPath = toolInput.path.trim();
  if (!requestedPath) return undefined;

  const rawStart = toolInput.start_line;
  if (rawStart !== undefined && (typeof rawStart !== "number" || !Number.isInteger(rawStart) || rawStart < 1)) {
    return undefined;
  }
  const effectiveStart = rawStart ?? 1;

  const rawEnd = toolInput.end_line;
  if (rawEnd !== undefined && (typeof rawEnd !== "number" || !Number.isInteger(rawEnd) || rawEnd < effectiveStart)) {
    return undefined;
  }

  const rawEncoding = toolInput.encoding;
  if (rawEncoding !== undefined && (typeof rawEncoding !== "string" || rawEncoding.length === 0)) {
    return undefined;
  }

  return JSON.stringify([requestedPath, rawStart ?? null, rawEnd ?? null, rawEncoding ?? null]);
}

function formatDedupNotice(candidate: EligibleCandidate, keptCallId: string): string {
  const { requestedPath, startLine, endLine, encoding } = candidate.recovery;
  const rangePart = endLine !== undefined
    ? ` (lines ${startLine}-${endLine})`
    : startLine > 1
      ? ` (from line ${startLine})`
      : "";
  const encPart = encoding ? ` [${encoding}]` : "";
  return `${LEAN_DEDUP_MARKER} identical read_file output for ${JSON.stringify(requestedPath)}${rangePart}${encPart} omitted here; full identical evidence is retained in later tool_result callId=${JSON.stringify(keptCallId)} in this turn.]`;
}

/**
 * Max-min fair allocation (water-filling) of `budget` tokens across `items`.
 * Smaller items keep their full size; larger items share remaining budget equally,
 * floored at `MIN_PREVIEW_TOKENS`.
 */
function allocateFairBudgets(items: readonly { readonly tokens: number }[], budget: number): number[] {
  const count = items.length;
  if (count === 0) return [];
  const allocations = new Array<number>(count).fill(0);
  const order = items
    .map((item, idx) => ({ idx, tokens: item.tokens }))
    .sort((a, b) => a.tokens - b.tokens);

  let remainingBudget = Math.max(budget, count * MIN_PREVIEW_TOKENS);
  let remainingCount = count;

  for (const entry of order) {
    const share = Math.max(MIN_PREVIEW_TOKENS, Math.floor(remainingBudget / remainingCount));
    const granted = Math.min(entry.tokens, share);
    allocations[entry.idx] = granted;
    remainingBudget -= granted;
    remainingCount--;
  }

  return allocations;
}

function takePrefixWithinTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return "";
  if (estimateTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

function formatReadFilePreview(
  text: string,
  spec: ReadFileRecoverySpec,
  targetTokens: number,
): string | undefined {
  let header = "";
  let body = text;
  let startLine = spec.startLine;
  let knownEndLine = spec.endLine;

  const rangeHeaderMatch = text.match(/^(\[Lines (\d+)-(\d+) from [^\n]+\])\n([\s\S]*)$/);
  if (rangeHeaderMatch) {
    header = rangeHeaderMatch[1]!;
    const parsedStart = Number(rangeHeaderMatch[2]);
    const parsedEnd = Number(rangeHeaderMatch[3]);
    if (Number.isInteger(parsedStart) && parsedStart >= 1) startLine = parsedStart;
    if (knownEndLine === undefined && Number.isInteger(parsedEnd) && parsedEnd >= startLine) {
      knownEndLine = parsedEnd;
    }
    body = rangeHeaderMatch[4]!;
  }

  const lines = body.split("\n");
  const buildNotice = (shownEndLine: number, partialFirstLine: boolean): string => {
    const nextStart = partialFirstLine ? startLine : shownEndLine + 1;
    const endArg = knownEndLine !== undefined ? ` end_line=${knownEndLine}` : "";
    const encArg = spec.encoding ? ` encoding=${JSON.stringify(spec.encoding)}` : "";
    const shownDesc = partialFirstLine
      ? `prefix of line ${startLine}`
      : `lines ${startLine}-${shownEndLine}`;
    return `${LEAN_PREVIEW_MARKER} showing ${shownDesc} of ${JSON.stringify(spec.requestedPath)} (remaining lines omitted from this request view). Re-read current file contents with read_file path=${JSON.stringify(spec.requestedPath)} start_line=${nextStart}${endArg}${encArg} (reflects current file on disk, not a historical snapshot).]`;
  };

  // Reserve space for the header and the recovery notice.
  const sampleNotice = buildNotice(startLine + lines.length, false);
  const overheadTokens = estimateTokens(header) + estimateTokens(sampleNotice) + 4;
  const bodyBudget = Math.max(32, targetTokens - overheadTokens);

  // Binary search for the maximum number of complete leading lines fitting in bodyBudget.
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidateBody = lines.slice(0, mid).join("\n");
    if (estimateTokens(candidateBody) <= bodyBudget) lo = mid;
    else hi = mid - 1;
  }

  let previewBody: string;
  let notice: string;
  if (lo >= lines.length) {
    return undefined;
  } else if (lo >= 1) {
    previewBody = lines.slice(0, lo).join("\n");
    notice = buildNotice(startLine + lo - 1, false);
  } else {
    // First line alone exceeds budget: keep a bounded prefix of line 1.
    previewBody = takePrefixWithinTokens(lines[0] ?? "", bodyBudget);
    notice = buildNotice(startLine, true);
  }

  const prefix = header ? `${header}\n` : "";
  return `${prefix}${previewBody}\n\n${notice}`;
}

function formatPreview(candidate: EligibleCandidate, targetTokens: number): string | undefined {
  const preview = formatReadFilePreview(candidate.text, candidate.recovery, targetTokens);
  if (!preview) return undefined;
  const newTokens = estimateTokens(preview);
  if (candidate.tokens - newTokens < MIN_SAVED_TOKENS) return undefined;
  return preview;
}

function applyReplacement(block: ContentBlock, preview: string): ContentBlock {
  if (block.toolResultContent !== undefined) {
    const inner = block.toolResultContent[0]!;
    return {
      ...block,
      ...(block.toolResult !== undefined ? { toolResult: preview } : {}),
      toolResultContent: [{ ...inner, text: preview }],
    };
  }
  return {
    ...block,
    toolResult: preview,
  };
}

interface PreviewEdit {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly text: string;
  /** A dedup notice is valid only while this target's full evidence remains in the view. */
  readonly target?: { readonly messageIndex: number; readonly blockIndex: number };
}

const keyOf = (m: number, b: number) => `${m}:${b}`;

function applyEdits(request: StreamParams, edits: readonly PreviewEdit[]): StreamParams {
  if (edits.length === 0) return request;
  const messages = [...request.messages];
  for (const { messageIndex, blockIndex, text } of edits) {
    if (messages[messageIndex] === request.messages[messageIndex]) {
      const message = messages[messageIndex]!;
      messages[messageIndex] = { ...message, content: [...message.content] };
    }
    const content = messages[messageIndex]!.content;
    content[blockIndex] = applyReplacement(content[blockIndex]!, text);
  }
  return { ...request, messages };
}

function optimizeEdits(
  request: StreamParams,
  firstMutableMessage = 0,
  lockedTargets: ReadonlySet<string> = new Set(),
  estimate = estimateRequestTokens(request),
): PreviewEdit[] {
  const toolUses = indexToolUses(request.messages);
  const boundaries = findMutationBoundaries(request.messages);

  // Collect all eligible recoverable candidates and group by user message.
  const eligibleByMessage = new Map<number, EligibleCandidate[]>();
  const allEligible: EligibleCandidate[] = [];

  for (let m = firstMutableMessage; m < request.messages.length; m++) {
    const message = request.messages[m]!;
    if (message.role !== "user") continue;

    for (let b = 0; b < message.content.length; b++) {
      const block = message.content[b]!;
      if (block.type !== "tool_result" || lockedTargets.has(keyOf(m, b))) continue;
      const callId = block.toolCallId;
      if (typeof callId !== "string" || callId.length === 0) continue;

      const paired = toolUses.get(callId);
      // Require an unambiguous preceding tool_use pairing.
      if (!paired || paired.messageIndex >= m) continue;

      const text = extractPlainToolResultText(block);
      if (!text) continue;

      const recovery = resolveRecoverySpec(paired, m, text, boundaries);
      if (!recovery) continue;

      const tokens = estimateTokens(text);
      const dedupOptionsKey = buildDedupOptionsKey(paired, text, boundaries);
      const candidate: EligibleCandidate = {
        messageIndex: m,
        blockIndex: b,
        toolCallId: callId,
        text,
        tokens,
        recovery,
        dedupOptionsKey,
      };
      allEligible.push(candidate);
      const list = eligibleByMessage.get(m);
      if (list) list.push(candidate);
      else eligibleByMessage.set(m, [candidate]);
    }
  }

  if (allEligible.length === 0) {
    return [];
  }

  // Phase 0 (C10): Conservatively deduplicate exact repeated long `read_file` evidence
  // within the current turn (same tool options, byte-identical untruncated content,
  // no intervening possible mutation, no comparison intent). Keep the most recent copy
  // intact, and skip earlier warm-prefix messages (`m < last`) unless the request
  // already exceeds `softTargetInputTokens` (context-limit recovery).
  const dedupReplacements = new Map<string, string>();
  const dedupTargetByKey = new Map<string, string>();
  const candidateByKey = new Map<string, EligibleCandidate>();
  for (const candidate of allEligible) {
    candidateByKey.set(keyOf(candidate.messageIndex, candidate.blockIndex), candidate);
  }

  const lastMessageIndex = request.messages.length - 1;
  const groupsByOptions = new Map<string, EligibleCandidate[]>();
  for (const candidate of allEligible) {
    if (!candidate.dedupOptionsKey || candidate.tokens < MIN_DEDUP_READ_TOKENS) continue;
    const group = groupsByOptions.get(candidate.dedupOptionsKey);
    if (group) group.push(candidate);
    else groupsByOptions.set(candidate.dedupOptionsKey, [candidate]);
  }

  for (const group of groupsByOptions.values()) {
    if (group.length < 2) continue;
    const kept = group[group.length - 1]!;
    const keptKey = keyOf(kept.messageIndex, kept.blockIndex);

    for (let i = 0; i < group.length - 1; i++) {
      const earlier = group[i]!;
      // Require byte-identical content.
      if (earlier.text !== kept.text) continue;
      // Skip warm-prefix messages when cache refill penalty is uncertain.
      const isColdTail = earlier.messageIndex === lastMessageIndex;
      if (!isColdTail && !estimate.exceedsSoftTarget) continue;

      const notice = formatDedupNotice(earlier, kept.toolCallId);
      const saved = earlier.tokens - estimateTokens(notice);
      if (saved < MIN_SAVED_TOKENS) continue;

      const earlierKey = keyOf(earlier.messageIndex, earlier.blockIndex);
      dedupReplacements.set(earlierKey, notice);
      dedupTargetByKey.set(earlierKey, keptKey);
    }
  }

  const computePreviewReplacements = (
    activeDedups: ReadonlyMap<string, string>,
  ): Map<string, string> => {
    const previewReplacements = new Map<string, string>();
    let runningInputTokens = estimate.totalInputTokens;
    for (const [k, notice] of activeDedups.entries()) {
      const candidate = candidateByKey.get(k);
      if (candidate) {
        runningInputTokens -= candidate.tokens - estimateTokens(notice);
      }
    }

    // Phase 1 (C12): Bound aggregate eligible previews for large parallel tool batches.
    for (const [m, candidates] of eligibleByMessage.entries()) {
      const message = request.messages[m]!;
      const toolResultBlocks = message.content.filter((block) => block.type === "tool_result");
      if (toolResultBlocks.length < 2) continue;

      const activeCandidates = candidates.filter(
        (c) => !activeDedups.has(keyOf(c.messageIndex, c.blockIndex)),
      );
      if (activeCandidates.length === 0) continue;

      const activeSet = new Set(activeCandidates.map((c) => c.blockIndex));
      let nonEligibleBatchTokens = 0;
      for (let b = 0; b < message.content.length; b++) {
        const block = message.content[b]!;
        if (block.type !== "tool_result" || activeSet.has(b)) continue;
        const dedupNotice = activeDedups.get(keyOf(m, b));
        if (dedupNotice !== undefined) {
          nonEligibleBatchTokens += estimateTokens(dedupNotice);
          continue;
        }
        if (block.toolResultContent) {
          for (const inner of block.toolResultContent) {
            if (inner.text) nonEligibleBatchTokens += estimateTokens(inner.text);
            if (inner.imageData) nonEligibleBatchTokens += Math.ceil(inner.imageData.length / 1.5 / 750);
          }
        } else if (block.toolResult) {
          nonEligibleBatchTokens += estimateTokens(block.toolResult);
        }
      }

      const eligibleTotal = activeCandidates.reduce((sum, c) => sum + c.tokens, 0);
      const baseBatchBudget = Math.max(
        activeCandidates.length * MIN_PREVIEW_TOKENS,
        PARALLEL_BATCH_BUDGET_TOKENS - nonEligibleBatchTokens,
      );
      const excess = Math.max(0, runningInputTokens - estimate.softTargetInputTokens);
      const headroomBudget = excess > 0
        ? Math.max(activeCandidates.length * MIN_PREVIEW_TOKENS, eligibleTotal - excess)
        : baseBatchBudget;
      const effectiveBatchBudget = Math.min(baseBatchBudget, headroomBudget);

      if (eligibleTotal <= effectiveBatchBudget) continue;

      const allocations = allocateFairBudgets(activeCandidates, effectiveBatchBudget);
      for (let i = 0; i < activeCandidates.length; i++) {
        const candidate = activeCandidates[i]!;
        const target = allocations[i]!;
        if (candidate.tokens <= target) continue;
        const preview = formatPreview(candidate, target);
        if (!preview) continue;
        previewReplacements.set(keyOf(candidate.messageIndex, candidate.blockIndex), preview);
        runningInputTokens -= candidate.tokens - estimateTokens(preview);
      }
    }

    // Phase 2 (F07 / C07): If the whole request still exceeds the soft target, bound
    // remaining untouched eligible recoverable tool results fairly.
    if (runningInputTokens > estimate.softTargetInputTokens) {
      const remaining = allEligible.filter((c) => {
        const k = keyOf(c.messageIndex, c.blockIndex);
        return !activeDedups.has(k) && !previewReplacements.has(k);
      });
      if (remaining.length > 0) {
        const remainingTotal = remaining.reduce((sum, c) => sum + c.tokens, 0);
        const excess = runningInputTokens - estimate.softTargetInputTokens;
        const targetAggregate = Math.max(
          remaining.length * MIN_PREVIEW_TOKENS,
          remainingTotal - excess,
        );
        if (remainingTotal > targetAggregate) {
          const allocations = allocateFairBudgets(remaining, targetAggregate);
          for (let i = 0; i < remaining.length; i++) {
            const candidate = remaining[i]!;
            const target = allocations[i]!;
            if (candidate.tokens <= target) continue;
            const preview = formatPreview(candidate, target);
            if (!preview) continue;
            previewReplacements.set(keyOf(candidate.messageIndex, candidate.blockIndex), preview);
            runningInputTokens -= candidate.tokens - estimateTokens(preview);
          }
        }
      }
    }

    return previewReplacements;
  };

  // Ensure no C10 deduplication notice points to a kept result that was itself
  // truncated to a partial preview by Phase 1 or Phase 2.
  let previewReplacements = computePreviewReplacements(dedupReplacements);
  while (dedupReplacements.size > 0) {
    let invalidated = false;
    for (const [earlierKey, keptKey] of dedupTargetByKey.entries()) {
      if (previewReplacements.has(keptKey)) {
        dedupReplacements.delete(earlierKey);
        dedupTargetByKey.delete(earlierKey);
        invalidated = true;
      }
    }
    if (!invalidated) break;
    previewReplacements = computePreviewReplacements(dedupReplacements);
  }

  const replacements = new Map<string, string>([
    ...dedupReplacements.entries(),
    ...previewReplacements.entries(),
  ]);

  return [...replacements].map(([key, text]) => {
    const { messageIndex, blockIndex } = candidateByKey.get(key)!;
    const targetKey = dedupTargetByKey.get(key);
    const kept = targetKey === undefined ? undefined : candidateByKey.get(targetKey)!;
    return { messageIndex, blockIndex, text, target: kept && {
      messageIndex: kept.messageIndex, blockIndex: kept.blockIndex,
    } };
  });
}

function cacheContextEnabled(request: StreamParams): boolean {
  return request.optimizationPolicy?.mode === "lean" && leanFeatureEnabled(request.optimizationPolicy, "context");
}

/** Stateless view for callers without a previous dispatch. */
export function leanRequestView(request: StreamParams): StreamParams {
  if (!cacheContextEnabled(request) || hasProtectedReplayState(request.messages)
    || hasComparisonIntentInCurrentTurn(request.messages)) return request;
  return applyEdits(request, optimizeEdits(request));
}

export interface LeanContextDecision {
  readonly type: "decision";
  readonly prefix: "first_request" | "unchanged" | "appended" | "messages_changed" | "request_changed";
  readonly reason: "signed_replay" | "comparison" | "evidence_restored" | "no_change" | "cold_edits"
    | "missing_usage" | "missing_price" | "keep_warm" | "rewrite_warm";
  readonly sharedPrefixMessages: number;
  readonly replayedBlocks: number;
  readonly newEdits: number;
  readonly estimatedInputTokens?: number;
  /** Positive means cheaper than the suffix-only alternative. A forecast, not realized savings. */
  readonly predictedNetSavingsUsd?: number;
}

export interface LeanContextUsage {
  readonly type: "usage";
  readonly attemptId: string;
  readonly outcome: AttemptRecord["outcome"];
  readonly usageSource: AttemptRecord["usageSource"];
  readonly usage: NormalizedTokenUsage;
  readonly costStatus: AttemptRecord["costStatus"];
  readonly costUsd?: number;
  readonly priceVersion?: string;
}

export type LeanContextSignal = LeanContextDecision | LeanContextUsage;

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function warmRewriteDecision(saved: number, priorEstimate: number | undefined, usage: NormalizedTokenUsage | undefined, pricing: ModelPricing | undefined): {
  reason: "missing_usage" | "missing_price" | "keep_warm" | "rewrite_warm";
  predictedNetSavingsUsd?: number;
} {
  if (!usage || !Number.isFinite(usage.totalInputTokens) || usage.totalInputTokens <= 0) {
    return { reason: "missing_usage" };
  }
  // Don't forecast across tier cliffs or assume an unreported cache rate is zero.
  const tier = pricing?.tiers.length === 1 ? pricing.tiers[0] : undefined;
  const input = tier?.inputPerMillionUsd;
  const read = tier?.cacheReadPerMillionUsd;
  const write = tier?.cacheWritePerMillionUsd;
  const valid = (rate: number | undefined): rate is number => rate !== undefined && Number.isFinite(rate) && rate >= 0;
  if (!tier || tier.maxInputTokens !== undefined || !valid(input) || !valid(read) || !valid(write)) {
    return { reason: "missing_price" };
  }
  // One request only. In the worst case *all* previously billed input (not only
  // last call's hits) could be warm. Charge its full potential refill premium.
  // Value avoided input at the cheapest rate, discount heuristic token savings,
  // and leave a recovery allowance. Do not count any hypothetical later hits.
  const refill = Math.max(input, read, write);
  const previouslySent = Math.max(usage.totalInputTokens, priorEstimate ?? 0);
  const penalty = previouslySent * (refill - Math.min(input, read, write));
  const recovery = Math.max(MIN_SAVED_TOKENS, Math.ceil(saved * 0.1)) * refill;
  const predictedNetSavingsUsd = (Math.floor(saved * 0.8) * Math.min(input, read, write) - penalty - recovery) / 1_000_000;
  if (!Number.isFinite(predictedNetSavingsUsd)) return { reason: "missing_price" };
  return { reason: saved >= MIN_SAVED_TOKENS && predictedNetSavingsUsd > 0 ? "rewrite_warm" : "keep_warm", predictedNetSavingsUsd };
}

/** One main-dispatch history per loop. Never stores transcript copies or emits content in signals. */
export class LeanContextCache {
  private previous?: {
    header: string;
    canonical: string[];
    edits: readonly PreviewEdit[];
    estimatedInputTokens?: number;
    usage?: NormalizedTokenUsage;
  };

  constructor(private readonly pricing?: ModelPricing, private readonly onSignal?: (signal: LeanContextSignal) => void) {}

  dispatch(request: StreamParams, provider: string, adapterPrefix: string): StreamParams {
    if (!cacheContextEnabled(request)) {
      this.previous = undefined;
      return request;
    }
    const previous = this.previous;
    const header = fingerprint([provider, adapterPrefix, request.model, request.systemPrompt, request.tools, request.effort, request.maxTokens]);
    const canonical = request.messages.map(fingerprint);
    let shared = 0;
    if (previous?.header === header) {
      while (shared < canonical.length && previous.canonical[shared] === canonical[shared]) shared++;
    }
    const prefix: LeanContextDecision["prefix"] = !previous ? "first_request" : previous.header !== header
      ? "request_changed" : shared < previous.canonical.length ? "messages_changed"
      : shared < canonical.length ? "appended" : "unchanged";
    const publish = (reason: LeanContextDecision["reason"], retained: PreviewEdit[] = [], edits: PreviewEdit[] = [],
      estimatedInputTokens?: number, predictedNetSavingsUsd?: number): StreamParams => {
      this.previous = { header, canonical, edits: [...retained, ...edits], estimatedInputTokens };
      this.onSignal?.({
        type: "decision", prefix, reason, sharedPrefixMessages: shared, replayedBlocks: retained.length,
        newEdits: edits.length, estimatedInputTokens, predictedNetSavingsUsd,
      });
      return applyEdits(request, this.previous.edits);
    };

    if (hasProtectedReplayState(request.messages)) return publish("signed_replay");
    if (hasComparisonIntentInCurrentTurn(request.messages)) return publish("comparison");

    const retained: PreviewEdit[] = [];
    const locked = new Set<string>();
    let restored = false;
    if (shared > 0 && previous?.edits.length) {
      const uses = indexToolUses(request.messages);
      const boundaries = findMutationBoundaries(request.messages);
      const eligible = (m: number, b: number) => {
        const block = request.messages[m]!.content[b]!;
        const use = block.toolCallId && uses.get(block.toolCallId);
        const text = extractPlainToolResultText(block);
        return use && text && resolveRecoverySpec(use, m, text, boundaries);
      };
      for (const edit of previous.edits) {
        if (edit.messageIndex >= shared) continue;
        const target = edit.target;
        if (!eligible(edit.messageIndex, edit.blockIndex) || (target &&
            (target.messageIndex >= shared || !eligible(target.messageIndex, target.blockIndex)))) {
          restored = true;
          continue;
        }
        retained.push(edit);
        if (target) locked.add(keyOf(target.messageIndex, target.blockIndex));
      }
    }
    const replay = applyEdits(request, retained);
    const replayEstimate = estimateRequestTokens(replay);
    const tail = shared === request.messages.length ? [] : optimizeEdits(replay, shared, locked, replayEstimate);
    const tailEstimate = tail.length ? estimateRequestTokens(applyEdits(replay, tail)) : replayEstimate;
    // Compare both ways of handling new pressure, even if trimming the tail
    // already fits: a batched rewrite might retain more useful recent evidence.
    // With no material new input, never churn old previews.
    if (!restored && shared > 0 && prefix === "appended" && replayEstimate.exceedsSoftTarget) {
      const alternate = optimizeEdits(replay, 0, locked, replayEstimate);
      if (alternate.some(edit => edit.messageIndex < shared)) {
        const estimate = estimateRequestTokens(applyEdits(replay, alternate));
        const { reason, predictedNetSavingsUsd } = warmRewriteDecision(
          tailEstimate.totalInputTokens - estimate.totalInputTokens, previous?.estimatedInputTokens, previous?.usage, this.pricing,
        );
        return reason === "rewrite_warm"
          ? publish(reason, retained, alternate, estimate.totalInputTokens, predictedNetSavingsUsd)
          : publish(reason, retained, tail, tailEstimate.totalInputTokens, predictedNetSavingsUsd);
      }
    }
    return publish(restored ? "evidence_restored" : tail.length ? "cold_edits" : "no_change", retained, tail, tailEstimate.totalInputTokens);
  }

  observe(attempt: AttemptRecord | undefined): void {
    if (!attempt || !this.previous) return;
    if (attempt.outcome === "ok" && attempt.usageSource === "provider") this.previous.usage = attempt.usage;
    if (!this.onSignal) return;
    const cost = this.pricing ? priceAttempt(attempt.usage, attempt.usageSource, this.pricing) : attempt;
    this.onSignal({
      type: "usage", attemptId: attempt.attemptId, outcome: attempt.outcome, usageSource: attempt.usageSource,
      usage: attempt.usage, costStatus: cost.costStatus, costUsd: cost.costUsd, priceVersion: cost.priceVersion,
    });
  }
}
