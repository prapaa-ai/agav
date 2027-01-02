export type Role = "user" | "assistant";

/** Explains when a turn or command was started by an automated workflow. */
export interface InvocationReason {
  source: "loop" | "schedule" | "watch";
  detail: string;
}

export interface ContentBlock {
  type: "text" | "tool_use" | "tool_result" | "image" | "thinking" | "redacted_thinking";
  /** Claude thinking is opaque replay state, not user-visible text. */
  thinking?: string;
  signature?: string;
  data?: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string;
  toolResultContent?: ContentBlock[];
  isError?: boolean;
  imageData?: string;
  imageMediaType?: string;
  imageWidth?: number;
  imageHeight?: number;
  /** Persisted form only: sha256 of `imageData`, naming the sidecar file that holds it. */
  imageRef?: string;
  /** Provider-specific opaque state that must survive history persistence. */
  providerMetadata?: Record<string, unknown>;
}

export interface Message {
  /** Copied into this conversation when it was branched. */
  inherited?: true;
  /** Durable identity of the request prefix that produced Claude thinking. */
  thinkingPrefix?: string;
  role: Role;
  content: ContentBlock[];
  /** Full reasoning/thinking trace captured for this assistant turn (for export/distillation; not replayed to providers). */
  reasoning?: string;
  displayText?: string;
  sourceText?: string;
  invocationReason?: InvocationReason;
  /**
   * A user turn the agent injected to steer itself rather than one the user
   * typed. The model has to see it as a user turn, so it cannot be told apart
   * by role alone — but the transcript must never attribute it to the user.
   */
  internal?: boolean;
  /**
   * An automatic plan continuation ("Do Step N only: …"). Unlike `internal`, it
   * stays visible in the transcript as its "▸ Plan step N" marker, but it is not
   * something the user typed, so `/copy prompt` skips it.
   */
  autoContinuation?: boolean;
}

/** Why a provider error is eligible for failover to the configured fallback model. */
export type FailoverReason = "rate_limit" | "overloaded" | "outage" | "network";

/** Concrete provider/model pair that handles requests. */
export interface ProviderRoute {
  provider: string;
  model: string;
}

export type StreamEvent =
  | { type: "thinking_block"; block: ContentBlock }
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call_start"; toolCallId: string; toolName: string }
  | { type: "tool_call_delta"; toolCallId: string; argsJson: string; providerMetadata?: Record<string, unknown> }
  | { type: "tool_call_end"; toolCallId: string }
  | { type: "message_start" }
  | { type: "message_end"; stopReason: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  | { type: "retry"; message: string; delayMs?: number; reason?: string; attempt?: number; maxRetries?: number }
  | { type: "failover"; message: string; reason: FailoverReason; from: ProviderRoute; to: ProviderRoute }
  | { type: "error"; error: Error };

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  destructive?: boolean; // true = always confirm; false = always safe; undefined = current SAFE_TOOLS logic
}

export interface StreamParams {
  /** Internal harness metadata, not part of the provider request body. */
  readonly optimizationPolicy?: import("../agent/optimization.js").OptimizationPolicy;
  model: string;
  messages: Message[];
  tools?: ToolSchema[];
  systemPrompt?: string;
  effort?: import("../config/config.js").EffortLevel;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LLMProvider {
  readonly name: string;
  stream(params: StreamParams): AsyncIterable<StreamEvent>;
  /**
   * The actual provider/model pair a request for `model` will dispatch to.
   * Optional: ordinary providers dispatch exactly the requested model.
   */
  projectRoute?(model: string): ProviderRoute;
  /** Adapter-specific effective system/tools/model identity for signed replay. */
  getThinkingPrefix?(params: StreamParams): string;
  /**
   * Real context window this provider will enforce for the model, when it can
   * be discovered at runtime. Optional: providers whose window is implied by
   * the model name leave it undefined and fall back to the name-based table.
   */
  getContextWindow?(model: string, signal?: AbortSignal): Promise<number | undefined>;
  /**
   * After `getContextWindow` resolves to `undefined`, distinguishes a model the
   * provider's catalog was successfully fetched and definitively does not list
   * (e.g. an OpenRouter stealth model, deliberately excluded from `/models`)
   * from a transient fetch failure. Only the former is worth asking the user
   * to fill in manually — prompting on every network blip would be noise.
   */
  isContextWindowConfirmedMissing?(model: string): boolean;
  /**
   * True when usage for `model` counts cached input apart from `inputTokens`
   * (Anthropic-style), so a request's input size is the sum of the three.
   */
  reportsCachedInputSeparately?(model: string): boolean;
}
