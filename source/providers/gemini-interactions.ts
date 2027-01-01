import type { EffortLevel } from "../config/config.js";
import { mapGeminiThinkingLevel } from "./effort.js";
import type { ContentBlock, Message, StreamEvent, ToolSchema } from "./types.js";
import { providerStreamError } from "./failover.js";

/**
 * Shared request building and stream parsing for the Gemini Interactions API,
 * used by both the native Gemini provider and Vertex AI.
 *
 * Agav owns conversation history (compaction, branching, resume, model
 * switching), so every request is stateless: `store: false` with the full
 * history sent as `input` steps. Thought signatures live only in `thought`
 * steps there, and must be replayed exactly as received.
 */

/** All model steps of a turn, stored on its first tool call for verbatim replay. */
export const INTERACTION_STEPS_KEY = "geminiInteractionSteps";
/** Server-assigned function_call id, stored per tool call; Agav mints its own tool ids. */
export const INTERACTION_CALL_ID_KEY = "geminiInteractionCallId";
export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";
const LEGACY_RAW_PARTS_KEY = "geminiRawTurnParts";
const LEGACY_VERTEX_SIGNATURE_KEY = "vertexAIThoughtSignature";

export type InteractionStep = { type: string; [key: string]: unknown };

/** Escape hatch: AGAV_GEMINI_API=generate-content keeps both providers on their pre-Interactions paths. */
export function legacyGeminiApiForced(): boolean {
  return process.env["AGAV_GEMINI_API"]?.trim().toLowerCase() === "generate-content";
}

/** A 400 caused by an unsigned function call; retrying with sentinel thoughts can fix it. */
export function isMissingThoughtSignatureError(detail: string): boolean {
  return /thought[_ ]?signature/i.test(detail);
}

// Gemini rejects JSON Schema fields it doesn't support
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "additionalProperties", "$schema", "id", "$id", "$ref",
  "definitions", "$defs", "patternProperties", "if", "then", "else",
  "allOf", "anyOf", "oneOf", "not", "dependentSchemas",
]);

export function cleanGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    if (key === "properties" && value && typeof value === "object") {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(value as Record<string, unknown>)) {
        props[pk] = pv && typeof pv === "object" && !Array.isArray(pv)
          ? cleanGeminiSchema(pv as Record<string, unknown>)
          : pv;
      }
      clean[key] = props;
    } else if (key === "items" && value && typeof value === "object" && !Array.isArray(value)) {
      clean[key] = cleanGeminiSchema(value as Record<string, unknown>);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

export function toInteractionTools(tools: ToolSchema[] | undefined): Record<string, unknown>[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: cleanGeminiSchema(tool.inputSchema),
  }));
}

/** Only thinking_level models (Gemini 3+) use this path; thought summaries are always requested. */
export function interactionGenerationConfig(
  model: string,
  effort: EffortLevel | undefined,
  maxTokens: number | undefined,
): Record<string, unknown> {
  return {
    max_output_tokens: maxTokens ?? 16384,
    thinking_summaries: "auto",
    ...(effort ? { thinking_level: mapGeminiThinkingLevel(model, effort).toLowerCase() } : {}),
  };
}

function imageContent(block: ContentBlock): Record<string, unknown> | undefined {
  if (block.type !== "image" || !block.imageData) return undefined;
  return { type: "image", mime_type: block.imageMediaType ?? "image/png", data: block.imageData };
}

function userContent(blocks: ContentBlock[]): Record<string, unknown>[] {
  const content: Record<string, unknown>[] = [];
  for (const block of blocks) {
    if (block.type === "text" && block.text) content.push({ type: "text", text: block.text });
    else {
      const image = imageContent(block);
      if (image) content.push(image);
    }
  }
  return content;
}

function signatureOf(part: Record<string, unknown>): string | undefined {
  const signature = part["thoughtSignature"] ?? part["thought_signature"];
  return typeof signature === "string" && signature ? signature : undefined;
}

/** Append model text, merging into a directly preceding model_output step. */
function pushModelText(steps: InteractionStep[], text: string): void {
  const last = steps.at(-1);
  if (last?.type === "model_output" && Array.isArray(last["content"])) {
    (last["content"] as Record<string, unknown>[]).push({ type: "text", text });
  } else {
    steps.push({ type: "model_output", content: [{ type: "text", text }] });
  }
}

/**
 * Turns persisted before the Interactions migration: generateContent raw parts
 * (native) carry signatures on thought/functionCall parts; Vertex stored one
 * signature per call. Signatures move into dedicated thought steps.
 */
