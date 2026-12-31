import { Readable } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConverseStreamOutput } from "@aws-sdk/client-bedrock-runtime";
import type { AgavConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { saveSession } from "../config/history.js";
import type { StreamEvent, StreamParams } from "../providers/types.js";
import { createProvider } from "../providers/registry.js";
import { readBedrockStream } from "../providers/bedrock-stream.js";
import { fetchAvailableModels } from "../commands/model.js";
import { parseArgs } from "../main.js";
import { applyConfigOverrides, parseConfigOverride } from "../config/cli-overrides.js";
import { isProviderName, providerConfigurationError, resolveStartupSelection, selectConfiguredProvider } from "../config/startup.js";

// Replace only the SDK's transport. Exercise endpoint resolution, serialization,
// signing and event-stream decoding without opening any network connections.
const transport = vi.hoisted(() => ({ handle: vi.fn(), destroy: vi.fn() }));
vi.mock("@aws-sdk/client-bedrock-runtime", async original => {
  const sdk = await original<typeof import("@aws-sdk/client-bedrock-runtime")>();
  return { ...sdk, BedrockRuntimeClient: class extends sdk.BedrockRuntimeClient {
    constructor(options: ConstructorParameters<typeof sdk.BedrockRuntimeClient>[0]) {
      super({ ...options, requestHandler: transport });
    }
  } };
});
vi.mock("@aws-sdk/client-bedrock", async original => {
  const sdk = await original<typeof import("@aws-sdk/client-bedrock")>();
  return { ...sdk, BedrockClient: class extends sdk.BedrockClient {
    constructor(options: ConstructorParameters<typeof sdk.BedrockClient>[0]) {
      super({ ...options, requestHandler: transport });
    }
  } };
});

function requestText(body: string | Uint8Array): string {
  return typeof body === "string" ? body : new TextDecoder().decode(body);
}

function frame(event: ConverseStreamOutput): Buffer {
  const [type, value] = Object.entries(event)[0]!;
  const headers = Buffer.concat(Object.entries({
    ":message-type": "event", ":event-type": type, ":content-type": "application/json",
  }).map(([name, text]) => Buffer.concat([Buffer.from([name.length]), Buffer.from(name),
    Buffer.from([7, 0, text.length]), Buffer.from(text)])));
  const data = Buffer.from(JSON.stringify(value));
  const frame = Buffer.alloc(16 + headers.length + data.length);
  frame.writeUInt32BE(frame.length, 0);
  frame.writeUInt32BE(headers.length, 4);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
  headers.copy(frame, 12);
  data.copy(frame, 12 + headers.length);
  frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4);
  return frame;
}

const model = "us.anthropic.claude-sonnet-4-6";
const config: AgavConfig = { provider: "bedrock", model, effort: "high", maxTokens: 16384,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask" };
const params: StreamParams = { model, systemPrompt: "system", effort: "high",
  messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
  tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", required: ["word"],
    properties: { word: { type: "string" } } } }],
};
const start: ConverseStreamOutput = { messageStart: { role: "assistant" } };
const text = (id = 0): ConverseStreamOutput => ({ contentBlockDelta: { contentBlockIndex: id, delta: { text: "PONG" } } });
const end = (id = 0): ConverseStreamOutput => ({ contentBlockStop: { contentBlockIndex: id } });
const done: ConverseStreamOutput = { messageStop: { stopReason: "end_turn" } };
const toolStop: ConverseStreamOutput = { messageStop: { stopReason: "tool_use" } };
const metadata: ConverseStreamOutput = { metadata: { metrics: { latencyMs: 1 },
  usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9, cacheReadInputTokens: 4, cacheWriteInputTokens: 3 } } };
function call(id: string, index = 0, input = '{"word":"test"}', name = "echo"): ConverseStreamOutput[] {
  return [
    { contentBlockStart: { contentBlockIndex: index, start: { toolUse: { toolUseId: id, name } } } },
    { contentBlockDelta: { contentBlockIndex: index, delta: { toolUse: { input } } } },
    end(index),
  ];
}

function reply(...events: ConverseStreamOutput[]) {
  transport.handle.mockResolvedValueOnce({ response: { statusCode: 200,
    headers: { "content-type": "application/vnd.amazon.eventstream" }, body: Readable.from(events.map(frame)) } });
}

