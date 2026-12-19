import { ClaudeThinkingBlocks, claudeThinkingConfig, claudeThinkingPrefix, toClaudeThinkingBlock } from "./claude-thinking.js";
import Anthropic from "@anthropic-ai/sdk";
import type {
  LLMProvider,
  StreamParams,
  StreamEvent,
  Message,
  ContentBlock,
  ToolSchema,
} from "./types.js";
import { applyEffortPrompt, mapAnthropicEffort, supportsNativeEffort } from "./effort.js";

const CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  private client: Anthropic;
  private readonly contextWindows = new Map<string, { value: number | undefined; expiresAt: number }>();

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 0 });
  }

  /** Anthropic's Models API reports the real window as `max_input_tokens`. */
  async getContextWindow(model: string, signal?: AbortSignal): Promise<number | undefined> {
    const cached = this.contextWindows.get(model);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    try {
      const info = await this.client.models.retrieve(model, undefined, {
        timeout: 5000,
        maxRetries: 0,
        signal,
      });
      const value = info.max_input_tokens ?? undefined;
      this.contextWindows.set(model, { value, expiresAt: Date.now() + CONTEXT_CACHE_TTL_MS });
      return value;
    } catch {
      this.contextWindows.delete(model);
      return undefined;
    }
  }

  getThinkingPrefix(params: StreamParams): string {
    return claudeThinkingPrefix(this.name, params.model, params);
  }

  reportsCachedInputSeparately(): boolean {
    return true;
  }

  // Translate Anthropic's streaming event model into the provider-agnostic event stream used by the app.
  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    const nativeEffort = params.effort && supportsNativeEffort(this.name, params.model)
      ? mapAnthropicEffort(params.effort)
      : undefined;
    const systemPrompt = nativeEffort
      ? params.systemPrompt
      : applyEffortPrompt(params.systemPrompt, params.effort ?? "medium");
    const systemBlocks = systemPrompt
      ? [{ type: "text" as const, text: systemPrompt, cache_control: { type: "ephemeral" as const } }]
      : undefined;

    const tools = params.tools?.map((t, i, arr) => {
      const tool = this.toTool(t);
      // Cache the last tool definition — covers the whole tool list
      if (i === arr.length - 1) {
        return { ...tool, cache_control: { type: "ephemeral" as const } };
      }
      return tool;
    });

    const stream = this.client.messages.stream({
      model: params.model,
      max_tokens: params.maxTokens ?? 16384,
      system: systemBlocks as any,
      messages: this.toMessages(params.messages),
      tools: tools as any,
      output_config: nativeEffort ? { effort: nativeEffort } : undefined,
      thinking: claudeThinkingConfig(params.model),
    }, { signal: params.signal });

    // Track which content block index maps to which tool call ID
    const blockToolIds = new Map<number, string>();
    const thinkingBlocks = new ClaudeThinkingBlocks();
    let lastUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

    yield { type: "message_start" };

    for await (const event of stream) {
      const thinkingBlock = thinkingBlocks.accept(event);
      if (thinkingBlock) yield thinkingBlock;
      // Both message_start and message_delta carry cumulative, possibly partial usage.
      const usage = event.type === "message_start" ? event.message.usage
        : event.type === "message_delta" ? event.usage : undefined;
      if (usage) {
        const next = {
          inputTokens: usage.input_tokens ?? lastUsage.inputTokens,
          outputTokens: usage.output_tokens ?? lastUsage.outputTokens,
          cacheReadTokens: usage.cache_read_input_tokens ?? lastUsage.cacheReadTokens,
          cacheWriteTokens: usage.cache_creation_input_tokens ?? lastUsage.cacheWriteTokens,
        };
        const delta = {
          inputTokens: next.inputTokens - lastUsage.inputTokens,
          outputTokens: next.outputTokens - lastUsage.outputTokens,
          cacheReadTokens: next.cacheReadTokens - lastUsage.cacheReadTokens,
          cacheWriteTokens: next.cacheWriteTokens - lastUsage.cacheWriteTokens,
        };
        lastUsage = next;
        if (Object.values(delta).some(value => value !== 0)) yield { type: "usage", ...delta };
      }
      if (event.type === "content_block_start") {
        if (event.content_block.type === "tool_use") {
          blockToolIds.set(event.index, event.content_block.id);
          yield {
            type: "tool_call_start",
            toolCallId: event.content_block.id,
            toolName: event.content_block.name,
          };
        }
      } else if (event.type === "content_block_delta") {
        if ((event.delta as any).type === "thinking_delta") {
          yield { type: "thinking_delta", text: (event.delta as any).thinking };
        } else if (event.delta.type === "text_delta") {
          yield { type: "text_delta", text: event.delta.text };
        } else if (event.delta.type === "input_json_delta") {
          const toolId = blockToolIds.get(event.index);
          if (toolId) {
            yield {
              type: "tool_call_delta",
              toolCallId: toolId,
              argsJson: event.delta.partial_json,
            };
          }
        }
      } else if (event.type === "content_block_stop") {
        const toolId = blockToolIds.get(event.index);
        if (toolId) {
          yield { type: "tool_call_end", toolCallId: toolId };
        }
      } else if (event.type === "message_delta" && event.delta.stop_reason) {
        yield { type: "message_end", stopReason: event.delta.stop_reason };
      }
    }
  }

  // Anthropic accepts structured content blocks directly, so this is mostly a shape conversion.
  private toMessages(
    messages: Message[],
  ): Anthropic.Messages.MessageParam[] {
    // Cache the conversation prefix. The system prompt and tool list already
    // carry breakpoints; this adds one on the last block of the second-to-last
    // message so history reads from cache (~0.1x input price) instead of being
    // billed at full price on every iteration. Cached tokens are still billed
    // on each read — this discounts the re-sent history, it does not make it
    // free.
    //
    // The breakpoint is placed on the second-to-last (not the last) message to
    // maximize how much of the prefix stays byte-identical from one request to
    // the next. The last message is the freshest content, so anchoring on the
    // message before it keeps the marked prefix as close as possible to a stable
    // historical boundary. It is not always previously-sent content: the agent
    // loop appends a newly generated assistant message and its tool results, so
    // a just-created assistant turn can become second-to-last without having
    // appeared in any earlier request's input. In that case the breakpoint acts
    // as a cache *write* on this turn and only becomes a *hit* on the following
    // one — a one-turn lag, not a guaranteed same-turn hit. A single-message
    // request gets no conversation breakpoint (cacheIndex = -1); the
    // system+tools breakpoints still cache in that case.
    //
    // Anthropic allows up to 4 breakpoints; system + tools + this = 3.
    const cacheIndex = messages.length - 2;
    return messages.map((msg, msgIndex) => {
      const content = msg.content.map((block) => this.toContentBlock(block));
      if (msgIndex === cacheIndex && content.length > 0
        && !["thinking", "redacted_thinking"].includes(content[content.length - 1]!.type)) {
        const last = content[content.length - 1]!;
        content[content.length - 1] = {
          ...last,
          cache_control: { type: "ephemeral" as const },
        } as Anthropic.Messages.ContentBlockParam;
      }
      return { role: msg.role, content };
    });
  }

  private toContentBlock(
    block: ContentBlock,
  ): Anthropic.Messages.ContentBlockParam {
    const thinking = toClaudeThinkingBlock(block);
    if (thinking) return thinking;
    if (block.type === "text") {
      return { type: "text", text: block.text! };
    }
    if (block.type === "tool_use") {
      return {
        type: "tool_use",
        id: block.toolCallId!,
        name: block.toolName!,
        input: block.toolInput!,
      };
    }
    if (block.type === "tool_result") {
      const nested = block.toolResultContent
        ?.filter((item) => item.type === "text" || item.type === "image")
        .map((item) => {
          if (item.type === "image" && item.imageData) {
            return {
              type: "image" as const,
              source: {
                type: "base64" as const,
                media_type: item.imageMediaType ?? "image/jpeg",
                data: item.imageData,
              },
            };
          }
          return { type: "text" as const, text: item.text ?? "" };
        });
      return {
        type: "tool_result",
        tool_use_id: block.toolCallId!,
        content: (nested && nested.length > 0 ? nested : block.toolResult!) as Anthropic.Messages.ToolResultBlockParam["content"],
        is_error: block.isError,
      };
    }
    if (block.type === "image" && block.imageData) {
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: block.imageMediaType ?? "image/png",
          data: block.imageData,
        },
      } as any;
    }
    return { type: "text", text: block.text ?? "" };
  }

  private toTool(schema: ToolSchema): Anthropic.Messages.Tool {
    return {
      name: schema.name,
      description: schema.description,
      input_schema: schema.inputSchema as Anthropic.Messages.Tool.InputSchema,
    };
  }
}
