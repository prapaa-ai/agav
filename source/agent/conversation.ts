import { isDeepStrictEqual } from "node:util";
import type { Message, ContentBlock, InvocationReason, ToolSchema } from "../providers/types.js";
import { COMPACTION_PLACEHOLDER_PREFIX } from "./internal-prompts.js";
import type { PromptSegment } from "../utils/usage-attribution.js";
import {
  estimateConversationTokens,
  estimateMessageTokens,
  estimateTokens,
  getContextLimits,
} from "../utils/tokens.js";

const KEEP_RECENT_TOOL_IMAGE_RESULTS = 3;
// Stale images are only cut back once this many extra image results accumulate, so a
// rewrite (and the prompt-cache invalidation it causes) happens once per batch, not per image.
const STALE_TOOL_IMAGE_SLACK = 3;

/** Only the prefix that can no longer be reconstructed from retained messages.
 * The common suffix (usually all messages) is stored just once, in `messages`. */
export interface TranscriptState {
  transcriptPrefix?: Message[];
  transcriptTailStart?: number;
  transcriptComplete?: boolean;
}

export interface SessionExportContext extends TranscriptState {
  systemPrompt?: string;
  tools?: ToolSchema[];
}

export class ConversationState {
  private messages: Message[] = [];
  private thinkingPrefix?: string;
  private transcript?: Message[];
  private transcriptCopies = new WeakMap<Message, Message>();

  private complete = true;
  private diverged = false;

  constructor(recordTranscript = false) {
    if (recordTranscript) this.transcript = [];
  }

  private recordMessage(message: Message): void {
    if (!this.transcript) return;
    const copy = structuredClone(message);
    this.transcriptCopies.set(message, copy);
    this.transcript.push(copy);
  }

  private appendMessage(message: Message): void {
    this.messages.push(message);
    this.recordMessage(message);
  }

  /** Original execution history, independent of context trimming and summaries. */
  getTranscript(): Message[] {
    return structuredClone(this.transcript ?? this.messages);
  }

  /** False if a restore (or an unrecorded context rewrite) lost originals. */
  get isTranscriptComplete(): boolean { return this.complete; }

  private markContextRewrite(): void {
    this.diverged = true;
    if (!this.transcript) this.complete = false;
    this.clearReportedInputTokens();
  }

  getTranscriptState(): TranscriptState {
    const state: TranscriptState = { transcriptComplete: this.complete };
    if (!this.diverged || !this.transcript) return state;
    let retained = this.messages.length, original = this.transcript.length;
    while (retained && original && isDeepStrictEqual(this.messages[retained - 1], this.transcript[original - 1])) {
      retained--; original--;
    }
    if (retained || original) {
      // The store snapshots these immutable originals; never include the retained tail twice.
      state.transcriptPrefix = this.transcript.slice(0, original);
      state.transcriptTailStart = retained;
    }
    return state;
  }

  getExportContext(): SessionExportContext {
    return { ...this.getTranscriptState(), systemPrompt: this.systemPrompt, tools: this.getTools() };
  }

  // Effective prompt from the main loop, including stable per-turn context.
  private systemPrompt?: string;
  // Component spans of `systemPrompt` for `/usage`; always replaced with it.
  private systemPromptSegments?: PromptSegment[];
  // Effective tool schemas last sent to the provider (for SFT/distillation export).
  private tools?: ToolSchema[];

  setSystemPrompt(prompt: string, segments?: PromptSegment[]): void {
    this.systemPrompt = prompt;
    this.systemPromptSegments = segments;
  }

  getSystemPrompt(): string | undefined {
    return this.systemPrompt;
  }

  getSystemPromptSegments(): PromptSegment[] | undefined {
    return this.systemPromptSegments;
  }

  setTools(tools: ToolSchema[]): void {
    this.tools = structuredClone(tools);
  }

  getTools(): ToolSchema[] | undefined {
    return this.tools ? structuredClone(this.tools) : undefined;
  }

