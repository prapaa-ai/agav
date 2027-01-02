import type { ConverseStreamOutput, TokenUsage } from "@aws-sdk/client-bedrock-runtime";
import type { AsyncValidateFunction, ValidateFunction } from "ajv";
import type { StreamEvent, StreamParams, ToolSchema } from "./types.js";

export class BedrockStreamError extends Error {}

type Block =
  | { type: "text" }
  | { type: "reasoning"; text: string; signature: string }
  | { type: "redacted"; chunks: Uint8Array[] };

type ToolBlock = { type: "tool"; id: string; tool: ToolSchema; input: string };

function check(condition: unknown, detail = "unexpected stream event"): asserts condition {
  if (!condition) throw new BedrockStreamError(`Bedrock returned an invalid response (${detail}).`);
}

// Nova Lite can put one or more leading thinking blocks in the text channel.
// Retain partial delimiters across chunks. Once the answer begins, markup is literal.
class NovaPrefix {
  private buffer = "";
  private stripped = false;
  private thinking = false;

  *read(chunk: string, finish = false): Generator<StreamEvent> {
    this.buffer += chunk;
    while (this.buffer) {
      if (this.thinking) {
        const end = this.buffer.indexOf("</thinking>");
        if (end < 0) break;
        yield { type: "thinking_delta", text: this.buffer.slice(0, end) };
        this.buffer = this.buffer.slice(end + "</thinking>".length);
        this.thinking = false;
        this.stripped = true;
        continue;
      }
      const prefix = this.buffer.trimStart();
      if (prefix.startsWith("<thinking>")) {
        this.thinking = true;
        this.buffer = prefix.slice("<thinking>".length);
        continue;
      }
      if (!finish && "<thinking>".startsWith(prefix)) break;
      const text = this.stripped ? prefix : this.buffer;
      this.buffer = "";
      if (text) yield { type: "text_delta", text };
    }
    if (finish && this.thinking) throw new BedrockStreamError("Bedrock truncated a Nova thinking block.");
  }
}

