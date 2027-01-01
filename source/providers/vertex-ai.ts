import { ClaudeThinkingBlocks, claudeThinkingConfig, claudeThinkingPrefix, toClaudeThinkingBlock } from "./claude-thinking.js";
import { createSign, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  applyEffortPrompt,
  mapAnthropicEffort,
  mapGeminiThinkingLevel,
  mapOpenAIEffort,
  supportsNativeEffort,
  usesGeminiThinkingLevel,
} from "./effort.js";
import {
  addThoughtSignatureSentinels,
  interactionGenerationConfig,
  isMissingThoughtSignatureError,
  legacyGeminiApiForced,
  parseInteractionStream,
  toInteractionInput,
  toInteractionTools,
  type InteractionStep,
} from "./gemini-interactions.js";
import { providerHttpError } from "./retry.js";
import { providerStreamError } from "./failover.js";
import type { ContentBlock, LLMProvider, Message, StreamEvent, StreamParams, ToolSchema } from "./types.js";

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
// Backdate the JWT's `iat` so a local clock that is a little ahead of Google's
// servers never mints a future-dated assertion. Google rejects those with a
// 400 `invalid_grant` ("Invalid JWT: Token ... check your iat and exp values
// and use a clock with skew"), which shows up as a transient auth failure right
// after boot/wake — before NTP resettles the clock — and clears on retry.
const JWT_CLOCK_SKEW_SECONDS = 10;
const DEFAULT_VERTEX_LOCATION = "global";
const THOUGHT_SIGNATURE_KEY = "vertexAIThoughtSignature";
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";

interface ServiceAccountCredentials {
  type: "service_account";
  project_id: string;
  private_key: string;
  client_email: string;
  token_uri?: string;
}

interface AccessToken {
  value: string;
  expiresAt: number;
}

function base64Url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

/** Load a service-account file and mint short-lived OAuth access tokens. */
export class VertexAIAuth {
  private credentials?: ServiceAccountCredentials;
  private token?: AccessToken;
  private pendingToken?: Promise<string>;

  constructor(private readonly credentialsPath: string) {}

  async getProjectId(): Promise<string> {
    return (await this.loadCredentials()).project_id;
  }

  async getAccessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;

    // Parallel callers (subagents, concurrent tool turns) share one in-flight
    // mint instead of each signing a JWT and racing to overwrite this.token.
    this.pendingToken ??= this.mintAccessToken().finally(() => {
      this.pendingToken = undefined;
    });
    return this.pendingToken;
  }

  private async mintAccessToken(): Promise<string> {
    const credentials = await this.loadCredentials();
    const tokenUri = credentials.token_uri ?? "https://oauth2.googleapis.com/token";

    // A cold start (right after boot or wake from sleep) can hit the token
    // endpoint before NTP has resettled the clock, or catch a transient 5xx.
    // Both clear within a second, so retry once with a fresh assertion — the
    // JWT is re-signed each attempt so its `iat`/`exp` track the current clock —
    // rather than poisoning the whole session's first turn with a hard failure.
    let lastDetail = "";
    let lastStatus = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(tokenUri, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: this.signAssertion(credentials, tokenUri),
        }),
      });
      if (response.ok) {
        const result = await response.json() as { access_token?: string; expires_in?: number };
        if (!result.access_token) throw new Error("Vertex AI authentication response did not include an access token");
        this.token = {
          value: result.access_token,
          expiresAt: Date.now() + (result.expires_in ?? 3600) * 1000,
        };
        return this.token.value;
      }
      lastStatus = response.status;
      lastDetail = await response.text().catch(() => "");
      // `invalid_grant` from a skewed clock and 5xx/429 blips are the only
      // things a retry can fix; a genuine bad key (400 without invalid_grant,
      // 401, 403) will not improve, so fail fast on those.
      const retryable = response.status >= 500
        || response.status === 429
        || (response.status === 400 && /invalid_grant/i.test(lastDetail));
      if (attempt === 0 && retryable) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      break;
    }
    throw new Error(`Vertex AI authentication failed (${lastStatus}): ${lastDetail}`);
  }

  private signAssertion(credentials: ServiceAccountCredentials, tokenUri: string): string {
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64Url(JSON.stringify({
      iss: credentials.client_email,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: tokenUri,
      iat: now - JWT_CLOCK_SKEW_SECONDS,
      exp: now + 3600,
    }));
    const unsigned = `${header}.${claims}`;
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    signer.end();
    return `${unsigned}.${signer.sign(credentials.private_key, "base64url")}`;
  }

  private async loadCredentials(): Promise<ServiceAccountCredentials> {
    if (this.credentials) return this.credentials;
    let parsed: Partial<ServiceAccountCredentials>;
    try {
      parsed = JSON.parse(await readFile(this.credentialsPath, "utf8")) as Partial<ServiceAccountCredentials>;
    } catch (error) {
      throw new Error(`Unable to read Vertex AI credentials from ${this.credentialsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid Vertex AI service-account JSON at ${this.credentialsPath}: expected a JSON object`);
    }

    const requiredKeys = ["type", "project_id", "private_key", "client_email"] as const;
    const missingKeys = requiredKeys.filter((key) => {
      const value = parsed[key];
      return typeof value !== "string" || value.trim().length === 0;
    });
    if (missingKeys.length > 0) {
      throw new Error(
        `Invalid Vertex AI service-account JSON at ${this.credentialsPath}: missing required key${missingKeys.length === 1 ? "" : "s"}: ${missingKeys.join(", ")}`,
      );
    }
    if (parsed.type !== "service_account") {
      throw new Error(
        `Invalid Vertex AI service-account JSON at ${this.credentialsPath}: key "type" must be "service_account" (received ${JSON.stringify(parsed.type)})`,
      );
    }
    this.credentials = parsed as ServiceAccountCredentials;
    return this.credentials;
  }
}