  private model = "";
  private contextWindow?: number;
  private _compacted = false;
  private _lastCompactionSummary = "";
  private _cachedTokenCount: number | undefined;
  private reportedInputTokens?: number;
  private reportedAtEstimatedTokens?: number;
  /**
   * User-supplied context windows for models no catalog can report — OpenRouter
   * stealth models are the motivating case, deliberately excluded from the
   * public model listing. Keyed by model name and kept independent of
   * `contextWindow`/`setModel` so switching models and back does not forget
   * the answer and re-prompt.
   */
  private manualContextWindows = new Map<string, number>();
  // Remember automatic defaults separately: suppress repeat prompts without
  // preventing provider metadata from replacing the assumed window later.
  private assumedContextWindows = new Set<string>();

  hasAssumedContextWindow(model: string): boolean {
    return this.assumedContextWindows.has(model);
  }

  setAssumedContextWindow(model: string): void {
    this.assumedContextWindows.add(model);
  }

  setModel(model: string): void {
    // A window resolved for the previous model says nothing about the new one,
    // so drop it and let the provider re-report.
    if (model !== this.model) {
      this.contextWindow = undefined;
      this.clearReportedInputTokens();
    }
    this.model = model;
  }

  /**
   * Record the real context window reported by the provider, overriding the
   * name-based estimate. Ollama models are the motivating case: their names
   * carry no context information, so without this they fall back to a generic
   * 128k while the server is actually enforcing something far smaller.
   */
  setContextWindow(tokens: number | undefined): void {
    this.contextWindow = tokens !== undefined && tokens > 0 ? tokens : undefined;
  }

  getContextWindow(): number | undefined {
    return this.contextWindow;
  }

  /** Input size the provider reported for the latest request; dropped when the messages are rewritten. */
  setReportedInputTokens(tokens: number | undefined): void {
    this.reportedInputTokens = tokens !== undefined && tokens > 0 ? tokens : undefined;
    this.reportedAtEstimatedTokens = this.reportedInputTokens === undefined ? undefined : this.tokenCount;
  }

  getReportedInputTokens(): number | undefined {
    return this.reportedInputTokens;
  }

  /** Latest provider count plus messages added since that request was measured. */
  getReportedContextTokens(): number | undefined {
    if (this.reportedInputTokens === undefined || this.reportedAtEstimatedTokens === undefined) return undefined;
    return this.reportedInputTokens + Math.max(0, this.tokenCount - this.reportedAtEstimatedTokens);
  }

  private clearReportedInputTokens(): void {
    this.reportedInputTokens = undefined;
    this.reportedAtEstimatedTokens = undefined;
  }

  /** A previously recorded manual context window for `model`, if the user supplied one. */
  getManualContextWindow(model: string): number | undefined {
    return this.manualContextWindows.get(model);
  }

  /** Remember a user-supplied context window for `model` so later turns do not re-prompt. */
  setManualContextWindow(model: string, tokens: number): void {
    if (tokens > 0) this.manualContextWindows.set(model, tokens);
  }

  addUserMessage(
    text: string,
    extraBlocks?: ContentBlock[],
    displayText?: string,
    sourceText?: string,
    invocationReason?: InvocationReason,
    autoContinuation = false,
  ): void {
    const content: ContentBlock[] = [{ type: "text", text }];
    if (extraBlocks) {
      content.push(...extraBlocks);
    }
    this.appendMessage({
      role: "user",
      content,
      ...(displayText ? { displayText } : {}),
      ...(sourceText ? { sourceText } : {}),
      ...(invocationReason ? { invocationReason } : {}),
      ...(autoContinuation ? { autoContinuation: true } : {}),
    });
    this.invalidateTokenCache();
  }

  /**
   * A user turn the agent injects to steer itself. Flagged so the transcript
   * can leave it out — the model needs to see it, the user should not.
   */
  addInternalUserMessage(text: string): void {
    this.appendMessage({ role: "user", content: [{ type: "text", text }], internal: true });
    this.invalidateTokenCache();
  }

  /**
   * Append a text block to the newest user message. Used to attach per-turn
   * environment context after the turn's message already exists, keeping
   * volatile text at the tail of the request where it cannot invalidate the
   * provider's prefix cache. No-op when the newest message is not a user turn.
   */
  appendToLastUserMessage(text: string): void {
    if (!text) return;
    const last = this.messages[this.messages.length - 1];
    if (!last || last.role !== "user") return;
    last.content.push({ type: "text", text });
    const copy = this.transcriptCopies.get(last);
    if (copy && this.transcript) {
      const replacement = { ...copy, content: [...copy.content, { type: "text" as const, text }] };
      this.transcript[this.transcript.lastIndexOf(copy)] = replacement;
      this.transcriptCopies.set(last, replacement);
    }
    this.invalidateTokenCache();
  }