async function toolValidator(tool: ToolSchema): Promise<ValidateFunction | AsyncValidateFunction> {
  const { $schema, ...schema } = tool.inputSchema;
  const dialect = typeof $schema === "string" ? $schema.replace(/^https:/, "http:").replace(/#$/, "") : $schema;
  const options = { strict: false, logger: false } as const;
  let ajv;
  switch (dialect) {
    case undefined:
    case "http://json-schema.org/draft-07/schema":
      ajv = new (await import("ajv")).Ajv(options);
      break;
    case "http://json-schema.org/draft/2019-09/schema":
      ajv = new (await import("ajv/dist/2019.js")).Ajv2019(options);
      break;
    case "http://json-schema.org/draft/2020-12/schema":
      ajv = new (await import("ajv/dist/2020.js")).Ajv2020(options);
      break;
    default:
      throw new BedrockStreamError(`Unsupported JSON Schema dialect for ${tool.name}. Use Draft-07, 2019-09 or 2020-12.`);
  }
  try {
    return ajv.compile(schema);
  } catch {
    throw new BedrockStreamError(`Invalid Bedrock tool schema for ${tool.name}. Check the tool's input schema.`);
  }
}

async function toolEvents({ id, tool, input }: ToolBlock): Promise<StreamEvent[]> {
  // Claude sends an empty delta for a zero-argument call. Never turn a
  // truncated JSON fragment or a missing required field into an executable call.
  const argsJson = input || "{}";
  const validate = await toolValidator(tool);
  try {
    const args: unknown = JSON.parse(argsJson);
    check(args && typeof args === "object" && !Array.isArray(args) && await validate(args));
  } catch {
    throw new BedrockStreamError(`Bedrock returned invalid arguments for ${tool.name}.`);
  }
  return [
    { type: "tool_call_start", toolCallId: id, toolName: tool.name },
    { type: "tool_call_delta", toolCallId: id, argsJson },
    { type: "tool_call_end", toolCallId: id },
  ];
}

/** ConverseStream starts only tool blocks explicitly. Text and reasoning start
 * on the first delta. Hold calls and any subsequent blocks in order until the
 * entire response (including its terminal usage event) has been validated. */
export async function* readBedrockStream(
  stream: AsyncIterable<ConverseStreamOutput>, params: StreamParams,
): AsyncGenerator<StreamEvent> {
  let started = false;
  let nextIndex = 0;
  let block: Block | undefined;
  let stop: string | undefined;
  let usage: TokenUsage | undefined;
  let hasText = false;
  const nova = /(?:^|[/.])amazon\.nova-lite-v1:0$/.test(params.model) ? new NovaPrefix() : undefined;
  const ids = new Set<string>();
  const openTools = new Map<number, ToolBlock>();
  const pending: (StreamEvent | ToolBlock)[] = [];

  for await (const event of stream) {
    params.signal?.throwIfAborted();
    if (event.messageStart) {
      check(!started && event.messageStart.role === "assistant");
      started = true;
      yield { type: "message_start" };
      continue;
    }
    if (event.metadata) {
      check(stop && !usage && event.metadata.usage, "unexpected metadata");
      usage = event.metadata.usage;
      continue;
    }
    if (event.throttlingException || event.serviceUnavailableException || event.internalServerException) {
      throw Object.assign(new BedrockStreamError("Bedrock interrupted the response. Retry later."), {
        status: event.throttlingException ? 429 : 503,
      });
    }
    check(started && !stop);
    if (event.messageStop) {
      const reason = event.messageStop.stopReason;
      check(!block && !openTools.size && reason && ["end_turn", "stop_sequence", "max_tokens", "tool_use"].includes(reason),
        "blocked or incomplete turn");
      check((reason === "tool_use") === (ids.size > 0), "mismatched tool stop");
      stop = reason;
      if (nova && !hasText && !ids.size) {
        for (const event of nova.read("", true)) {
          if (event.type === "text_delta") hasText ||= Boolean(event.text.trim());
          yield event;
        }
      }
      continue;
    }

    const index = (event.contentBlockStart ?? event.contentBlockDelta ?? event.contentBlockStop)?.contentBlockIndex;
    check(index !== undefined, "missing content block index");
    const delta = event.contentBlockDelta?.delta;
    if (delta?.toolUse) {
      const call = openTools.get(index);
      check(call && typeof delta.toolUse.input === "string", "unexpected tool delta");
      call.input += delta.toolUse.input;
      continue;
    }
    if (event.contentBlockStop && openTools.delete(index)) continue;
    check(index === nextIndex, "missing or out-of-order content block");
    const thought = delta?.reasoningContent;
    let output: StreamEvent | undefined;
    if (event.contentBlockStart) {
      if (nova && !hasText && !ids.size) yield* nova.read("", true);
      const call = event.contentBlockStart.start?.toolUse;
      const tool = params.tools?.find(tool => tool.name === call?.name);
      const id = call?.toolUseId;
      check(!block && tool && id && /^[a-zA-Z0-9_-]{1,64}$/.test(id) && !ids.has(id), "unknown or duplicate tool call");
      ids.add(id);
      // Reserve the call's position now. Other tools may finish before it.
      const entry: ToolBlock = { type: "tool", id, tool, input: "" };
      openTools.set(index, entry);
      pending.push(entry);
      nextIndex++;
    } else if (delta?.text !== undefined) {
      check(!block || block.type === "text");
      block = { type: "text" };
      if (nova && !hasText && !ids.size) {
        for (const event of nova.read(delta.text)) {
          if (event.type === "text_delta") hasText ||= Boolean(event.text.trim());
          yield event;
        }
        continue;
      }
      hasText ||= Boolean(delta.text.trim());
      output = { type: "text_delta", text: delta.text };
    } else if (thought?.redactedContent) {
      block ??= { type: "redacted", chunks: [] };
      check(block.type === "redacted");
      block.chunks.push(thought.redactedContent);
    } else if (thought) {
      block ??= { type: "reasoning", text: "", signature: "" };
      check(block.type === "reasoning");
      if (thought.text !== undefined) {
        block.text += thought.text;
        output = { type: "thinking_delta", text: thought.text };
      } else {
        check(thought.signature);
        block.signature += thought.signature;
      }
    } else if (event.contentBlockStop) {
      check(block, "unexpected block stop");
      if (block.type === "reasoning") {
        check(block.signature, "missing thinking signature");
        output = { type: "thinking_block", block: { type: "thinking", thinking: block.text, signature: block.signature } };
      } else if (block.type === "redacted") {
        const data = Buffer.concat(block.chunks).toString("base64");
        check(data, "empty redacted thinking");
        output = { type: "thinking_block", block: { type: "redacted_thinking", data } };
      }
      block = undefined;
      nextIndex++;
    } else {
      throw new BedrockStreamError("Bedrock returned an unsupported content block.");
    }
    if (output) {
      if (ids.size) pending.push(output);
      else yield output;
    }
  }
  params.signal?.throwIfAborted();
  check(stop && usage && usage.inputTokens !== undefined && usage.outputTokens !== undefined, "stream ended early");
  check(hasText || ids.size, "no text or tool calls");
  const validated: StreamEvent[] = [];
  for (const item of pending) {
    if (item.type === "tool") validated.push(...await toolEvents(item));
    else validated.push(item);
  }
  params.signal?.throwIfAborted();
  yield* validated;
  yield {
    type: "usage", inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadInputTokens, cacheWriteTokens: usage.cacheWriteInputTokens,
  };
  yield { type: "message_end", stopReason: stop };
}
