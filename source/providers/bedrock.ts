import { createHash } from "node:crypto";
import type {
  ContentBlock as BedrockBlock, ConverseStreamCommandInput, ImageBlock, ToolUseBlock,
} from "@aws-sdk/client-bedrock-runtime";
import {
  BEDROCK_HAIKU, BEDROCK_OPUS, BEDROCK_SONNET, bedrockConfigurationError, bedrockRoute,
} from "../config/bedrock.js";
import { applyEffortPrompt, mapAnthropicEffort } from "./effort.js";
import { BedrockStreamError, readBedrockStream } from "./bedrock-stream.js";
import type { ContentBlock, LLMProvider, Message, StreamEvent, StreamParams } from "./types.js";

const MODELS = new Map([
  [BEDROCK_SONNET, { context: 1_000_000, output: 64_000, adaptive: true }],
  [BEDROCK_OPUS, { context: 1_000_000, output: 128_000, adaptive: true }],
  [BEDROCK_HAIKU, { context: 200_000, output: 64_000, adaptive: false }],
  ["amazon.nova-lite-v1:0", { context: 300_000, output: 10_000, adaptive: false }],
]);

function capabilities(model: string) {
  // Look through a foundation-model or system profile ARN only for capability
  // lookup. The exact ID (including its routing scope) goes to ConverseStream.
  const id = model.split("/").at(-1)!;
  return MODELS.get(id.replace(/^(?:us|eu|apac|jp|au|global)\./, ""));
}

async function clientConfig(selectedProfile?: string) {
  const { region, profile } = bedrockRoute(selectedProfile);
  // A named profile must fail closed, even if unrelated environment keys or
  // an instance role would work. SSO sign-in stays with the AWS CLI.
  const credentials = profile
    ? (await import("@aws-sdk/credential-provider-ini")).fromIni({ profile })
    : undefined;
  return {
    region, credentials, authSchemePreference: ["sigv4"], ignoreConfiguredEndpointUrls: true,
    maxAttempts: 1, // Agav's RetryProvider owns retries before any visible output.
  };
}

/** Advertise only known agent-capable models, with the IDs the region actually lists. */
export async function fetchBedrockModels(profile?: string): Promise<{ id: string; contextWindow: number }[]> {
  const { BedrockClient, ListFoundationModelsCommand, ListInferenceProfilesCommand } =
    await import("@aws-sdk/client-bedrock");
  const client = new BedrockClient(await clientConfig(profile));
  const options = { abortSignal: AbortSignal.timeout(5000) };
  const ids = new Set<string>();
  try {
    const direct = await client.send(new ListFoundationModelsCommand({
      byOutputModality: "TEXT", byInferenceType: "ON_DEMAND",
    }), options);
    for (const model of direct.modelSummaries ?? []) {
      if (model.modelId && model.modelLifecycle?.status === "ACTIVE" && model.responseStreamingSupported
          && capabilities(model.modelId)) ids.add(model.modelId);
    }
    let nextToken: string | undefined;
    do {
      const page = await client.send(new ListInferenceProfilesCommand({ typeEquals: "SYSTEM_DEFINED", nextToken }), options);
      for (const profile of page.inferenceProfileSummaries ?? []) {
        const id = profile.inferenceProfileId;
        if (id && profile.status === "ACTIVE" && capabilities(id)) ids.add(id);
      }
      nextToken = page.nextToken;
    } while (nextToken);
    return [...ids].sort().map(id => ({ id, contextWindow: capabilities(id)!.context }));
  } finally {
    client.destroy();
  }
}

function decodeBase64(value?: string): Buffer {
  const bytes = Buffer.from(value ?? "", "base64");
  if (!bytes.length || bytes.toString("base64") !== value) {
    throw new Error("Bedrock requires complete base64 image or redacted thinking data.");
  }
  return bytes;
}

function hasContent(block: ContentBlock) {
  return block.type !== "text" || Boolean(block.text?.trim());
}

function media(block: ContentBlock): { text: string } | { image: ImageBlock } {
  if (block.type === "text" && block.text?.trim()) return { text: block.text };
  const format = block.imageMediaType?.split("/")[1];
  if (block.type !== "image" || !block.imageMediaType?.startsWith("image/")
      || !(format === "png" || format === "jpeg" || format === "gif" || format === "webp")) {
    throw new Error("Bedrock requires non-empty text or a PNG, JPEG, GIF or WebP image.");
  }
  return { image: { format, source: { bytes: decodeBase64(block.imageData) } } };
}