  /**
   * Insert a mid-turn user message (e.g. a /steer directive) into the running
   * conversation. Placement is protocol-constrained: providers such as
   * Anthropic reject any user message that lands between an assistant tool_use
   * and its matching tool_result, so the message is inserted after the last
   * complete tool cycle. When no tool results are pending — including an empty
   * history, which would otherwise start with two user turns in a row — it is
   * appended to the end instead.
   */
  injectUserMessage(text: string): void {
    if (!text.trim()) return;

    const answeredToolIds = new Set<string>();
    for (const msg of this.messages) {
      if (msg.role !== "user") continue;
      for (const block of msg.content) {
        if (block.type === "tool_result" && block.toolCallId) {
          answeredToolIds.add(block.toolCallId);
        }
      }
    }

    // Walk back past trailing assistant tool_use blocks whose answers have not
    // been added yet; insertion must land after their tool_results do.
    let insertAt = this.messages.length;
    while (insertAt > 0) {
      const msg = this.messages[insertAt - 1]!;
      if (msg.role !== "assistant") break;
      const hasPendingToolUse = msg.content.some(
        (block) => block.type === "tool_use" && block.toolCallId && !answeredToolIds.has(block.toolCallId),
      );
      if (!hasPendingToolUse) break;
      insertAt--;
    }

    const injected: Message = {
      role: "user",
      content: [{ type: "text", text }],
      internal: true,
    };
    const nextCopy = this.messages[insertAt] && this.transcriptCopies.get(this.messages[insertAt]!);
    this.messages.splice(insertAt, 0, injected);
    this.recordMessage(injected);
    if (this.transcript && nextCopy) {
      const copy = this.transcript.pop()!;
      this.transcript.splice(this.transcript.indexOf(nextCopy), 0, copy);
    }
    this.invalidateTokenCache();
  }

  addAssistantMessage(content: ContentBlock[], reasoning?: string): void {
    this.appendMessage({
      role: "assistant",
      content,
      ...(reasoning ? { reasoning } : {}),
      ...(this.thinkingPrefix && content.some(block => block.type === "thinking" || block.type === "redacted_thinking")
        ? { thinkingPrefix: this.thinkingPrefix } : {}),
    });
    this.invalidateTokenCache();
  }

  addToolResults(results: ContentBlock[]): void {
    this.appendMessage({ role: "user", content: results });
    this.invalidateTokenCache();
  }

  getMessages(): Message[] {
    return [...this.messages];
  }

  clear(): void {
    this.thinkingPrefix = undefined;
    this.systemPrompt = undefined;
    this.systemPromptSegments = undefined;
    this.tools = undefined;
    this.messages = [];
    if (this.transcript) this.transcript = [];
    this.transcriptCopies = new WeakMap();
    this._compacted = false;
    this._lastCompactionSummary = "";
    this.complete = true;
    this.diverged = false;
    this.clearReportedInputTokens();
    this.invalidateTokenCache();
  }

  get length(): number {
    return this.messages.length;
  }

  get tokenCount(): number {
    if (this._cachedTokenCount === undefined) {
      this._cachedTokenCount = estimateConversationTokens(this.messages);
    }
    return this._cachedTokenCount;
  }

  private invalidateTokenCache(): void {
    this._cachedTokenCount = undefined;
  }

  get wasCompacted(): boolean {
    return this._compacted;
  }

  get lastCompactionSummary(): string {
    return this._lastCompactionSummary;
  }

