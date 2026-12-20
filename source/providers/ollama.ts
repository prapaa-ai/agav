import { Ollama } from "ollama";
import type { Message as OllamaMessage, Tool as OllamaTool } from "ollama";
import type {
  LLMProvider,
  StreamParams,
  StreamEvent,
  Message,
  ToolSchema,
} from "./types.js";
import { applyOllamaEffortPrompt } from "./effort.js";

// Ollama defaults to a 4096-token context and silently truncates anything longer.
// Agav's system prompt plus tool schemas already exceeds that, so the model would
// lose its instructions — and often the user's own message — without any error.
const CONTEXT_CAP = 32768;

/** AGAV_OLLAMA_NUM_CTX when it is a positive safe integer, otherwise the default cap. */
function contextCap(): number {
  const override = Number(process.env["AGAV_OLLAMA_NUM_CTX"]);
  return Number.isSafeInteger(override) && override > 0 ? override : CONTEXT_CAP;
}

/** Permanent 4xx responses (e.g. 401/403/404/405) will not change on retry. */
function isPermanentShowFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const status = (error as { status_code?: unknown }).status_code;
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

interface ModelInfo {
  contextSize: number;
  supportsThinking: boolean;
}

export class OllamaProvider implements LLMProvider {
  readonly name = "ollama";
  private client: Ollama;
  private host: string;
  private apiKey?: string;
  /** Resolved model info per model, so /api/show is only hit once each. */
  private modelInfos = new Map<string, ModelInfo>();

  constructor(host: string, apiKey?: string) {
    this.host = host;
    this.apiKey = apiKey;
    this.client = new Ollama({
      host,
      ...(apiKey
        ? { headers: { Authorization: `Bearer ${apiKey}` } }
        : {}),
    });
  }

  private getClient(signal?: AbortSignal): Ollama {
    if (!signal) return this.client;
    try {
      return new Ollama({
        host: this.host,
        ...(this.apiKey ? { headers: { Authorization: `Bearer ${this.apiKey}` } } : {}),
        fetch: (url, init) => {
          const combined = init?.signal
            ? (typeof AbortSignal.any === "function"
                ? AbortSignal.any([signal, init.signal])
                : init.signal)
            : signal;
          return fetch(url, { ...init, signal: combined });
        },
      });
    } catch {
      return this.client;
    }
  }

  /**
   * Report the window actually sent as num_ctx, so conversation compaction
   * targets the real limit instead of the generic name-based fallback.
   */
  async getContextWindow(model: string): Promise<number | undefined> {
    return (await this.resolveModelInfo(model)).contextSize;
  }

  // Use as much context as the model was trained for, bounded so a large model
  // does not allocate a KV cache the machine cannot hold.
  private async resolveModelInfo(model: string): Promise<ModelInfo> {
    const cached = this.modelInfos.get(model);
    if (cached) return cached;

    const cap = contextCap();
    let trained = cap;
    let supportsThinking = false;

    try {
      const info = await this.client.show({ model });
      // model_info is a plain object at runtime and keys are arch-prefixed,
      // e.g. "gemma3.context_length" / "llama.context_length".
      const entries = Object.entries(
        (info.model_info ?? {}) as unknown as Record<string, unknown>,
      );
      const match = entries.find(([key]) => key.endsWith(".context_length"));
      if (typeof match?.[1] === "number" && match[1] > 0) {
        trained = match[1];
      }
      const capabilities = info.capabilities;
      // Older/Ollama-compatible servers may omit capabilities or send another shape.
      supportsThinking =
        Array.isArray(capabilities) && capabilities.includes("thinking");
    } catch (error) {
      // Older servers or restricted endpoints — fall back to the cap and omit think.
      const fallback: ModelInfo = { contextSize: cap, supportsThinking: false };
      // Cache permanent 4xx responses, but retry transient network/5xx failures.
      if (isPermanentShowFailure(error)) {
        this.modelInfos.set(model, fallback);
      }
      return fallback;
    }

    const resolved: ModelInfo = {
      contextSize: Math.min(trained, cap),
      supportsThinking,
    };
    this.modelInfos.set(model, resolved);
    return resolved;
  }

  // Adapt Ollama's chat stream to the shared event format while smoothing over model-specific tool-call quirks.
  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    if (params.signal?.aborted) {
      throw params.signal.reason ?? new Error("Aborted");
    }

    const messages = this.toMessages(
      params.messages,
      applyOllamaEffortPrompt(params.systemPrompt, params.effort ?? "medium"),
    );
    const tools = params.tools?.length ? params.tools.map(this.toTool) : undefined;