async function collect(stream: AsyncIterable<StreamEvent>) {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

beforeEach(() => {
  vi.stubEnv("AWS_PROFILE", undefined);
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "fixture-id");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "fixture-secret");
  vi.stubEnv("AWS_SESSION_TOKEN", "fixture-session");
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "unrelated-token");
  vi.stubEnv("AWS_ENDPOINT_URL", "https://wrong.invalid");
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("Bedrock provider", () => {
  it("reads both string and byte request bodies as UTF-8", () => {
    const payload = '{"word":"héllo"}';
    expect(requestText(payload)).toBe(payload);
    expect(requestText(new TextEncoder().encode(payload))).toBe(payload);
  });

  it("routes the CLI selection to an IAM-signed regional stream and decodes usage", async () => {
    const flags = parseArgs(["--provider", "bedrock"]);
    if (!isProviderName(flags.provider)) throw new Error("unknown provider");
    const selected = await resolveStartupSelection({ ...config, provider: "openai", model: "gpt-test" },
      { cliProvider: flags.provider });
    expect(selected.model).toBe(model);
    reply(start, text(), end(), done, metadata);
    const provider = createProvider(selected);
    const events = await collect(provider.stream({ ...params, model: selected.model }));
    const request = transport.handle.mock.calls[0]![0];
    expect(request.hostname).toBe("bedrock-runtime.us-east-1.amazonaws.com");
    expect(request.path).toBe(`/model/${model}/converse-stream`);
    expect(request.headers.authorization).toContain("AWS4-HMAC-SHA256 Credential=fixture-id/");
    expect(request.headers["x-amz-security-token"]).toBe("fixture-session");
    expect(JSON.parse(requestText(request.body))).toMatchObject({
      system: [{ text: "system" }], messages: [{ role: "user", content: [{ text: "ping" }] }],
      additionalModelRequestFields: { thinking: { type: "adaptive" }, output_config: { effort: "high" } },
    });
    expect(events).toEqual([{ type: "message_start" }, { type: "text_delta", text: "PONG" },
      { type: "usage", inputTokens: 7, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 3 },
      { type: "message_end", stopReason: "end_turn" }]);
    expect(transport.destroy).toHaveBeenCalledOnce();
  });

  it("uses a session profile for signing even with a conflicting ambient profile and keys", async () => {
    const root = await mkdtemp(join(tmpdir(), "agav-aws-"));
    try {
      const file = join(root, "credentials");
      await writeFile(file, "[work]\naws_access_key_id=work-id\naws_secret_access_key=fixture\n");
      vi.stubEnv("AWS_PROFILE", "missing-profile");
      vi.stubEnv("AWS_ACCESS_KEY_ID", "ASIA-ignored");
      vi.stubEnv("AWS_SESSION_TOKEN", undefined);
      vi.stubEnv("AWS_CONFIG_FILE", join(root, "config"));
      vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", file);
      const selected = { ...config };
      applyConfigOverrides(selected, [parseConfigOverride("bedrockProfile=work")]);
      reply(start, text(), end(), done, metadata);
      await collect(createProvider(selected).stream(params));
      const request = transport.handle.mock.calls[0]![0];
      expect(request.headers.authorization).toContain("Credential=work-id/");
      expect(request.headers["x-amz-security-token"]).toBeUndefined();
      expect(requestText(request.body)).not.toContain("fixture");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not opt in, fall back, switch geography, or reuse keys after a profile failure", async () => {
    expect(selectConfiguredProvider({ ...config, provider: "anthropic" })).toBeNull();
    vi.stubEnv("AWS_REGION", "eu-west-1");
    const selected = await resolveStartupSelection({ ...config, provider: "openai", openaiApiKey: "other" },
      { cliProvider: "bedrock" });
    expect(selectConfiguredProvider(selected)?.provider).toBe("bedrock");
    expect(() => createProvider(selected)).toThrow(/--model/);
    vi.stubEnv("AWS_REGION", "us-east-1.bad.invalid");
    expect(() => createProvider(config)).toThrow(/AWS_REGION/);
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_PROFILE", "missing-profile");
    vi.stubEnv("AWS_CONFIG_FILE", "missing-config-file");
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", "missing-credentials-file");
    await expect(collect(createProvider(config).stream(params))).rejects.toThrow(/AWS credentials/);
    expect(transport.handle).not.toHaveBeenCalled();
  });

  it("reuses recent Bedrock history only on the same profile and region", async () => {
    const root = await mkdtemp(join(tmpdir(), "agav-bedrock-history-"));
    const home = vi.spyOn(configModule, "getAgavDir").mockReturnValue(root);
    try {
      const recent = "us.amazon.nova-lite-v1:0";
      await saveSession(params.messages, recent, "bedrock");
      expect((await resolveStartupSelection(config, {})).model).toBe(recent);
      vi.stubEnv("AWS_PROFILE", "other");
      expect((await resolveStartupSelection(config, {})).model).toBe(model);
      vi.stubEnv("AWS_PROFILE", undefined);
      vi.stubEnv("AWS_REGION", "eu-west-1");
      const fresh = { ...config, model: "" };
      expect(providerConfigurationError(await resolveStartupSelection(fresh, {}))).toMatch(/--model/);
      const eu = "eu.anthropic.claude-sonnet-4-6";
      expect((await resolveStartupSelection(fresh, { cliModel: eu })).model).toBe(eu);
      expect((await resolveStartupSelection({ ...config, model: eu }, {})).model).toBe(eu);
    } finally {
      home.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([".", ".."])("rejects the model path segment %s before sending", async model => {
    reply(start, text(), end(), done, metadata);
    await expect(collect(createProvider(config).stream({ ...params, model }))).rejects.toThrow(/--model/);
    expect(transport.handle).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "  "])("requires a session token for temporary environment keys (%j)", async token => {
    const provider = createProvider(config);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "ASIA-fixture");
    vi.stubEnv("AWS_SESSION_TOKEN", token);
    expect(() => createProvider(config)).toThrow(/AWS_SESSION_TOKEN/);
    await fetchAvailableModels(config);
    await expect(collect(provider.stream(params))).rejects.toThrow(/AWS_SESSION_TOKEN/);
    expect(transport.handle).not.toHaveBeenCalled();
  });

  it.each([["ASIA-fixture", "session"], ["AKIA-fixture", undefined]])(
    "signs with complete environment credentials for %s", async (id, token) => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", id);
      vi.stubEnv("AWS_SESSION_TOKEN", token);
      reply(start, text(), end(), done, metadata);
      await collect(createProvider(config).stream(params));
      expect(transport.handle.mock.calls[0]![0].headers["x-amz-security-token"]).toBe(token);
    });

  it("rejects an empty environment secret before discovery and inference", async () => {
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "  ");
    await fetchAvailableModels(config);
    expect(() => createProvider(config)).toThrow(/AWS_SECRET_ACCESS_KEY/);
    expect(transport.handle).not.toHaveBeenCalled();
  });

  it("keeps a profile ARN intact, caps Nova output and rejects unsupported max effort", async () => {
    const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-lite-v1:0";
    const provider = createProvider(config);
    expect(await provider.getContextWindow?.(arn)).toBe(300000);
    await expect(collect(provider.stream({ ...params, model: arn, effort: "max" }))).rejects.toThrow(/max effort/);
    reply(start, text(), end(), done, metadata);
    await collect(provider.stream({ ...params, model: arn }));
    const request = transport.handle.mock.calls[0]![0];
    expect(decodeURIComponent(request.path)).toBe(`/model/${arn}/converse-stream`);
    const body = JSON.parse(requestText(request.body));
    expect(body.inferenceConfig).toEqual({ maxTokens: 10000 });
    expect(body.additionalModelRequestFields).toBeUndefined();
    expect(body.system[0].text).toContain("Think carefully.");
  });

  it("uses regional listing permissions only for Bedrock sessions and never caches a partial page", async () => {
    const page = (value: object) => ({ response: { statusCode: 200, headers: {}, body: Readable.from([Buffer.from(JSON.stringify(value))]) } });
    await fetchAvailableModels({ ...config, provider: "anthropic" });
    expect(transport.handle).not.toHaveBeenCalled();
    const direct = { modelSummaries: [{ modelId: "amazon.nova-lite-v1:0", modelLifecycle: { status: "ACTIVE" }, responseStreamingSupported: true }] };
    const first = { inferenceProfileSummaries: [{ inferenceProfileId: model, status: "ACTIVE" }], nextToken: "another" };
    transport.handle.mockResolvedValueOnce(page(direct)).mockResolvedValueOnce(page(first))
      .mockRejectedValueOnce(new Error("private profile details"));
    expect(await fetchAvailableModels(config)).toMatchObject({
      incomplete: true, warnings: [expect.stringMatching(/list permissions/)],
    });
    transport.handle.mockResolvedValueOnce(page(direct)).mockResolvedValueOnce(page(first))
      .mockResolvedValueOnce(page({ inferenceProfileSummaries: [{ inferenceProfileId: "global.anthropic.claude-sonnet-4-6", status: "ACTIVE" }] }));
    const { models } = await fetchAvailableModels(config);
    expect(models.map(row => row.id)).toEqual(["amazon.nova-lite-v1:0", "global.anthropic.claude-sonnet-4-6", model]);
    expect(transport.handle.mock.calls.at(-1)![0].query.nextToken).toBe("another");
  });

  it("preserves signed reasoning, tool calls, results and both image locations on continuation", async () => {
    reply(start,
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "fixture" } } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature: "signed" } } } },
      end(), ...call("first", 1), text(2), end(2), ...call("second", 3), toolStop, metadata);
    const provider = createProvider(config);
    const events = await collect(provider.stream(params));
    const replay = events.find(event => event.type === "thinking_block")!.block;
    expect(replay).toEqual({ type: "thinking", thinking: "fixture", signature: "signed" });
    expect(events.map(event => event.type)).toEqual(["message_start", "thinking_delta", "thinking_block",
      "tool_call_start", "tool_call_delta", "tool_call_end", "text_delta",
      "tool_call_start", "tool_call_delta", "tool_call_end", "usage", "message_end"]);
    const image = { type: "image", imageData: "AQID", imageMediaType: "image/png" } as const;
    reply(start, text(), end(), done, metadata);
    await collect(provider.stream({ ...params, messages: [
      { role: "user", content: [{ type: "text", text: "describe" }, image] },
      { role: "assistant", content: [replay, { type: "redacted_thinking", data: "BAUG" },
        { type: "tool_use", toolName: "echo", toolCallId: "first", toolInput: { word: "test" } }] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "first", isError: true,
        toolResultContent: [{ type: "text", text: "error" }, image] }] },
    ] }));
    const wireImage = { image: { format: "png", source: { bytes: "AQID" } } };
    expect(JSON.parse(requestText(transport.handle.mock.calls[1]![0].body)).messages).toEqual([
      { role: "user", content: [{ text: "describe" }, wireImage] },
      { role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "fixture", signature: "signed" } } },
        { reasoningContent: { redactedContent: "BAUG" } }, { toolUse: { name: "echo", toolUseId: "first", input: { word: "test" } } }] },
      { role: "user", content: [{ toolResult: { toolUseId: "first", status: "error", content: [{ text: "error" }, wireImage] } }] },
    ]);
  });

  it("keeps tool result IDs, status and nonblank media when a tool has no text", async () => {
    const ids = ["empty", "whitespace", "mixed", "plain"];
    const image = { type: "image", imageData: "AQID", imageMediaType: "image/png" } as const;
    reply(start, text(), end(), done, metadata);
    await collect(createProvider(config).stream({ ...params, messages: [
      ...params.messages,
      { role: "assistant", content: ids.map(toolCallId => ({
        type: "tool_use", toolName: "echo", toolCallId, toolInput: { word: "test" },
      })) },
      { role: "user", content: [
        { type: "tool_result", toolCallId: "empty", toolResult: "" },
        { type: "tool_result", toolCallId: "whitespace", isError: true, toolResultContent: [{ type: "text", text: " \n" }] },
        { type: "tool_result", toolCallId: "mixed", toolResultContent: [
          { type: "text", text: "" }, image, { type: "text", text: " caption " },
        ] },
        { type: "tool_result", toolCallId: "plain", toolResult: "fallback", toolResultContent: [{ type: "text", text: " " }] },
      ] },
    ] }));
    expect(JSON.parse(requestText(transport.handle.mock.calls[0]![0].body)).messages[2].content).toEqual([
      { toolResult: { toolUseId: "empty", status: "success", content: [{ text: "(empty result)" }] } },
      { toolResult: { toolUseId: "whitespace", status: "error", content: [{ text: "(empty result)" }] } },
      { toolResult: { toolUseId: "mixed", status: "success", content: [
        { image: { format: "png", source: { bytes: "AQID" } } }, { text: " caption " },
      ] } },
      { toolResult: { toolUseId: "plain", status: "success", content: [{ text: "fallback" }] } },
    ]);
  });

  it("omits a blank assistant separator while preserving the tool and rejecting wholly blank turns", async () => {
    const provider = createProvider(config);
    reply(start, text(), end(), done, metadata);
    await collect(provider.stream({ ...params, messages: [
      ...params.messages,
      { role: "assistant", content: [
        { type: "text", text: " \n" },
        { type: "tool_use", toolName: "echo", toolCallId: "first", toolInput: { word: "test" } },
      ] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "first", toolResult: "ok" }] },
    ] }));
    expect(JSON.parse(requestText(transport.handle.mock.calls[0]![0].body)).messages[1].content).toEqual([
      { toolUse: { name: "echo", toolUseId: "first", input: { word: "test" } } },
    ]);
    await expect(collect(provider.stream({ ...params, messages: [
      { role: "user", content: [{ type: "text", text: " " }] },
    ] }))).rejects.toThrow(/non-empty/);
    expect(transport.handle).toHaveBeenCalledOnce();
  });

  it("cancels before sending, closes the client on failure and sanitizes SDK errors", async () => {
    const provider = createProvider(config);
    await expect(collect(provider.stream({ ...params, signal: AbortSignal.abort() }))).rejects.toMatchObject({ name: "AbortError" });
    expect(transport.handle).not.toHaveBeenCalled();
    transport.handle.mockRejectedValueOnce(Object.assign(new Error("private AWS details"), { $metadata: { httpStatusCode: 403 } }));
    await expect(collect(provider.stream(params))).rejects.toMatchObject({ status: 403, message: expect.not.stringContaining("private") });
    expect(transport.destroy).toHaveBeenCalledOnce();
  });

  it("rejects an unreadable tool image instead of dropping it", async () => {
    await expect(collect(createProvider(config).stream({ ...params, messages: [{ role: "user", content: [
      { type: "tool_result", toolCallId: "id", toolResultContent: [{ type: "image", imageMediaType: "image/png" }] },
    ] }] }))).rejects.toThrow(/base64/);
    expect(transport.handle).not.toHaveBeenCalled();
  });
});