  setMessages(messages: Message[], compacted = false, context?: SessionExportContext): void {
    this.thinkingPrefix = undefined;
    this.systemPrompt = context?.systemPrompt;
    this.systemPromptSegments = undefined;
    this.tools = context?.tools && structuredClone(context.tools);
    this.messages = this.sanitizeMessages([...messages]);
    this._lastCompactionSummary = "";
    this._compacted = compacted;
    // Preserve even entries that are not valid *provider* messages (e.g. a
    // reasoning-only response) when loading a recorded transcript.
    const sanitized = this.messages.length !== messages.length || this.messages.some((message, i) => message !== messages[i]);
    const recorded = context?.transcriptComplete !== undefined;
    this.diverged = context?.transcriptPrefix !== undefined || (recorded && sanitized);
    const missingPrefix = context?.transcriptTailStart !== undefined && context.transcriptPrefix === undefined;
    this.complete = !missingPrefix && (context?.transcriptComplete ?? !compacted);
    if (this.transcript) {
      this.transcriptCopies = new WeakMap();
      if (context?.transcriptPrefix !== undefined) {
        this.transcript = structuredClone(context.transcriptPrefix);
        // The tail is an exact shared suffix, not a guess based on lengths.
        for (const message of messages.slice(context.transcriptTailStart)) this.recordMessage(message);
      } else {
        this.transcript = [];
        for (const message of recorded ? messages : this.messages) this.recordMessage(message);
      }
    } else if (this.diverged) this.complete = false;
    this.clearReportedInputTokens();
    this.invalidateTokenCache();
  }

  private linkRetainedCopies(): void {
    if (!this.transcript) return;
    let index = this.transcript.length - 1;
    for (let i = this.messages.length - 1; i >= 0 && index >= 0; i--) {
      const message = this.messages[i]!;
      // Only the trailing user message and pending tool calls can be edited.
      if (!isDeepStrictEqual(message, this.transcript[index])) break;
      this.transcriptCopies.set(message, this.transcript[index--]!);
    }
  }