    let onStreamAbort: (() => void) | undefined;
    try {
      const client = this.getClient(params.signal);
      const modelInfo = await this.resolveModelInfo(params.model);
      if (params.signal?.aborted) {
        throw params.signal.reason ?? new Error("Aborted");
      }
      const chatPromise = client.chat({
        model: params.model,
        messages,
        tools,
        stream: true,
        ...(modelInfo.supportsThinking ? { think: true } : {}),
        options: {
          num_predict: params.maxTokens ?? 16384,
          num_ctx: modelInfo.contextSize,
        },
      });

      let response: any;
      if (params.signal) {
        response = await new Promise<any>((resolve, reject) => {
          let settled = false;
          const onEstablishmentAbort = () => {
            if (!settled) {
              settled = true;
              reject(params.signal?.reason ?? new Error("Aborted"));
            }
          };
          if (params.signal!.aborted) {
            return reject(params.signal!.reason ?? new Error("Aborted"));
          }
          params.signal!.addEventListener("abort", onEstablishmentAbort, { once: true });
          chatPromise
            .then((res) => {
              if (settled) {
                (res as any)?.abort?.();
              } else {
                settled = true;
                params.signal?.removeEventListener("abort", onEstablishmentAbort);
                resolve(res);
              }
            })
            .catch((err) => {
              if (!settled) {
                settled = true;
                params.signal?.removeEventListener("abort", onEstablishmentAbort);
                reject(err);
              }
            });
        });
      } else {
        response = await chatPromise;
      }

      onStreamAbort = () => (response as any).abort?.();
      if (params.signal) {
        if (params.signal.aborted) {
          (response as any).abort?.();
          throw params.signal.reason ?? new Error("Aborted");
        }
        params.signal.addEventListener("abort", onStreamAbort, { once: true });
      }

      try {
        yield { type: "message_start" };

        const emittedToolCalls = new Map<string, string>();
        let toolCallSeq = 0;

        for await (const part of response) {
          const msg = part.message;

          if (msg?.thinking) {
            yield { type: "thinking_delta", text: msg.thinking };
          }

          if (msg?.content) {
            yield { type: "text_delta", text: msg.content };
          }

          if (msg?.tool_calls?.length) {
            for (const tc of msg.tool_calls) {
              const argsJson =
                typeof tc.function.arguments === "string"
                  ? tc.function.arguments
                  : JSON.stringify(tc.function.arguments);

              const rawId = (tc as { id?: string }).id;
              const rawIndex = (tc.function as { index?: number }).index;
              const key = rawId
                ?? (typeof rawIndex === "number"
                  ? `${tc.function.name}#${rawIndex}`
                  : `${tc.function.name}:${argsJson}`);
              if (emittedToolCalls.has(key)) continue;

              const id = rawId ?? `call_${tc.function.name}_${toolCallSeq++}`;
              emittedToolCalls.set(key, id);

              yield { type: "tool_call_start", toolCallId: id, toolName: tc.function.name };
              yield { type: "tool_call_delta", toolCallId: id, argsJson };
              yield { type: "tool_call_end", toolCallId: id };
            }
          }

          if (part.done) {
            yield {
              type: "usage",
              inputTokens: part.prompt_eval_count ?? 0,
              outputTokens: part.eval_count ?? 0,
            };

            yield {
              type: "message_end",
              stopReason: part.done_reason ?? "stop",
            };
          }
        }
      } finally {
        if (params.signal && onStreamAbort) {
          params.signal.removeEventListener("abort", onStreamAbort);
        }
      }
    } catch (e: unknown) {
      if (params.signal?.aborted || (e instanceof Error && (e.name === "AbortError" || e.name === "ProviderIdleTimeoutError"))) {
        throw e;
      }
      const detail = e instanceof Error ? e.message : String(e);
      const error = new Error(`Ollama request failed (${params.model}): ${detail}`, { cause: e });
      if (e instanceof Error && "status_code" in e && typeof e.status_code === "number") {
        throw Object.assign(error, { status: e.status_code });
      }
      throw error;
    }
  }

  // Rebuild tool-result messages with tool_name metadata because Ollama links results by name, not call ID.
  private toMessages(messages: Message[], systemPrompt?: string): OllamaMessage[] {
    const result: OllamaMessage[] = [];
    // Built incrementally as we encounter assistant tool_use blocks so that
    // subsequent tool-result messages can resolve their tool_name.
    const idToName = new Map<string, string>();

    if (systemPrompt) {
      result.push({ role: "system", content: systemPrompt });
    }

    for (const msg of messages) {
      if (msg.role === "user") {
        const toolResults = msg.content.filter((b) => b.type === "tool_result");
        if (toolResults.length > 0) {
          const previewImages: string[] = [];
          for (const block of toolResults) {
            const toolName = block.toolCallId ? idToName.get(block.toolCallId) : undefined;
            result.push({
              role: "tool",
              content: block.toolResult ?? "",
              ...(toolName ? { tool_name: toolName } : {}),
            });
            previewImages.push(...(block.toolResultContent ?? [])
              .filter((item) => item.type === "image" && item.imageData)
              .map((item) => item.imageData!));
          }
          if (previewImages.length > 0) {
            result.push({ role: "user", content: "Visual previews returned by the preceding tool results.", images: previewImages });
          }
        } else {
          const text = msg.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n");
          const images = msg.content.filter((b) => b.type === "image" && b.imageData).map((b) => b.imageData!);
          result.push({ role: "user", content: text, ...(images.length > 0 ? { images } : {}) });
        }
      } else if (msg.role === "assistant") {
        const text = msg.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");

        const toolCalls = msg.content
          .filter((b) => b.type === "tool_use")
          .map((b) => {
            if (b.toolCallId && b.toolName) {
              idToName.set(b.toolCallId, b.toolName);
            }
            return {
              function: {
                name: b.toolName!,
                // Ollama expects arguments as an object, not a JSON string
                arguments: b.toolInput ?? {},
              },
            };
          });

        result.push({
          role: "assistant",
          content: text,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
      }
    }

    return result;
  }

  private toTool(schema: ToolSchema): OllamaTool {
    return {
      type: "function",
      function: {
        name: schema.name,
        description: schema.description,
        parameters: schema.inputSchema as OllamaTool["function"]["parameters"],
      },
    };
  }
}