function legacyAssistantSteps(blocks: ContentBlock[], rawParts: Record<string, unknown>[] | undefined): InteractionStep[] {
  const steps: InteractionStep[] = [];
  const toolBlocks = blocks.filter((block) => block.type === "tool_use");
  if (rawParts) {
    let callIndex = 0;
    for (const part of rawParts) {
      const signature = signatureOf(part);
      const call = part["functionCall"] as { name?: string; args?: Record<string, unknown> } | undefined;
      if (call) {
        const block = toolBlocks[callIndex++];
        if (signature) steps.push({ type: "thought", signature });
        steps.push({
          type: "function_call",
          id: block?.toolCallId ?? `legacy_call_${callIndex}`,
          name: call.name ?? block?.toolName ?? "",
          arguments: call.args ?? block?.toolInput ?? {},
        });
      } else if (part["thought"] === true) {
        // An unsigned thought cannot be validated by the server; drop it.
        if (signature) {
          const summary = typeof part["text"] === "string" && part["text"]
            ? [{ type: "text", text: part["text"] }]
            : undefined;
          steps.push({ type: "thought", signature, ...(summary ? { summary } : {}) });
        }
      } else if (typeof part["text"] === "string" && part["text"]) {
        pushModelText(steps, part["text"]);
        if (signature) steps.push({ type: "thought", signature });
      } else if (signature) {
        steps.push({ type: "thought", signature });
      }
    }
    return steps;
  }

  for (const block of blocks) {
    if (block.type === "text" && block.text) {
      pushModelText(steps, block.text);
    } else if (block.type === "tool_use") {
      const signature = block.providerMetadata?.[LEGACY_VERTEX_SIGNATURE_KEY];
      if (typeof signature === "string" && signature) steps.push({ type: "thought", signature });
      steps.push({
        type: "function_call",
        id: block.toolCallId ?? "",
        name: block.toolName ?? "",
        arguments: block.toolInput ?? {},
      });
    }
  }
  return steps;
}

/** Convert Agav history to stateless Interactions input steps. */
export function toInteractionInput(messages: Message[]): InteractionStep[] {
  const steps: InteractionStep[] = [];
  // Agav tool id -> the call id and name the matching function_call step carries.
  const calls = new Map<string, { callId: string; name: string }>();

  for (const message of messages) {
    if (message.role === "user") {
      for (const block of message.content) {
        if (block.type !== "tool_result") continue;
        const call = block.toolCallId ? calls.get(block.toolCallId) : undefined;
        // A result without a replayed call would be rejected; history never pairs them otherwise.
        if (!call) continue;
        const images = (block.toolResultContent ?? []).map(imageContent).filter((item) => item !== undefined);
        steps.push({
          type: "function_result",
          call_id: call.callId,
          name: call.name,
          result: [{ type: "text", text: block.toolResult ?? "" }, ...images],
          ...(block.isError ? { is_error: true } : {}),
        });
      }
      const content = userContent(message.content.filter((block) => block.type !== "tool_result"));
      if (content.length > 0) steps.push({ type: "user_input", content });
      continue;
    }

    const toolBlocks = message.content.filter((block) => block.type === "tool_use");
    const stored = toolBlocks.find((block) => Array.isArray(block.providerMetadata?.[INTERACTION_STEPS_KEY]))
      ?.providerMetadata?.[INTERACTION_STEPS_KEY] as InteractionStep[] | undefined;
    for (const block of toolBlocks) {
      if (!block.toolCallId) continue;
      const serverId = block.providerMetadata?.[INTERACTION_CALL_ID_KEY];
      calls.set(block.toolCallId, {
        callId: stored && typeof serverId === "string" ? serverId : block.toolCallId,
        name: block.toolName ?? "",
      });
    }
    if (stored) {
      // Verbatim: thought steps hold the signatures the server validates.
      steps.push(...stored);
      continue;
    }
    const rawParts = toolBlocks.find((block) => Array.isArray(block.providerMetadata?.[LEGACY_RAW_PARTS_KEY]))
      ?.providerMetadata?.[LEGACY_RAW_PARTS_KEY] as Record<string, unknown>[] | undefined;
    steps.push(...legacyAssistantSteps(message.content, rawParts));
  }
  return steps;
}

/**
 * Synthetic calls (skill dispatch) and legacy turns may have no signature.
 * Insert the documented compatibility sentinel ahead of each unsigned group of
 * calls. Used only after the server rejects the request, without mutating it.
 */