function toBlock(block: ContentBlock, role: Message["role"]): BedrockBlock {
  if (block.type === "text" || (role === "user" && block.type === "image")) return media(block);
  if (role === "user" && block.type === "tool_result" && block.toolCallId) {
    const content = block.toolResultContent?.filter(hasContent).map(media) ?? [];
    // An empty tool output still needs a nonblank result with the original ID.
    if (!content.length) content.push({ text: block.toolResult?.trim() ? block.toolResult : "(empty result)" });
    return { toolResult: { toolUseId: block.toolCallId, content, status: block.isError ? "error" : "success" } };
  }
  if (role === "assistant") {
    if (block.type === "tool_use" && block.toolCallId && block.toolName && block.toolInput) {
      return { toolUse: { toolUseId: block.toolCallId, name: block.toolName, input: block.toolInput as ToolUseBlock["input"] } };
    }
    if (block.type === "thinking" && block.signature) {
      return { reasoningContent: { reasoningText: { text: block.thinking ?? "", signature: block.signature } } };
    }
    if (block.type === "redacted_thinking") {
      return { reasoningContent: { redactedContent: decodeBase64(block.data) } };
    }
  }
  throw new Error(`Bedrock cannot send this ${role} ${block.type} block. Check the session history.`);
}

function request(params: StreamParams): ConverseStreamCommandInput {
  const { model, messages, effort, tools, maxTokens } = params;
  const info = capabilities(model);
  if (effort === "max" && !info?.adaptive) {
    throw new Error("Bedrock max effort requires Claude Sonnet or Opus 4.6. Select a lower effort for this model.");
  }
  const native = info?.adaptive && effort;
  const system = native ? params.systemPrompt : applyEffortPrompt(params.systemPrompt, effort ?? "medium");
  if (!messages.length || messages.some(message => !message.content.some(hasContent))) {
    throw new Error("Bedrock requires non-empty messages.");
  }
  return {
    modelId: model,
    system: system ? [{ text: system }] : undefined,
    messages: messages.map(({ role, content }) => ({
      role, content: content.filter(hasContent).map(block => toBlock(block, role)),
    })),
    inferenceConfig: { maxTokens: Math.min(maxTokens ?? 16384, info?.output ?? Infinity) },
    additionalModelRequestFields: native
      ? { thinking: { type: "adaptive" }, output_config: { effort: mapAnthropicEffort(native) } }
      : undefined,
    toolConfig: tools?.length ? { tools: tools.map(({ name, description, inputSchema }) => ({
      toolSpec: { name, description, inputSchema: { json: inputSchema as NonNullable<ToolUseBlock["input"]> } },
    })) } : undefined,
  };
}

export class BedrockProvider implements LLMProvider {
  readonly name = "bedrock";

  constructor(private readonly profile?: string) {}

  async getContextWindow(model: string) {
    return capabilities(model)?.context;
  }

  getThinkingPrefix({ model, systemPrompt, tools, effort }: StreamParams): string {
    return createHash("sha256").update(JSON.stringify([
      this.name, bedrockRoute(this.profile), model, systemPrompt, tools, effort,
    ])).digest("hex");
  }

  reportsCachedInputSeparately() { return true; }

  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    params.signal?.throwIfAborted();
    const error = bedrockConfigurationError(params.model, this.profile);
    if (error) throw new Error(error);
    const input = request(params);
    const { BedrockRuntimeClient, ConverseStreamCommand } = await import("@aws-sdk/client-bedrock-runtime");
    const client = new BedrockRuntimeClient(await clientConfig(this.profile));
    try {
      const { stream } = await client.send(new ConverseStreamCommand(input), { abortSignal: params.signal });
      if (!stream) throw new BedrockStreamError("Bedrock returned no response stream.");
      yield* readBedrockStream(stream, params);
    } catch (cause) {
      params.signal?.throwIfAborted();
      if (cause instanceof BedrockStreamError) throw cause;
      // SDK errors may include principals, credential-process output or prompt data.
      const status = (cause as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      const message = status === 400 || status === 404
        ? "Check the model ID, region, input size and streaming tool support."
        : status === 429 || (status && status >= 500)
          ? "Service busy. Retry later."
          : "Check your AWS credentials, SSO session and bedrock:InvokeModelWithResponseStream permission.";
      throw Object.assign(new Error(`Bedrock request failed${status ? " (" + status + ")" : ""}. ${message}`), { status });
    } finally {
      client.destroy();
    }
  }
}