describe("Bedrock stream integrity", () => {
  const draft2020 = "https://json-schema.org/draft/2020-12/schema";
  const echo = params.tools![0]!;
  it.each(["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2019-09/schema", draft2020])(
    "accepts MCP calls declaring %s", async $schema => {
      reply(start, ...call("one", 0, '{"word":"hello"}'), toolStop, metadata);
      const events = await collect(createProvider(config).stream({ ...params,
        tools: [{ ...echo, inputSchema: { ...echo.inputSchema, $schema } }],
      }));
      expect(events).toContainEqual({ type: "tool_call_delta", toolCallId: "one", argsJson: '{"word":"hello"}' });
    });

  it.each([
    [{ $schema: "https://example.invalid/schema" }, /unsupported.*dialect.*second/i],
    [{ $schema: draft2020, required: 42 }, /invalid.*schema.*second/i],
    [{ $schema: draft2020, unevaluatedProperties: false, properties: {} }, /invalid arguments for second/i],
    [{ $schema: draft2020, $async: true, required: ["missing"] }, /invalid arguments for second/i],
  ] as const)("withholds the whole batch for a bad second tool (%j)", async (schema, error) => {
    const second = { ...echo, name: "second", inputSchema: { ...echo.inputSchema, ...schema } };
    const emitted: StreamEvent[] = [];
    async function* input() {
      yield start;
      yield* call("one");
      yield* call("two", 1, '{"word":"hello"}', "second");
      yield toolStop;
      yield metadata;
    }
    async function run() {
      for await (const event of readBedrockStream(input(), { ...params, tools: [echo, second] })) emitted.push(event);
    }
    await expect(run()).rejects.toThrow(error);
    expect(emitted.some(event => event.type.startsWith("tool_call"))).toBe(false);
  });

  const nova = { ...params, model: "us.amazon.nova-lite-v1:0" };
  async function* novaReply(chunks: string[], ending: ConverseStreamOutput[] = [done, metadata]) {
    yield start;
    for (const text of chunks) yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text } } };
    yield end();
    yield* ending;
  }

  it("separates repeated Nova thinking from visible text across every split", async () => {
    const answer = "PONG <thinking>literal</thinking>";
    const raw = ` <thinking>one</thinking>\n<thinking>two</thinking>\n${answer}`;
    for (let split = 0; split <= raw.length; split++) {
      const events = await collect(readBedrockStream(novaReply([raw.slice(0, split), raw.slice(split)]), nova));
      expect(events.filter(e => e.type === "text_delta").map(e => e.text).join("")).toBe(answer);
      expect(events.filter(e => e.type === "thinking_delta").map(e => e.text)).toEqual(["one", "two"]);
      expect(events.at(-1)).toMatchObject({ type: "message_end", stopReason: "end_turn" });
    }
  });

  it("distinguishes a literal prefix, a truncated wrapper and a disconnect", async () => {
    const literal = await collect(readBedrockStream(novaReply(["<"]), nova));
    expect(literal.filter(e => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "<" }]);
    const limit: ConverseStreamOutput = { messageStop: { stopReason: "max_tokens" } };
    await expect(collect(readBedrockStream(novaReply(["<thinking>private"], [limit, metadata]), nova)))
      .rejects.toThrow(/truncated a Nova thinking block/);
    await expect(collect(readBedrockStream(novaReply(["<think"], []), nova))).rejects.toThrow(/ended early/);
    const tool = await collect(readBedrockStream(novaReply(["<thinking>hidden</thinking>"], [...call("id", 1), toolStop, metadata]), nova));
    expect(tool.some(e => e.type === "text_delta")).toBe(false);
    expect(tool.at(-1)).toEqual({ type: "message_end", stopReason: "tool_use" });
  });

  it("assembles interleaved calls in index order when the second finishes first", async () => {
    const first = call("one", 0, '{"word":"first"}');
    const second = call("two", 1, '{"word":"second"}');
    reply(start, first[0]!, second[0]!, second[1]!, first[1]!, end(1), end(), toolStop, metadata);
    const events = await collect(createProvider(config).stream(params));
    expect(events.filter(e => e.type === "tool_call_delta")).toEqual([
      { type: "tool_call_delta", toolCallId: "one", argsJson: '{"word":"first"}' },
      { type: "tool_call_delta", toolCallId: "two", argsJson: '{"word":"second"}' },
    ]);
  });

  it("rejects a user-role stream before the first tool", async () => {
    reply({ messageStart: { role: "user" } }, ...call("one"), toolStop, metadata);
    const stream = createProvider(config).stream(params)[Symbol.asyncIterator]();
    await expect(stream.next()).rejects.toThrow(/Bedrock/);
  });

  it.each<[string, ConverseStreamOutput[]]>([
    ["invalid interleaved tool", [...call("one").slice(0, 2), ...call("two", 1, "{}"), end(), toolStop, metadata]],
    ["unclosed first tool", [...call("one").slice(0, 2), ...call("two", 1), toolStop, metadata]],
    ["reused index", [...call("one"), ...call("two"), toolStop, metadata]],
    ["delta after close", [...call("one"), call("one")[1]!, toolStop, metadata]],
    ["second message start", [{ messageStart: { role: "user" } }, ...call("one"), toolStop, metadata]],
    ["bad JSON", [...call("one"), ...call("two", 1, "{"), toolStop, metadata]],
    ["invalid shape", [...call("one", 0, "[]"), toolStop, metadata]],
    ["missing argument", [...call("one", 0, "{}"), toolStop, metadata]],
    ["unknown tool", [...call("one", 0, "{}", "other"), toolStop, metadata]],
    ["duplicate ID", [...call("one"), ...call("one", 1), toolStop, metadata]],
    ["mismatched stop", [...call("one"), done, metadata]],
    ["unexpected EOF", [...call("one"), toolStop]],
    ["missing block stop", [text(), done, metadata]],
    ["empty answer", [done, metadata]],
    ["late exception", [...call("one"), toolStop, metadata, { throttlingException: { message: "private" } } as ConverseStreamOutput]],
  ])("rejects %s before handing any calls to the agent", async (_label, events) => {
    const emitted: StreamEvent[] = [];
    async function* input() { yield start; yield* events; }
    async function run() { for await (const event of readBedrockStream(input(), params)) emitted.push(event); }
    await expect(run()).rejects.toThrow(/Bedrock/);
    expect(emitted.some(event => event.type.startsWith("tool_call") || event.type === "message_end")).toBe(false);
  });
});