export function addThoughtSignatureSentinels(input: InteractionStep[]): InteractionStep[] {
  const repaired: InteractionStep[] = [];
  let signed = false;
  for (const step of input) {
    if (step.type === "user_input" || step.type === "function_result") signed = false;
    else if (step.type === "thought" && typeof step["signature"] === "string" && step["signature"]) signed = true;
    else if (step.type === "function_call") {
      if (typeof step["signature"] === "string" && step["signature"]) signed = true;
      else if (!signed) {
        repaired.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE_VALIDATOR });
        signed = true;
      }
    }
    repaired.push(step);
  }
  return repaired;
}

interface StepState {
  step: InteractionStep;
  /** Agav tool id for function_call steps. */
  toolCallId?: string;
  argsJson: string;
  sawArgsDelta: boolean;
  stopped: boolean;
}

function appendText(list: unknown, text: string): Record<string, unknown>[] {
  const items = Array.isArray(list) ? list as Record<string, unknown>[] : [];
  const last = items.at(-1);
  if (last?.["type"] === "text" && typeof last["text"] === "string") last["text"] += text;
  else items.push({ type: "text", text });
  return items;
}

function textsOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && typeof item === "object"
      && (item.type === undefined || item.type === "text")
      && typeof item.text === "string" && item.text)
    .map((item) => item.text as string);
}

export interface InteractionStreamOptions {
  /** Mints the Agav tool call id for each server function_call. */
  mintCallId: () => string;
  /** Prefix for errors reported inside the stream, e.g. "Gemini API error". */
  errorPrefix: string;
  /** Receives each raw usage snapshot (diagnostics). */
  onRawUsage?: (usage: unknown) => void;
}

/**
 * Parse an Interactions SSE stream into Agav stream events. The caller emits
 * message_start once the HTTP response is accepted.
 */