/**
 * Global uses the bare host; US/EU use regional endpoint (rep) hosts.
 * Individual regions retain their location-prefixed hosts.
 */
function vertexHost(location: string): string {
  if (location === "us" || location === "eu") {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }
  return location === DEFAULT_VERTEX_LOCATION
    ? "https://aiplatform.googleapis.com"
    : `https://${encodeURIComponent(location)}-aiplatform.googleapis.com`;
}

function vertexBaseUrl(projectId: string, location: string): string {
  return `${vertexHost(location)}/v1beta1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/endpoints/openapi`;
}

function vertexModelName(model: string): string {
  if (model.startsWith("vertex/")) return `google/${model.slice("vertex/".length)}`;
  return model.includes("/") ? model : `google/${model}`;
}

/** Interactions takes the bare Gemini id, e.g. "gemini-3.8-flash". */
function vertexInteractionsModelName(model: string): string {
  return vertexModelName(model)
    .replace(/^publishers\/google\/models\//, "")
    .replace(/^google\//, "");
}

/** Interactions is served only from the global endpoint and the us/eu multi-regions. */
const INTERACTIONS_LOCATIONS = new Set([DEFAULT_VERTEX_LOCATION, "us", "eu"]);

function vertexInteractionsUrl(projectId: string, location: string): string {
  return `${vertexHost(location)}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/interactions`;
}

function isClaudeModel(model: string): boolean {
  return /(?:^|\/)claude-/i.test(model);
}

function vertexClaudeModelName(model: string): string {
  return model
    .replace(/^vertex\//i, "")
    .replace(/^anthropic\//i, "")
    .replace(/^publishers\/anthropic\/models\//i, "");
}

function vertexClaudeUrl(projectId: string, model: string, location: string): string {
  return `${vertexHost(location)}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/anthropic/models/${encodeURIComponent(vertexClaudeModelName(model))}:streamRawPredict`;
}

function vertexThinkingConfig(
  model: string,
  effort?: import("../config/config.js").EffortLevel,
): Record<string, unknown> | undefined {
  const normalized = vertexModelName(model).toLowerCase();
  // Gemini 3+ and 4+ use thinking_level (thinking_budget causes 400 errors on Gemini 4+).
  if (usesGeminiThinkingLevel(normalized)) {
    return {
      include_thoughts: true,
      ...(effort ? { thinking_level: mapGeminiThinkingLevel(normalized, effort) } : {}),
    };
  }
  // Gemini 2.5 uses thinking_budget (thinking_level is rejected on 2.5).
  if (/(?:^|\/)gemini-2\.5(?:-|$)/.test(normalized)) {
    const config: Record<string, unknown> = { include_thoughts: true };
    if (effort) {
      if (effort === "minimal" || effort === "low") config.thinking_budget = 1024;
      else if (effort === "medium") config.thinking_budget = 8192;
      else config.thinking_budget = 24576;
    }
    return config;
  }
  return undefined;
}

function extractThoughtSignature(value: any): string | undefined {
  const signature = value?.extra_content?.google?.thought_signature
    ?? value?.extraContent?.google?.thoughtSignature
    ?? value?.thought_signature
    ?? value?.thoughtSignature;
  return typeof signature === "string" && signature ? signature : undefined;
}

function addMissingThoughtSignatureSentinels(body: Record<string, unknown>): Record<string, unknown> {
  const repaired = structuredClone(body) as any;
  for (const message of repaired.messages ?? []) {
    if (message?.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      if (!extractThoughtSignature(call)) {
        call.extra_content = {
          ...(call.extra_content ?? {}),
          google: {
            ...(call.extra_content?.google ?? {}),
            thought_signature: SKIP_THOUGHT_SIGNATURE_VALIDATOR,
          },
        };
      }
    }
  }
  return repaired;
}

export class VertexAIProvider implements LLMProvider {
  readonly name = "vertex-ai";
  private readonly auth: VertexAIAuth;
  private readonly location: string;
  // Models the Interactions endpoint reported as unknown; they stay on chat/completions.
  private readonly chatCompletionsModels = new Set<string>();

  constructor(credentialsPath: string, location?: string) {
    this.auth = new VertexAIAuth(credentialsPath);
    this.location = location || DEFAULT_VERTEX_LOCATION;
  }

  getThinkingPrefix(params: StreamParams): string {
    return claudeThinkingPrefix(`${this.name}:${this.location}`, vertexClaudeModelName(params.model), params);
  }

  reportsCachedInputSeparately(model: string): boolean {
    return isClaudeModel(model);
  }

  async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
    if (isClaudeModel(params.model)) {
      yield* this.streamClaude(params);
      return;
    }
    if (!/(?:^|\/)gemini-/i.test(params.model)) {
      throw new Error(`Unsupported Vertex AI model "${params.model}". Agav supports Gemini and Claude models through Vertex AI.`);
    }
    if (this.usesInteractions(params.model)) {
      yield* this.streamGeminiInteractions(params);
      return;
    }
    yield* this.streamGemini(params);
  }

  /**
   * Gemini 3+ on an Interactions location uses the Interactions API. Gemini
   * 2.x needs thinking_budget, which Interactions does not offer, and
   * single-region locations do not serve it, so those keep the OpenAI-compatible
   * chat/completions endpoint, as does AGAV_GEMINI_API=generate-content.
   */
  private usesInteractions(model: string): boolean {
    return !legacyGeminiApiForced()
      && INTERACTIONS_LOCATIONS.has(this.location)
      && usesGeminiThinkingLevel(vertexModelName(model))
      && !this.chatCompletionsModels.has(vertexInteractionsModelName(model));
  }

  private async *streamGeminiInteractions(params: StreamParams): AsyncIterable<StreamEvent> {
    const projectId = await this.auth.getProjectId();
    const accessToken = await this.auth.getAccessToken();
    const model = vertexInteractionsModelName(params.model);
    const input = toInteractionInput(params.messages);
    const tools = toInteractionTools(params.tools);
    // Stateless (store: false): Agav owns history, and nothing is retained server-side.
    // Stable field order keeps the prefix byte-identical for implicit caching.
    const buildBody = (steps: InteractionStep[]): Record<string, unknown> => ({
      model,
      ...(params.systemPrompt ? { system_instruction: params.systemPrompt } : {}),
      ...(tools ? { tools } : {}),
      input: steps,
      generation_config: interactionGenerationConfig(model, params.effort, params.maxTokens),
      store: false,
      stream: true,
    });
    const send = (steps: InteractionStep[]) => fetch(vertexInteractionsUrl(projectId, this.location), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildBody(steps)),
      signal: params.signal,
    });

    let response = await send(input);
    if (response.status === 404) {
      // Not served by Interactions: fall back before anything has been emitted.
      await response.text().catch(() => "");
      this.chatCompletionsModels.add(model);
      yield* this.streamGemini(params);
      return;
    }
    if (!response.ok && response.status === 400) {
      const detail = await response.text().catch(() => "");
      if (!isMissingThoughtSignatureError(detail)) throw providerHttpError("Vertex AI", response, detail);
      const repaired = addThoughtSignatureSentinels(input);
      if (repaired.length === input.length) throw providerHttpError("Vertex AI", response, detail);
      response = await send(repaired);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw providerHttpError("Vertex AI", response, detail);
    }
    if (!response.body) throw new Error("Vertex AI response did not include a body");

    yield { type: "message_start" };
    // Server call ids are only unique within one interaction; Agav ids must be unique across history.
    yield* parseInteractionStream(response.body, {
      mintCallId: () => `vertex_call_${randomUUID()}`,
      errorPrefix: "Vertex AI API error",
    });
  }

  private async *streamGemini(params: StreamParams): AsyncIterable<StreamEvent> {
    const projectId = await this.auth.getProjectId();
    const accessToken = await this.auth.getAccessToken();
    const systemPrompt = params.systemPrompt;
    const thinkingConfig = vertexThinkingConfig(params.model, params.effort);
    const body: Record<string, unknown> = {
      model: vertexModelName(params.model),
      messages: this.toMessages(params.messages, systemPrompt, true),
      tools: params.tools?.length ? params.tools.map((tool) => this.toTool(tool)) : undefined,
      tool_choice: params.tools?.length ? "auto" : undefined,
      max_tokens: params.maxTokens ?? 16384,
      stream: true,
      stream_options: { include_usage: true },
      // Vertex AI OpenAI-compat endpoint suppresses thoughts when reasoning_effort is set;
      // use extra_body.google.thinking_config with include_thoughts: true instead.
      ...(thinkingConfig
        ? { extra_body: { google: { thinking_config: thinkingConfig } } }
        : params.effort ? { reasoning_effort: params.effort === "max" ? "high" : mapOpenAIEffort(params.effort) } : {}),
    };

    // Vertex AI implicit prompt caching is enabled automatically. Keeping the
    // system prompt, tools, and message history in a stable prefix lets repeat
    // turns reuse it without creating and managing explicit cache resources.
    const requestUrl = `${vertexBaseUrl(projectId, this.location)}/chat/completions`;
    const send = (requestBody: Record<string, unknown>) => fetch(requestUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal: params.signal,
    });
    let response = await send(body);
    if (!response.ok && response.status === 400) {
      const detail = await response.text().catch(() => "");
      if (/missing a thought_signature|thought signature.*required/i.test(detail)) {
        response = await send(addMissingThoughtSignatureSentinels(body));
      } else {
        throw providerHttpError("Vertex AI", response, detail);
      }
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw providerHttpError("Vertex AI", response, detail);
    }
    if (!response.body) throw new Error("Vertex AI response did not include a body");

    yield { type: "message_start" };
    const activeCalls = new Map<number, { id: string; name: string }>();
    const pendingSignatures = new Map<number, string>();
    let lastToolCallIndex: number | undefined;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const parseLine = function* (line: string): Generator<StreamEvent> {
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: any;
      try { chunk = JSON.parse(payload); } catch { return; }
      if (chunk.error) {
        yield { type: "error", error: providerStreamError("",
          chunk.error.message ?? JSON.stringify(chunk.error), chunk.error) };
        return;
      }
      if (chunk.usage) {
        yield {
          type: "usage",
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
          cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        };
      }
      const choice = chunk.choices?.[0];
      if (!choice) return;
      const delta = choice.delta ?? {};
      const messageSignature = extractThoughtSignature(delta) ?? extractThoughtSignature(choice);
      const thought = delta.reasoning_content ?? delta.reasoning;
      if (typeof thought === "string" && thought) yield { type: "thinking_delta", text: thought };
      const isGoogleThought = delta.extra_content?.google?.thought === true || delta.extraContent?.google?.thought === true;
      if (typeof delta.content === "string" && delta.content) {
        yield { type: isGoogleThought ? "thinking_delta" : "text_delta", text: delta.content };
      }
      // A message-level signature carries no index of its own. Attribute it to
      // a tool call in the same delta when there is one, otherwise to the call
      // that is currently streaming — assuming index 0 misfiles the signature
      // whenever the model emits parallel tool calls.
      if (messageSignature) {
        const sameDeltaIndex = delta.tool_calls?.[0]?.index;
        const target = sameDeltaIndex ?? lastToolCallIndex ?? 0;
        if (!pendingSignatures.has(target)) pendingSignatures.set(target, messageSignature);
      }
      for (const call of delta.tool_calls ?? []) {
        const index = call.index ?? 0;
        lastToolCallIndex = index;
        const thoughtSignature = extractThoughtSignature(call) ?? extractThoughtSignature(call.function);
        if (thoughtSignature) pendingSignatures.set(index, thoughtSignature);
        if (call.function?.name) {
          const id = call.id ?? `vertex_call_${index}`;
          activeCalls.set(index, { id, name: call.function.name });
          yield { type: "tool_call_start", toolCallId: id, toolName: call.function.name };
        }
        const active = activeCalls.get(index);
        if (active && (call.function?.arguments || pendingSignatures.has(index))) {
          const signature = pendingSignatures.get(index);
          yield {
            type: "tool_call_delta",
            toolCallId: active.id,
            argsJson: call.function?.arguments ?? "",
            ...(signature ? { providerMetadata: { [THOUGHT_SIGNATURE_KEY]: signature } } : {}),
          };
          pendingSignatures.delete(index);
        }
      }
      // Some Vertex streaming versions emit the signature as assistant-delta
      // metadata after the tool-call delta rather than inside tool_calls[].
      for (const [index, signature] of pendingSignatures) {
        const active = activeCalls.get(index);
        if (!active) continue;
        yield {
          type: "tool_call_delta",
          toolCallId: active.id,
          argsJson: "",
          providerMetadata: { [THOUGHT_SIGNATURE_KEY]: signature },
        };
        pendingSignatures.delete(index);
      }
      if (choice.finish_reason) {
        for (const active of activeCalls.values()) yield { type: "tool_call_end", toolCallId: active.id };
        activeCalls.clear();
        yield { type: "message_end", stopReason: choice.finish_reason };
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) yield* parseLine(line);
      if (done) break;
    }
    if (buffer.trim()) yield* parseLine(buffer.trim());
  }

  private async *streamClaude(params: StreamParams): AsyncIterable<StreamEvent> {
    const projectId = await this.auth.getProjectId();
    const accessToken = await this.auth.getAccessToken();
    const model = vertexClaudeModelName(params.model);
    const nativeEffort = params.effort && supportsNativeEffort("anthropic", model)
      ? mapAnthropicEffort(params.effort)
      : undefined;
    const systemPrompt = nativeEffort
      ? params.systemPrompt
      : applyEffortPrompt(params.systemPrompt, params.effort ?? "medium");
    const thinking = claudeThinkingConfig(model);
    const tools = params.tools?.map((tool, index, all) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
      ...(index === all.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
    const body: Record<string, unknown> = {
      anthropic_version: "vertex-2023-10-16",
      messages: this.toClaudeMessages(params.messages),
      max_tokens: params.maxTokens ?? 16384,
      stream: true,
      ...(systemPrompt ? { system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }] } : {}),
      ...(tools?.length ? { tools } : {}),
      ...(nativeEffort ? { output_config: { effort: nativeEffort } } : {}),
      ...(thinking ? { thinking } : {}),
    };
    const response = await fetch(vertexClaudeUrl(projectId, model, this.location), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: params.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw providerHttpError("Vertex AI Claude", response, detail);
    }
    if (!response.body) throw new Error("Vertex AI Claude response did not include a body");

    yield { type: "message_start" };
    const blockToolIds = new Map<number, string>();
    const thinkingBlocks = new ClaudeThinkingBlocks();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let lastUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

    const parseLine = function* (line: string): Generator<StreamEvent> {
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let event: any;
      try { event = JSON.parse(payload); } catch { return; }
      const thinkingBlock = thinkingBlocks.accept(event);
      if (thinkingBlock) yield thinkingBlock;
      // Claude usage is cumulative and later events can update any token category.
      const usage = event.type === "message_start" ? event.message?.usage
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
      if (event.type === "error") {
        yield { type: "error", error: providerStreamError("",
          event.error?.message ?? JSON.stringify(event.error ?? event), event.error) };
      } else if (event.type === "content_block_start") {
        if (event.content_block?.type === "tool_use") {
          blockToolIds.set(event.index, event.content_block.id);
          yield {
            type: "tool_call_start",
            toolCallId: event.content_block.id,
            toolName: event.content_block.name,
          };
        }
      } else if (event.type === "content_block_delta") {
        if (event.delta?.type === "thinking_delta" && event.delta.thinking) {
          yield { type: "thinking_delta", text: event.delta.thinking };
        } else if (event.delta?.type === "text_delta" && event.delta.text) {
          yield { type: "text_delta", text: event.delta.text };
        } else if (event.delta?.type === "input_json_delta") {
          const toolCallId = blockToolIds.get(event.index);
          if (toolCallId) yield { type: "tool_call_delta", toolCallId, argsJson: event.delta.partial_json ?? "" };
        }
      } else if (event.type === "content_block_stop") {
        const toolCallId = blockToolIds.get(event.index);
        if (toolCallId) {
          yield { type: "tool_call_end", toolCallId };
          blockToolIds.delete(event.index);
        }
      } else if (event.type === "message_delta" && event.delta?.stop_reason) {
        yield { type: "message_end", stopReason: event.delta.stop_reason };
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) yield* parseLine(line);
      if (done) break;
    }
    if (buffer.trim()) yield* parseLine(buffer.trim());
  }

  private toClaudeMessages(messages: Message[]): Record<string, unknown>[] {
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
    return messages.map((message, msgIndex) => {
      const content = message.content.map((block) => this.toClaudeContentBlock(block));
      if (msgIndex === cacheIndex && content.length > 0
        && !["thinking", "redacted_thinking"].includes(String(content[content.length - 1]!.type))) {
        content[content.length - 1] = {
          ...content[content.length - 1],
          cache_control: { type: "ephemeral" },
        };
      }
      return { role: message.role, content };
    });
  }

  private toClaudeContentBlock(block: ContentBlock): Record<string, unknown> {
    const thinking = toClaudeThinkingBlock(block);
    if (thinking) return thinking;
    if (block.type === "text") return { type: "text", text: block.text ?? "" };
    if (block.type === "tool_use") {
      return { type: "tool_use", id: block.toolCallId, name: block.toolName, input: block.toolInput ?? {} };
    }
    if (block.type === "tool_result") {
      const nested = block.toolResultContent
        ?.filter((item) => item.type === "text" || (item.type === "image" && item.imageData))
        .map((item) => item.type === "image"
          ? {
              type: "image",
              source: { type: "base64", media_type: item.imageMediaType ?? "image/jpeg", data: item.imageData },
            }
          : { type: "text", text: item.text ?? "" });
      return {
        type: "tool_result",
        tool_use_id: block.toolCallId,
        content: nested?.length ? nested : block.toolResult ?? "",
        ...(block.isError !== undefined ? { is_error: block.isError } : {}),
      };
    }
    if (block.type === "image" && block.imageData) {
      return {
        type: "image",
        source: { type: "base64", media_type: block.imageMediaType ?? "image/png", data: block.imageData },
      };
    }
    return { type: "text", text: block.text ?? "" };
  }

  private toMessages(messages: Message[], systemPrompt?: string, requiresThoughtSignatures = false): Record<string, unknown>[] {
    const result: Record<string, unknown>[] = [];
    const toolNames = new Map<string, string>();
    if (systemPrompt) result.push({ role: "system", content: systemPrompt });
    for (const message of messages) {
      if (message.role === "user") {
        const toolResults = message.content.filter((block) => block.type === "tool_result");
        if (toolResults.length) {
          for (const block of toolResults) {
            result.push({
              role: "tool",
              tool_call_id: block.toolCallId,
              name: block.toolCallId ? toolNames.get(block.toolCallId) : undefined,
              content: block.toolResult ?? "",
            });
          }
          const images = toolResults.flatMap((block) => block.toolResultContent ?? []).filter((block) => block.type === "image" && block.imageData);
          if (images.length) result.push({ role: "user", content: this.imageParts(images, "Visual previews returned by the preceding tool results.") });
        } else {
          const images = message.content.filter((block) => block.type === "image" && block.imageData);
          if (images.length) result.push({ role: "user", content: this.contentParts(message.content) });
          else result.push({ role: "user", content: message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n") });
        }
      } else {
        const content = message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
        const toolBlocks = message.content.filter((block) => block.type === "tool_use");
        for (const block of toolBlocks) {
          if (block.toolCallId && block.toolName) toolNames.set(block.toolCallId, block.toolName);
        }
        const hasStoredSignature = toolBlocks.some((block) => typeof block.providerMetadata?.[THOUGHT_SIGNATURE_KEY] === "string");
        const toolCalls = toolBlocks.map((block, index) => {
          const storedSignature = block.providerMetadata?.[THOUGHT_SIGNATURE_KEY];
          // Sessions created before signature persistence have no opaque state
          // to replay. Vertex documents this sentinel for externally-created
          // function calls; use it only on the first call in that old turn.
          const thoughtSignature = typeof storedSignature === "string"
            ? storedSignature
            : requiresThoughtSignatures && !hasStoredSignature && index === 0
              ? SKIP_THOUGHT_SIGNATURE_VALIDATOR
              : undefined;
          return {
            id: block.toolCallId,
            type: "function",
            function: { name: block.toolName, arguments: JSON.stringify(block.toolInput ?? {}) },
            ...(thoughtSignature ? { extra_content: { google: { thought_signature: thoughtSignature } } } : {}),
          };
        });
        result.push({ role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      }
    }
    return result;
  }

  private contentParts(content: ContentBlock[]): Record<string, unknown>[] {
    return content.flatMap((block): Record<string, unknown>[] => {
      if (block.type === "text" && block.text) return [{ type: "text", text: block.text }];
      if (block.type === "image" && block.imageData) return [{ type: "image_url", image_url: { url: `data:${block.imageMediaType ?? "image/png"};base64,${block.imageData}` } }];
      return [];
    });
  }

  private imageParts(images: ContentBlock[], intro: string): Record<string, unknown>[] {
    return [{ type: "text", text: intro }, ...this.contentParts(images)];
  }

  private toTool(schema: ToolSchema): Record<string, unknown> {
    return { type: "function", function: { name: schema.name, description: schema.description, parameters: schema.inputSchema } };
  }
}

/** List Gemini and Claude publisher models that can be selected for Vertex AI chat. */
export async function fetchVertexAIModels(credentialsPath: string, location?: string): Promise<string[]> {
  const auth = new VertexAIAuth(credentialsPath);
  const token = await auth.getAccessToken();
  const host = vertexHost(location || DEFAULT_VERTEX_LOCATION);
  const fetchPublisher = async (publisher: "google" | "anthropic"): Promise<string[]> => {
    const models: string[] = [];
    let pageToken: string | undefined;
    do {
      const url = new URL(`${host}/v1beta1/publishers/${publisher}/models`);
      url.searchParams.set("pageSize", "100");
      if (publisher === "anthropic") url.searchParams.set("listAllVersions", "true");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Vertex AI ${publisher} models API error ${response.status}`);
      const data = await response.json() as { publisherModels?: { name?: string }[]; nextPageToken?: string };
      for (const model of data.publisherModels ?? []) {
        const pattern = publisher === "google"
          ? /publishers\/google\/models\/(gemini-[^@/]+)/
          : /publishers\/anthropic\/models\/(claude-[^/]+)/;
        const match = pattern.exec(model.name ?? "");
        if (!match) continue;
        if (publisher === "google" && /tts/i.test(match[1]!)) continue;
        models.push(`vertex/${match[1]}`);
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
    return models;
  };

  const results = await Promise.allSettled([fetchPublisher("google"), fetchPublisher("anthropic")]);
  const models = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  const failures = results.filter((result) => result.status === "rejected");
  // Surface the failure whenever it left us with nothing to show. Requiring
  // *every* publisher to fail hid the case where one errored and the other
  // legitimately returned an empty list, which looked like "no models exist".
  if (models.length === 0 && failures.length > 0) {
    throw new AggregateError(
      failures.map((result) => result.reason),
      "Unable to list Vertex AI Gemini or Claude models",
    );
  }
  return [...new Set(models)].sort((a, b) => a.localeCompare(b));
}