  private sanitizeMessages(messages: Message[]): Message[] {
    const toolCallIds = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "assistant") {
        for (const block of msg.content) {
          if (block.type === "tool_use" && block.toolCallId) {
            toolCallIds.add(block.toolCallId);
          }
        }
      }
    }
    return messages.map((msg) => {
      const filtered = msg.content.filter((block) => {
        // Providers reject an empty text block outright, so one saved into a
        // session file would make every later request fail until the session
        // was abandoned. Drop it here and the session loads clean again.
        if (block.type === "text" && !block.text?.trim()) return false;
        if (msg.role === "user" && block.type === "tool_result" && block.toolCallId) {
          return toolCallIds.has(block.toolCallId);
        }
        return true;
      });
      if (filtered.length === 0) return null;
      if (filtered.length === msg.content.length) return msg;
      return { ...msg, content: filtered };
    }).filter((msg): msg is Message => msg !== null);
  }

  /**
   * Walk a split point backwards until it no longer cuts a tool cycle in half.
   * Both halves are used as standalone conversations — the dropped half is sent
   * off to be summarized, the kept half becomes the new history — and providers
   * reject either one if a tool_result has lost its tool_use. Moving the
   * boundary onto the assistant turn that opened the cycle keeps the pair
   * together on the same side.
   */
  private safeSplitPoint(index: number): number {
    let split = index;
    while (split > 0 && this.messages[split]!.content.some((block) => block.type === "tool_result")) {
      split--;
    }
    return split;
  }

  /** Claude signatures bind to the original prefix, system prompt, and tools. */
  private withoutThinking(messages: Message[]): Message[] {
    return messages.map((msg) => ({
      ...msg,
      content: msg.content.filter((block) => block.type !== "thinking" && block.type !== "redacted_thinking"),
    })).filter((msg) => msg.content.length > 0);
  }

  /** Only an assistant response surviving thinking stripping without tool calls
   * closes a tool round. Thinking-only responses and user steers/results
   * (even a new invocation after cancellation) do not.
   */
  private activeToolRoundStart(): number | undefined {
    let start: number | undefined;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i]!;
      if (message.role !== "assistant") continue;
      if (!message.content.some(block => block.type !== "thinking" && block.type !== "redacted_thinking")) continue;
      if (!message.content.some(block => block.type === "tool_use")) break;
      start = i;
    }
    return start;
  }

  /** Reconcile signed replay before each request, including after session reload.
   * Missing provenance is not proof that a legacy signature matches this prefix.
   */
  prepareThinkingPrefix(prefix: string): void {
    const invalid = this.messages.some(message => message.content.some(block =>
      block.type === "thinking" || block.type === "redacted_thinking") && message.thinkingPrefix !== prefix);
    if (invalid) {
      this.markContextRewrite();
      const active = this.activeToolRoundStart();
      // Removing stale thinking alone from an active tool round is invalid too.
      // Restart that round as historical text, keeping results without asking
      // the provider to resume tool calls signed under a different prefix.
      this.messages = this.withoutThinking(this.messages.map((message, index) => {
        if (active === undefined || index < active) return message;
        return { ...message, content: message.content.flatMap((block): ContentBlock[] => {
          if (block.type === "tool_use") return [{ type: "text", text:
            `[Previous tool call ${block.toolCallId}: ${block.toolName}] ${JSON.stringify(block.toolInput ?? {})}` }];
          if (block.type === "tool_result") return [{ type: "text", text:
            `[Previous tool result ${block.toolCallId}${block.isError ? " (error)" : ""}] ${block.toolResult ?? ""}` },
            ...(block.toolResultContent ?? [])];
          return [block];
        }) };
      }));
      if (active !== undefined) {
        this.messages.push({ role: "user", internal: true, content: [{ type: "text", text:
          "[Request prefix changed. The previous tool round is now historical context, not pending tool calls. Continue using the recorded results; do not repeat completed actions.]" }] });
      }
      this.linkRetainedCopies();
      this.invalidateTokenCache();
    }
    this.thinkingPrefix = prefix;
  }

  private countToolImageResults(): number {
    let count = 0;
    for (const msg of this.messages) {
      if (msg.role !== "user") continue;
      for (const block of msg.content) {
        if (block.type === "tool_result" && block.toolResultContent?.some(b => b.type === "image")) count++;
      }
    }
    return count;
  }

  /**
   * Replace image previews in all but the most recent image-containing tool results with a text
   * note (path and dimensions) so they stop being resent on every request.
   * User-attached images live outside tool results and are never touched.
   */
  private dropStaleImages(keepRecent: number): boolean {
    let keptResults = 0;
    let changed = false;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i]!;
      if (msg.role !== "user") continue;
      for (const block of msg.content) {
        if (block.type !== "tool_result" || !block.toolResultContent?.some(b => b.type === "image")) continue;
        if (keptResults < keepRecent) { keptResults++; continue; }
        const sourcePath = block.toolResultContent
          .map(b => b.type === "text" ? b.text?.match(/^(?:Path|Document): (.+)$/m)?.[1] : undefined)
          .find(Boolean);
        block.toolResultContent = block.toolResultContent.map((b): ContentBlock => {
          if (b.type !== "image") return b;
          const dimensions = b.imageWidth && b.imageHeight ? ` (${b.imageWidth}x${b.imageHeight})` : "";
          return { type: "text", text: sourcePath
            ? `[Image omitted from context: ${sourcePath}${dimensions}. Read the file again if needed.]`
            : `[Image omitted from context: source unavailable${dimensions}. Re-run the tool that produced this image if needed.]` };
        });
        changed = true;
      }
    }
    // Blocks were mutated in place; the cached token count must not keep the images.
    if (changed) this.invalidateTokenCache();
    return changed;
  }

  private trimStaleToolImages(): boolean {
    // Hysteresis: while the count is within the slack, leave history untouched so the
    // prompt prefix stays stable. Once exceeded, cut back to the newest KEEP in one step.
    if (this.countToolImageResults() <= KEEP_RECENT_TOOL_IMAGE_RESULTS + STALE_TOOL_IMAGE_SLACK) return false;
    const changed = this.dropStaleImages(KEEP_RECENT_TOOL_IMAGE_RESULTS);
    if (!changed) return false;
    this.markContextRewrite();
    this.messages = this.withoutThinking(this.messages);
    this.linkRetainedCopies();
    this.invalidateTokenCache();
    return true;
  }

  private trimToolResults(targetTokens: number, preserveRecent: number): void {
    let trimmed = this.trimStaleToolImages();
    const trimBoundary = Math.max(0, this.messages.length - preserveRecent);
    let currentTokens = this.tokenCount; // read once, cached

    for (let i = 0; i < trimBoundary; i++) {
      const msg = this.messages[i]!;
      if (msg.role !== "user") continue;

      for (const block of msg.content) {
        if (block.type === "tool_result" && block.toolResult && block.toolResult.length > 500) {
          const before = estimateTokens(block.toolResult);
          block.toolResult = block.toolResult.slice(0, 200) + "\n...(trimmed)";
          block.toolResultContent = undefined;
          const delta = before - estimateTokens(block.toolResult);
          trimmed = true;
          currentTokens -= delta;
        }
      }

      if (currentTokens <= targetTokens) break;
    }
    if (trimmed) {
      this.markContextRewrite();
      // Even trim-only compaction changes the prefix of later thinking blocks.
      this.messages = this.withoutThinking(this.messages);
      this.linkRetainedCopies();
      this.invalidateTokenCache();
    }
  }

  async compactIfNeeded(
    force = false,
    summarize?: (messages: Message[]) => Promise<string>,
  ): Promise<{ compacted: boolean; droppedCount: number; summary?: string }> {
    const active = this.activeToolRoundStart();
    if (active !== undefined && this.messages.slice(active).some(message => message.content.some(block =>
      block.type === "thinking" || block.type === "redacted_thinking"))) {
      // This includes trim-only and forced overflow recovery: rewriting ANY
      // prefix invalidates the thinking still required by the continuation.
      return { compacted: false, droppedCount: 0 };
    }
    // Run on every request boundary, even while comfortably below the context
    // warning threshold. This mutation is idempotent, so a stable transcript
    // does not keep rewriting or invalidating the provider's prompt cache.
    this.trimStaleToolImages();
    const limits = getContextLimits(this.model, this.contextWindow);
    const currentTokens = this.tokenCount;

    if (!force && currentTokens < limits.warningThreshold) {
      return { compacted: false, droppedCount: 0 };
    }

    // Phase 1: Trim old tool results before dropping messages
    this.trimToolResults(limits.warningThreshold, 8);
    if (!force && this.tokenCount < limits.warningThreshold) {
      return { compacted: false, droppedCount: 0 };
    }

    if (this.messages.length <= 4) {
      return { compacted: false, droppedCount: 0 };
    }

    // When forced, drop roughly half the messages; otherwise keep what fits in 60% of context
    const targetTokens = force
      ? Math.floor(currentTokens * 0.5)
      : Math.floor(limits.maxTokens * 0.6);
    let keepFrom = this.messages.length;
    let runningTokens = 0;

    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msgTokens = estimateMessageTokens(this.messages[i]!);
      if (runningTokens + msgTokens > targetTokens) break;
      runningTokens += msgTokens;
      keepFrom = i;
    }

    // Keep at least the last 4 messages
    keepFrom = Math.min(keepFrom, Math.max(0, this.messages.length - 4));
    keepFrom = this.safeSplitPoint(keepFrom);

    if (keepFrom <= 0) {
      return { compacted: false, droppedCount: 0 };
    }

    const droppedCount = keepFrom;
    const droppedMessages = this.messages.slice(0, keepFrom);
    const userMsgCount = droppedMessages.filter((m) => m.role === "user").length;

    const placeholder = `${COMPACTION_PLACEHOLDER_PREFIX} (${userMsgCount} exchanges) was compacted to save context. Continue from here.]`;
    let summaryText = placeholder;

    if (summarize) {
      try {
        // Summarization uses a different system prompt and no tools.
        summaryText = await summarize(this.withoutThinking(droppedMessages));
      } catch {
        summaryText = placeholder;
      }
    }

    // A blank summary would become an empty text block, which providers reject
    // outright ("text content blocks must be non-empty") — so every message
    // sent after the compaction fails, not just this one.
    if (!summaryText.trim()) summaryText = placeholder;

    // The summary stands in for turns the user did type, but it is written by
    // the agent — showing it verbatim as a user message is how a resumed
    // transcript ends up quoting instructions back at the user.
    const summary: Message = {
      role: "user",
      content: [{ type: "text", text: summaryText }],
      internal: true,
    };

    this.messages = this.sanitizeMessages([summary, ...this.withoutThinking(this.messages.slice(keepFrom))]);
    this.markContextRewrite();
    this.linkRetainedCopies();
    this._compacted = true;
    this._lastCompactionSummary = summaryText;
    this.invalidateTokenCache();

    return { compacted: true, droppedCount, summary: summaryText };
  }
}