export async function* parseInteractionStream(
  body: ReadableStream<Uint8Array>,
  options: InteractionStreamOptions,
): AsyncGenerator<StreamEvent> {
  const states = new Map<number, StepState>();
  let lastUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number } | null = null;
  let completed = false;
  let failed = false;

  const stateFor = (index: number, fallback: () => InteractionStep): StepState => {
    let state = states.get(index);
    if (!state) {
      state = { step: fallback(), argsJson: "", sawArgsDelta: false, stopped: false };
      states.set(index, state);
    }
    return state;
  };

  function* stopCall(state: StepState): Generator<StreamEvent> {
    if (state.stopped || !state.toolCallId) return;
    state.stopped = true;
    if (state.sawArgsDelta) {
      try {
        const parsed = JSON.parse(state.argsJson || "{}");
        state.step["arguments"] = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        state.step["arguments"] = {};
      }
    } else {
      yield { type: "tool_call_delta", toolCallId: state.toolCallId, argsJson: JSON.stringify(state.step["arguments"] ?? {}) };
    }
    yield { type: "tool_call_end", toolCallId: state.toolCallId };
  }

  function* handle(event: any): Generator<StreamEvent> {
    const index = typeof event.index === "number" ? event.index : -1;
    switch (event.event_type) {
      case "error": {
        failed = true;
        const message = event.error?.message ?? JSON.stringify(event.error ?? event);
        yield { type: "error", error: providerStreamError(options.errorPrefix, message, event.error) };
        return;
      }
      case "step.start": {
        const step = event.step ?? {};
        if (step.type === "thought") {
          const state = stateFor(index, () => ({
            type: "thought",
            ...(typeof step.signature === "string" && step.signature ? { signature: step.signature } : {}),
          }));
          for (const text of textsOf(step.summary)) {
            state.step["summary"] = appendText(state.step["summary"], text);
            yield { type: "thinking_delta", text };
          }
        } else if (step.type === "model_output") {
          const state = stateFor(index, () => ({ type: "model_output", content: [] }));
          for (const text of textsOf(step.content)) {
            state.step["content"] = appendText(state.step["content"], text);
            yield { type: "text_delta", text };
          }
        } else if (step.type === "function_call") {
          const toolCallId = options.mintCallId();
          const state = stateFor(index, () => ({
            type: "function_call",
            id: step.id,
            name: step.name,
            arguments: step.arguments && typeof step.arguments === "object" && !Array.isArray(step.arguments) ? step.arguments : {},
            ...(typeof step.signature === "string" && step.signature ? { signature: step.signature } : {}),
          }));
          state.toolCallId = toolCallId;
          yield { type: "tool_call_start", toolCallId, toolName: step.name };
        } else {
          // Server-side tool steps are not requested by Agav; keep them for replay anyway.
          stateFor(index, () => structuredClone(step));
        }
        return;
      }
      case "step.delta": {
        const delta = event.delta ?? {};
        if (delta.type === "text" && typeof delta.text === "string" && delta.text) {
          const state = stateFor(index, () => ({ type: "model_output", content: [] }));
          state.step["content"] = appendText(state.step["content"], delta.text);
          yield { type: "text_delta", text: delta.text };
        } else if (delta.type === "thought_summary") {
          const state = stateFor(index, () => ({ type: "thought" }));
          const content = delta.content;
          const text = content && typeof content === "object"
            && (content.type === undefined || content.type === "text")
            ? content.text
            : undefined;
          if (typeof text === "string" && text) {
            state.step["summary"] = appendText(state.step["summary"], text);
            yield { type: "thinking_delta", text };
          }
        } else if (delta.type === "thought_signature") {
          const state = stateFor(index, () => ({ type: "thought" }));
          if (typeof delta.signature === "string" && delta.signature) state.step["signature"] = delta.signature;
        } else if (delta.type === "arguments_delta") {
          const state = states.get(index);
          // AI Studio streams `arguments`; Vertex AI's schema documents `partial_arguments`.
          const chunk = typeof delta.arguments === "string"
            ? delta.arguments
            : typeof delta.partial_arguments === "string"
              ? delta.partial_arguments
              : undefined;
          if (state?.toolCallId && chunk) {
            state.argsJson += chunk;
            state.sawArgsDelta = true;
            yield { type: "tool_call_delta", toolCallId: state.toolCallId, argsJson: chunk };
          }
        }
        return;
      }
      case "step.stop": {
        const state = states.get(index);
        if (state) yield* stopCall(state);
        return;
      }
      case "interaction.completed": {
        completed = true;
        const interaction = event.interaction ?? {};
        const usage = interaction.usage;
        if (usage) {
          options.onRawUsage?.(usage);
          const next = {
            inputTokens: usage.total_input_tokens ?? 0,
            // Thinking is billed as output but reported separately.
            outputTokens: (usage.total_output_tokens ?? 0) + (usage.total_thought_tokens ?? 0),
            cacheReadTokens: usage.total_cached_tokens ?? 0,
          };
          const delta = {
            inputTokens: next.inputTokens - (lastUsage?.inputTokens ?? 0),
            outputTokens: next.outputTokens - (lastUsage?.outputTokens ?? 0),
            cacheReadTokens: next.cacheReadTokens - (lastUsage?.cacheReadTokens ?? 0),
          };
          const changed = !lastUsage || Object.values(delta).some((value) => value !== 0);
          lastUsage = next;
          if (changed) yield { type: "usage", ...delta };
        }
        for (const state of states.values()) yield* stopCall(state);
        const status = interaction.status;
        if (status === "failed" || status === "cancelled") {
          failed = true;
          const detail = Array.isArray(interaction.errors) && interaction.errors.length
            ? interaction.errors.map((error: any) => error?.message ?? error?.code).filter(Boolean).join("; ")
            : `interaction ${status}`;
          const upstream = Array.isArray(interaction.errors) ? interaction.errors.find((error: any) => error && typeof error === "object") : undefined;
          yield { type: "error", error: providerStreamError(options.errorPrefix, detail, upstream) };
          return;
        }
        yield {
          type: "message_end",
          stopReason: status === "incomplete" ? "max_tokens"
            : status === "completed" || status === "requires_action" || status === undefined ? "end_turn"
            : String(status),
        };
        return;
      }
      default:
        return;
    }
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parseLine = function* (line: string): Generator<StreamEvent> {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return;
    }
    yield* handle(event);
  };

  while (!failed) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      yield* parseLine(line);
      if (failed) break;
    }
    if (done) break;
  }
  if (!failed && buffer.trim()) yield* parseLine(buffer.trim());
  if (failed) {
    await reader.cancel().catch(() => {});
    return;
  }
  if (!completed) {
    yield { type: "error", error: new Error(`${options.errorPrefix}: stream ended before interaction completed`) };
    return;
  }

  // Publish replay state only after draining: the signature is the last delta
  // of a thought step and may arrive after the call has already started.
  const ordered = [...states.entries()].sort(([a], [b]) => a - b).map(([, state]) => state);
  const callStates = ordered.filter((state) => state.toolCallId);
  for (const [position, state] of callStates.entries()) {
    const serverId = state.step["id"];
    yield {
      type: "tool_call_delta",
      toolCallId: state.toolCallId!,
      argsJson: "",
      providerMetadata: {
        ...(position === 0 ? { [INTERACTION_STEPS_KEY]: ordered.map((item) => item.step) } : {}),
        ...(typeof serverId === "string" && serverId ? { [INTERACTION_CALL_ID_KEY]: serverId } : {}),
      },
    };
  }
}
