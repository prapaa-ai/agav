import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiProvider } from "../providers/gemini.js";
import { VertexAIAuth, VertexAIProvider } from "../providers/vertex-ai.js";
import {
  addThoughtSignatureSentinels,
  toInteractionInput,
  type InteractionStep,
} from "../providers/gemini-interactions.js";
import type { LLMProvider, Message, StreamEvent, StreamParams } from "../providers/types.js";
import { runAgentLoop } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { ToolRegistry } from "../tools/registry.js";

/** Serialise Interactions SSE events the way the API frames them. */
function sseBody(events: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) {
        const type = (event as { event_type?: string }).event_type ?? "message";
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`));
      }
      controller.enqueue(encoder.encode("event: done\ndata: [DONE]\n\n"));
      controller.close();
    },
  });
}

const ok = (events: unknown[]) => ({ ok: true, status: 200, body: sseBody(events) });

const completed = (status = "completed", usage?: Record<string, number>) => ({
  event_type: "interaction.completed",
  interaction: { id: "int_1", status, ...(usage ? { usage } : {}) },
});

const textTurn = (text: string, usage?: Record<string, number>) => [
  { event_type: "interaction.created", interaction: { id: "int_1", status: "in_progress" } },
  { event_type: "step.start", index: 0, step: { type: "model_output" } },
  { event_type: "step.delta", index: 0, delta: { type: "text", text } },
  { event_type: "step.stop", index: 0 },
  completed("completed", usage),
];

/** A thought, some text, and two calls: one streamed via arguments_delta, one complete at step.start. */
const toolTurn = (label: string) => [
  { event_type: "interaction.created", interaction: { id: `int_${label}`, status: "in_progress" } },
  { event_type: "step.start", index: 0, step: { type: "thought", signature: "", summary: [{ type: "text", text: `plan ${label}` }] } },
  { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: " more" } } },
  { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: `sig-${label}` } },
  { event_type: "step.stop", index: 0 },
  { event_type: "step.start", index: 1, step: { type: "model_output", content: [{ type: "text", text: "Reading" }] } },
  { event_type: "step.delta", index: 1, delta: { type: "text", text: " files" } },
  { event_type: "step.stop", index: 1 },
  { event_type: "step.start", index: 2, step: { type: "function_call", id: `fc_${label}_1`, name: "read_file", arguments: {} } },
  { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '{"path":' } },
  { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: `"${label}.ts"}` } },
  { event_type: "step.stop", index: 2 },
  { event_type: "step.start", index: 3, step: { type: "function_call", id: `fc_${label}_2`, name: "read_file", arguments: { path: "b.ts" } } },
  { event_type: "step.stop", index: 3 },
  completed("requires_action", { total_input_tokens: 100, total_cached_tokens: 80, total_output_tokens: 10, total_thought_tokens: 5 }),
];

const expectedToolSteps = (label: string): InteractionStep[] => [
  { type: "thought", signature: `sig-${label}`, summary: [{ type: "text", text: `plan ${label} more` }] },
  { type: "model_output", content: [{ type: "text", text: "Reading files" }] },
  { type: "function_call", id: `fc_${label}_1`, name: "read_file", arguments: { path: `${label}.ts` } },
  { type: "function_call", id: `fc_${label}_2`, name: "read_file", arguments: { path: "b.ts" } },
];

interface Captured { url: string; headers: Record<string, string>; body: any }

function stubFetch(responses: Array<() => unknown>): Captured[] {
  const requests: Captured[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    requests.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${url}`);
    return next();
  }));
  return requests;
}

async function collect(provider: LLMProvider, params: StreamParams): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.stream(params)) events.push(event);
  return events;
}

const userTurn = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GeminiProvider Interactions API", () => {
  it("sends a stateless Interactions request for Gemini 3+ models", async () => {
    const requests = stubFetch([() => ok(textTurn("hi"))]);
    await collect(new GeminiProvider("test-key"), {
      model: "gemini-4-neon",
      effort: "max",
      maxTokens: 2048,
      systemPrompt: "My system prompt",
      messages: [{ role: "user", content: [
        { type: "text", text: "describe" },
        { type: "image", imageData: "AAAA", imageMediaType: "image/jpeg" },
      ] }],
      tools: [{
        name: "read_file",
        description: "Read a file",
        inputSchema: { type: "object", additionalProperties: false, properties: { path: { type: "string", anyOf: [] } } },
      }],
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    // The key travels in a header, never in the URL.
    expect(requests[0]!.headers["x-goog-api-key"]).toBe("test-key");
    expect(requests[0]!.body).toEqual({
      model: "gemini-4-neon",
      system_instruction: "My system prompt",
      tools: [{
        type: "function",
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      }],
      input: [{ type: "user_input", content: [
        { type: "text", text: "describe" },
        { type: "image", mime_type: "image/jpeg", data: "AAAA" },
      ] }],
      generation_config: { max_output_tokens: 2048, thinking_summaries: "auto", thinking_level: "xhigh" },
      store: false,
      stream: true,
    });
  });

  it.each([
    ["gemini-4-carbon", "high", { thinking_level: "high" }],
    ["gemini-4-carbon", "minimal", { thinking_level: "low" }],
    ["gemini-4-carbon", undefined, {}],
    ["gemini-3-pro-preview", "medium", { thinking_level: "high" }],
    ["gemini-3.1-flash-lite-image", "low", { thinking_level: "minimal" }],
    ["gemini-3.6-flash", "minimal", { thinking_level: "minimal" }],
  ] as const)("maps %s effort %s to generation_config without prompt steering", async (model, effort, level) => {
    const requests = stubFetch([() => ok(textTurn("ok"))]);
    await collect(new GeminiProvider("test-key"), { model, effort, systemPrompt: "My system prompt", messages: [userTurn("hi")] });
    expect(requests[0]!.body.generation_config).toEqual({ max_output_tokens: 16384, thinking_summaries: "auto", ...level });
    expect(requests[0]!.body.system_instruction).toBe("My system prompt");
  });

  it("streams thoughts, text, tool calls and usage, then publishes replay state", async () => {
    stubFetch([() => ok(toolTurn("a"))]);
    const events = await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: [userTurn("read")] });

    expect(events).toEqual([
      { type: "message_start" },
      { type: "thinking_delta", text: "plan a" },
      { type: "thinking_delta", text: " more" },
      { type: "text_delta", text: "Reading" },
      { type: "text_delta", text: " files" },
      { type: "tool_call_start", toolCallId: "gemini_call_0", toolName: "read_file" },
      { type: "tool_call_delta", toolCallId: "gemini_call_0", argsJson: '{"path":' },
      { type: "tool_call_delta", toolCallId: "gemini_call_0", argsJson: '"a.ts"}' },
      { type: "tool_call_end", toolCallId: "gemini_call_0" },
      { type: "tool_call_start", toolCallId: "gemini_call_1", toolName: "read_file" },
      { type: "tool_call_delta", toolCallId: "gemini_call_1", argsJson: '{"path":"b.ts"}' },
      { type: "tool_call_end", toolCallId: "gemini_call_1" },
      // Thinking is billed as output; cached tokens are part of the prompt.
      { type: "usage", inputTokens: 100, outputTokens: 15, cacheReadTokens: 80 },
      { type: "message_end", stopReason: "end_turn" },
      {
        type: "tool_call_delta", toolCallId: "gemini_call_0", argsJson: "",
        providerMetadata: { geminiInteractionSteps: expectedToolSteps("a"), geminiInteractionCallId: "fc_a_1" },
      },
      { type: "tool_call_delta", toolCallId: "gemini_call_1", argsJson: "", providerMetadata: { geminiInteractionCallId: "fc_a_2" } },
    ]);
  });

  it("replays signed steps verbatim through the agent loop, persistence and a fresh provider", async () => {
    const requests = stubFetch([() => ok(toolTurn("a")), () => ok(textTurn("done"))]);
    const conversation = new ConversationState();
    conversation.addUserMessage("read files");
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      schema: { name: "read_file", description: "Read", inputSchema: { type: "object" } },
      execute: async (input: any) => ({ output: `contents of ${input.path}`, isError: false }),
    });
    const events = [];
    for await (const event of runAgentLoop({
      provider: new GeminiProvider("test-key"), conversation, toolRegistry, model: "gemini-3.8-flash",
      iterationsBudget: { remaining: 5, total: 5 },
    })) events.push(event);

    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(requests).toHaveLength(2);
    const expectedInput = [
      { type: "user_input", content: [{ type: "text", text: "read files" }] },
      ...expectedToolSteps("a"),
      { type: "function_result", call_id: "fc_a_1", name: "read_file", result: [{ type: "text", text: "contents of a.ts" }] },
      { type: "function_result", call_id: "fc_a_2", name: "read_file", result: [{ type: "text", text: "contents of b.ts" }] },
    ];
    expect(requests[1]!.body.input).toEqual(expectedInput);

    const toolBlocks = conversation.getMessages()[1]!.content.filter((block) => block.type === "tool_use");
    expect(toolBlocks.map((block) => block.toolInput)).toEqual([{ path: "a.ts" }, { path: "b.ts" }]);
    expect(toolBlocks[0]!.providerMetadata).toEqual({ geminiInteractionSteps: expectedToolSteps("a"), geminiInteractionCallId: "fc_a_1" });

    // A resumed session replays the same request prefix from persisted JSON.
    const resumed: Message[] = JSON.parse(JSON.stringify(conversation.getMessages()));
    const resumedRequests = stubFetch([() => ok(textTurn("again"))]);
    await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: resumed });
    expect(resumedRequests[0]!.body.input.slice(0, expectedInput.length)).toEqual(expectedInput);
  });

  it("keeps the request prefix append-only and mints ids unique across turns and sessions", async () => {
    const provider = new GeminiProvider("test-key");
    const messages: Message[] = [];
    const bodies: any[] = [];
    const ids: string[] = [];
    for (const label of ["a", "b", "c"]) {
      messages.push(userTurn(`question ${label}`));
      bodies.push(...stubFetch([() => ok(toolTurn(label))]).map((request) => request.body));
      const events = await collect(provider, { model: "gemini-3.8-flash", messages });
      const blocks = new Map<string, any>();
      for (const event of events) {
        if (event.type === "tool_call_start") {
          blocks.set(event.toolCallId, { type: "tool_use", toolCallId: event.toolCallId, toolName: event.toolName, args: "" });
          ids.push(event.toolCallId);
        }
        if (event.type === "tool_call_delta") {
          const block = blocks.get(event.toolCallId);
          block.args += event.argsJson;
          if (event.providerMetadata) block.providerMetadata = { ...block.providerMetadata, ...event.providerMetadata };
        }
      }
      const toolUses = [...blocks.values()].map(({ args, ...block }) => ({ ...block, toolInput: JSON.parse(args) }));
      messages.push({ role: "assistant", content: [{ type: "text", text: "Reading files" }, ...toolUses] });
      messages.push({ role: "user", content: toolUses.map((block) => ({ type: "tool_result", toolCallId: block.toolCallId, toolResult: "ok" })) });
    }
    bodies.push(...stubFetch([() => ok(textTurn("done"))]).map((request) => request.body));
    await collect(provider, { model: "gemini-3.8-flash", messages });

    expect(ids).toEqual(["gemini_call_0", "gemini_call_1", "gemini_call_2", "gemini_call_3", "gemini_call_4", "gemini_call_5"]);
    const serialise = (body: any) => [
      JSON.stringify(body.system_instruction ?? null), JSON.stringify(body.tools ?? null), ...body.input.map((step: unknown) => JSON.stringify(step)),
    ];
    for (let i = 1; i < bodies.length; i++) {
      const previous = serialise(bodies[i - 1]);
      expect(serialise(bodies[i]).slice(0, previous.length)).toEqual(previous);
    }

    // A fresh process continuing this history mints above the replayed ids.
    stubFetch([() => ok(toolTurn("d"))]);
    const resumedIds = (await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: JSON.parse(JSON.stringify(messages)) }))
      .filter((event) => event.type === "tool_call_start").map((event) => (event as { toolCallId: string }).toolCallId);
    expect(resumedIds).toEqual(["gemini_call_6", "gemini_call_7"]);
  });

  it("sends tool result images and errors natively", async () => {
    const requests = stubFetch([() => ok(textTurn("seen"))]);
    await collect(new GeminiProvider("test-key"), {
      model: "gemini-3.8-flash",
      messages: [
        userTurn("look"),
        { role: "assistant", content: [{ type: "tool_use", toolCallId: "gemini_call_0", toolName: "view_image", toolInput: { path: "x.png" } }] },
        { role: "user", content: [
          {
            type: "tool_result", toolCallId: "gemini_call_0", toolResult: "Image preview", isError: true,
            toolResultContent: [{ type: "image", imageData: "IMG", imageMediaType: "image/png" }],
          },
          { type: "text", text: "and steer here" },
        ] },
      ],
    });
    expect(requests[0]!.body.input.slice(1)).toEqual([
      { type: "function_call", id: "gemini_call_0", name: "view_image", arguments: { path: "x.png" } },
      {
        type: "function_result", call_id: "gemini_call_0", name: "view_image", is_error: true,
        result: [{ type: "text", text: "Image preview" }, { type: "image", mime_type: "image/png", data: "IMG" }],
      },
      { type: "user_input", content: [{ type: "text", text: "and steer here" }] },
    ]);
  });

  it("retries once with a compatibility sentinel when an unsigned synthetic call is rejected", async () => {
    const requests = stubFetch([
      () => ({ ok: false, status: 400, text: async () => "Function call is missing a thought_signature" }),
      () => ok(textTurn("parent done")),
    ]);
    const conversation = new ConversationState();
    conversation.addUserMessage("/demo exact args");
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      schema: { name: "activate_skill", description: "Skill", inputSchema: { type: "object" } },
      execute: async () => ({ output: "skill done", isError: false }),
    });
    const events = [];
    for await (const event of runAgentLoop({
      provider: new GeminiProvider("test-key"), conversation, toolRegistry, model: "gemini-3.5-flash",
      initialToolCall: { name: "activate_skill", input: { name: "Demo", arguments: "exact args" } },
      iterationsBudget: { remaining: 5, total: 5 },
    })) events.push(event);

    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events).toContainEqual({ type: "assistant_message_complete", text: "parent done" });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body.input.map((step: InteractionStep) => step.type)).toEqual(["user_input", "function_call", "function_result"]);
    expect(requests[1]!.body.input[1]).toEqual({ type: "thought", signature: "skip_thought_signature_validator" });
    expect(requests[1]!.body.input[2]).toMatchObject({ type: "function_call", name: "activate_skill" });
    expect(conversation.getMessages()[1]!.content[0]!.providerMetadata).toBeUndefined();
  });

  it("surfaces other client errors without retrying", async () => {
    const requests = stubFetch([() => ({ ok: false, status: 400, text: async () => "Invalid argument" })]);
    await expect(collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: [userTurn("hi")] }))
      .rejects.toThrow("Gemini API error 400: Invalid argument");
    expect(requests).toHaveLength(1);
  });

  it("falls back to streamGenerateContent for models Interactions does not serve, and remembers it", async () => {
    const legacy = () => ok([{ candidates: [{ content: { parts: [{ text: "legacy" }] }, finishReason: "STOP" }] }]);
    const requests = stubFetch([
      () => ({ ok: false, status: 404, text: async () => "model not found" }),
      legacy,
      legacy,
    ]);
    const provider = new GeminiProvider("test-key");
    const events = await collect(provider, { model: "gemini-3-pro-preview", messages: [userTurn("hi")] });
    await collect(provider, { model: "gemini-3-pro-preview", messages: [userTurn("again")] });

    expect(events).toEqual([
      { type: "message_start" },
      { type: "text_delta", text: "legacy" },
      { type: "message_end", stopReason: "end_turn" },
    ]);
    expect(requests.map((request) => request.url.replace(/\?.*/, ""))).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:streamGenerateContent",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:streamGenerateContent",
    ]);
  });

  it.each([
    ["gemini-2.5-pro", undefined],
    ["gemini-3.8-flash", "generate-content"],
  ])("keeps %s on streamGenerateContent (AGAV_GEMINI_API=%s)", async (model, override) => {
    if (override) vi.stubEnv("AGAV_GEMINI_API", override);
    const requests = stubFetch([() => ok([])]);
    await collect(new GeminiProvider("test-key"), { model, messages: [userTurn("hi")] });
    expect(requests[0]!.url).toContain(`/models/${model}:streamGenerateContent`);
  });

  it.each([
    ["incomplete", { type: "message_end", stopReason: "max_tokens" }],
    ["failed", { type: "error", error: new Error("Gemini API error: interaction failed") }],
    ["cancelled", { type: "error", error: new Error("Gemini API error: interaction cancelled") }],
  ] as const)("maps a %s interaction to %o", async (status, expected) => {
    stubFetch([() => ok([completed(status)])]);
    const events = await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: [userTurn("hi")] });
    expect(events.at(-1)).toEqual(expected);
  });

  it("stops at an in-stream error event", async () => {
    stubFetch([() => ok([
      { event_type: "step.start", index: 0, step: { type: "model_output", content: [{ type: "text", text: "par" }] } },
      { event_type: "error", error: { code: "internal", message: "boom" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "ignored" } },
    ])]);
    const events = await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: [userTurn("hi")] });
    expect(events).toEqual([
      { type: "message_start" },
      { type: "text_delta", text: "par" },
      { type: "error", error: new Error("Gemini API error: boom") },
    ]);
  });

  it("does not double count repeated usage snapshots", async () => {
    const usage = { total_input_tokens: 50, total_output_tokens: 4, total_thought_tokens: 6, total_cached_tokens: 20 };
    stubFetch([() => ok([completed("completed", usage), completed("completed", usage)])]);
    const events = await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: [userTurn("hi")] });
    expect(events.filter((event) => event.type === "usage")).toEqual([
      { type: "usage", inputTokens: 50, outputTokens: 10, cacheReadTokens: 20 },
    ]);
  });

  it("does not retry a thought_signature 400 when every call is already signed", async () => {
    const requests = stubFetch([() => ({ ok: false, status: 400, text: async () => "Invalid thought_signature" })]);
    await expect(collect(new GeminiProvider("test-key"), {
      model: "gemini-3.8-flash",
      messages: [
        userTurn("hi"),
        { role: "assistant", content: [{
          type: "tool_use", toolCallId: "gemini_call_0", toolName: "read_file", toolInput: {},
          providerMetadata: { geminiInteractionSteps: expectedToolSteps("a"), geminiInteractionCallId: "fc_a_1" },
        }] },
        { role: "user", content: [{ type: "tool_result", toolCallId: "gemini_call_0", toolResult: "ok" }] },
      ],
    })).rejects.toThrow("Gemini API error 400: Invalid thought_signature");
    expect(requests).toHaveLength(1);
  });

  it("accepts partial_arguments, typeless thought summaries, unsigned thoughts without empty signature, and call signatures", async () => {
    stubFetch([() => ok([
      { event_type: "step.start", index: 0, step: { type: "thought", summary: [{ text: "step1" }] } },
      { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { text: " step2" } } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { type: "function_call", id: "fc_v1", name: "read_file", arguments: {}, signature: "fc-sig" } },
      { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", partial_arguments: '{"path":' } },
      { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", partial_arguments: '"v.ts"}' } },
      { event_type: "step.stop", index: 1 },
      completed("requires_action"),
    ])]);
    const events = await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: [userTurn("read")] });

    expect(events).toEqual([
      { type: "message_start" },
      { type: "thinking_delta", text: "step1" },
      { type: "thinking_delta", text: " step2" },
      { type: "tool_call_start", toolCallId: "gemini_call_0", toolName: "read_file" },
      { type: "tool_call_delta", toolCallId: "gemini_call_0", argsJson: '{"path":' },
      { type: "tool_call_delta", toolCallId: "gemini_call_0", argsJson: '"v.ts"}' },
      { type: "tool_call_end", toolCallId: "gemini_call_0" },
      { type: "message_end", stopReason: "end_turn" },
      {
        type: "tool_call_delta", toolCallId: "gemini_call_0", argsJson: "",
        providerMetadata: {
          geminiInteractionSteps: [
            { type: "thought", summary: [{ type: "text", text: "step1 step2" }] },
            { type: "function_call", id: "fc_v1", name: "read_file", arguments: { path: "v.ts" }, signature: "fc-sig" },
          ],
          geminiInteractionCallId: "fc_v1",
        },
      },
    ]);
  });

  it("errors on premature EOF before interaction.completed without publishing incomplete replay state", async () => {
    stubFetch([() => ok([
      { event_type: "step.start", index: 0, step: { type: "function_call", id: "fc_1", name: "read_file", arguments: {} } },
      { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"path":' } },
    ])]);
    const events = await collect(new GeminiProvider("test-key"), { model: "gemini-3.8-flash", messages: [userTurn("read")] });
    expect(events).toEqual([
      { type: "message_start" },
      { type: "tool_call_start", toolCallId: "gemini_call_0", toolName: "read_file" },
      { type: "tool_call_delta", toolCallId: "gemini_call_0", argsJson: '{"path":' },
      { type: "error", error: new Error("Gemini API error: stream ended before interaction completed") },
    ]);
  });

  it("isolates overlapping streams on one provider", async () => {
    const pending: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init: any) => {
      const label = JSON.parse(init.body).input[0].content[0].text;
      return new Promise((resolve) => pending.push(() => resolve(ok(toolTurn(label)))));
    }));
    const provider = new GeminiProvider("test-key");
    const turns = ["a", "b"].map((label) => collect(provider, { model: "gemini-3.8-flash", messages: [userTurn(label)] }));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1]!();
    pending[0]!();
    const [a, b] = await Promise.all(turns);
    const stepsOf = (events: StreamEvent[]) => events.flatMap((event) =>
      event.type === "tool_call_delta" && event.providerMetadata?.geminiInteractionSteps ? [event.providerMetadata.geminiInteractionSteps] : []);
    expect(stepsOf(a!)).toEqual([expectedToolSteps("a")]);
    expect(stepsOf(b!)).toEqual([expectedToolSteps("b")]);
    const idsOf = (events: StreamEvent[]) => events.flatMap((event) => event.type === "tool_call_start" ? [event.toolCallId] : []);
    expect(new Set([...idsOf(a!), ...idsOf(b!)]).size).toBe(4);
  });
});

describe("Interactions history conversion", () => {
  it("moves signatures from pre-migration generateContent turns into thought steps", () => {
    const input = toInteractionInput([
      userTurn("q"),
      { role: "assistant", content: [
        { type: "text", text: "Checking" },
        {
          type: "tool_use", toolCallId: "gemini_call_4", toolName: "read_file", toolInput: { path: "x" },
          providerMetadata: { geminiRawTurnParts: [
            { text: "think", thought: true, thought_signature: "thought-sig" },
            { text: "unsigned thought", thought: true },
            { text: "Checking" },
            { functionCall: { name: "read_file", args: { path: "x" } }, thoughtSignature: "call-sig" },
          ] },
        },
      ] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "gemini_call_4", toolResult: "r" }] },
    ]);
    expect(input).toEqual([
      { type: "user_input", content: [{ type: "text", text: "q" }] },
      { type: "thought", signature: "thought-sig", summary: [{ type: "text", text: "think" }] },
      { type: "model_output", content: [{ type: "text", text: "Checking" }] },
      { type: "thought", signature: "call-sig" },
      { type: "function_call", id: "gemini_call_4", name: "read_file", arguments: { path: "x" } },
      { type: "function_result", call_id: "gemini_call_4", name: "read_file", result: [{ type: "text", text: "r" }] },
    ]);
  });

  it("moves per-call Vertex signatures into thought steps and skips orphaned results", () => {
    const input = toInteractionInput([
      { role: "assistant", content: [
        { type: "tool_use", toolCallId: "call_1", toolName: "a", toolInput: {}, providerMetadata: { vertexAIThoughtSignature: "v-sig" } },
        { type: "tool_use", toolCallId: "call_2", toolName: "b", toolInput: { x: 1 } },
      ] },
      { role: "user", content: [
        { type: "tool_result", toolCallId: "call_1", toolResult: "one" },
        { type: "tool_result", toolCallId: "call_2", toolResult: "two" },
        { type: "tool_result", toolCallId: "unknown", toolResult: "orphan" },
      ] },
    ]);
    expect(input).toEqual([
      { type: "thought", signature: "v-sig" },
      { type: "function_call", id: "call_1", name: "a", arguments: {} },
      { type: "function_call", id: "call_2", name: "b", arguments: { x: 1 } },
      { type: "function_result", call_id: "call_1", name: "a", result: [{ type: "text", text: "one" }] },
      { type: "function_result", call_id: "call_2", name: "b", result: [{ type: "text", text: "two" }] },
    ]);
  });

  it("preserves signature-only and signed text generateContent parts during legacy conversion", () => {
    const input = toInteractionInput([
      userTurn("q"),
      { role: "assistant", content: [
        {
          type: "tool_use", toolCallId: "gemini_call_0", toolName: "read_file", toolInput: { path: "x" },
          providerMetadata: { geminiRawTurnParts: [
            { thought: true, thoughtSignature: "empty-thought-sig" },
            { text: "Checking", thoughtSignature: "text-sig" },
            { text: "", thought_signature: "trailing-empty-sig" },
            { functionCall: { name: "read_file", args: { path: "x" } } },
          ] },
        },
      ] },
    ]);
    expect(input).toEqual([
      { type: "user_input", content: [{ type: "text", text: "q" }] },
      { type: "thought", signature: "empty-thought-sig" },
      { type: "model_output", content: [{ type: "text", text: "Checking" }] },
      { type: "thought", signature: "text-sig" },
      { type: "thought", signature: "trailing-empty-sig" },
      { type: "function_call", id: "gemini_call_0", name: "read_file", arguments: { path: "x" } },
    ]);
  });

  it("adds sentinels only to unsigned call groups without mutating the input", () => {
    const input: InteractionStep[] = [
      { type: "user_input", content: [] },
      { type: "thought", signature: "real" },
      { type: "function_call", id: "1", name: "a", arguments: {} },
      { type: "function_result", call_id: "1", result: [] },
      { type: "function_call", id: "2", name: "b", arguments: {} },
      { type: "function_call", id: "3", name: "c", arguments: {} },
      { type: "function_result", call_id: "2", result: [] },
      { type: "function_call", id: "4", name: "d", arguments: {}, signature: "call-sig" },
    ];
    const snapshot = JSON.stringify(input);
    expect(addThoughtSignatureSentinels(input).map((step) => step.type === "thought" ? `thought:${step.signature}` : step.type)).toEqual([
      "user_input", "thought:real", "function_call", "function_result",
      "thought:skip_thought_signature_validator", "function_call", "function_call",
      "function_result", "function_call",
    ]);
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});

describe("VertexAIProvider Interactions API", () => {
  const stubAuth = () => {
    vi.spyOn(VertexAIAuth.prototype, "getProjectId").mockResolvedValue("test-project");
    vi.spyOn(VertexAIAuth.prototype, "getAccessToken").mockResolvedValue("access-token");
  };

  it.each([
    [undefined, "https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/interactions"],
    ["us", "https://aiplatform.us.rep.googleapis.com/v1/projects/test-project/locations/us/interactions"],
    ["eu", "https://aiplatform.eu.rep.googleapis.com/v1/projects/test-project/locations/eu/interactions"],
  ])("sends Gemini 3+ requests to Interactions for location %s", async (location, url) => {
    stubAuth();
    const requests = stubFetch([() => ok(textTurn("hi", { total_input_tokens: 9, total_output_tokens: 2 }))]);
    const events = await collect(new VertexAIProvider("unused", location), {
      model: "vertex/gemini-4-neon", effort: "max", systemPrompt: "system", messages: [userTurn("hi")],
    });
    expect(requests[0]!.url).toBe(url);
    expect(requests[0]!.headers.Authorization).toBe("Bearer access-token");
    expect(requests[0]!.body).toMatchObject({
      model: "gemini-4-neon",
      system_instruction: "system",
      generation_config: { max_output_tokens: 16384, thinking_summaries: "auto", thinking_level: "xhigh" },
      store: false,
      stream: true,
    });
    expect(events).toEqual([
      { type: "message_start" },
      { type: "text_delta", text: "hi" },
      { type: "usage", inputTokens: 9, outputTokens: 2, cacheReadTokens: 0 },
      { type: "message_end", stopReason: "end_turn" },
    ]);
  });

  it.each([
    ["vertex/gemini-3.8-flash", "us-east5"],
    ["vertex/gemini-2.5-pro", undefined],
  ])("keeps %s at location %s on chat/completions", async (model, location) => {
    stubAuth();
    const requests = stubFetch([() => ok([])]);
    await collect(new VertexAIProvider("unused", location), { model, messages: [userTurn("hi")] });
    expect(requests[0]!.url).toMatch(/\/endpoints\/openapi\/chat\/completions$/);
  });

  it("keeps Gemini 3+ on chat/completions when AGAV_GEMINI_API=generate-content", async () => {
    vi.stubEnv("AGAV_GEMINI_API", "generate-content");
    stubAuth();
    const requests = stubFetch([() => ok([])]);
    await collect(new VertexAIProvider("unused"), { model: "vertex/gemini-3.8-flash", messages: [userTurn("hi")] });
    expect(requests[0]!.url).toMatch(/\/chat\/completions$/);
  });

  it("falls back to chat/completions after a 404 and remembers it across model prefix forms", async () => {
    stubAuth();
    const chat = () => ({ ok: true, status: 200, body: new Response('data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n').body });
    const requests = stubFetch([() => ({ ok: false, status: 404, text: async () => "not found" }), chat, chat]);
    const provider = new VertexAIProvider("unused");
    const events = await collect(provider, { model: "vertex/gemini-3-pro-preview", messages: [userTurn("hi")] });
    await collect(provider, { model: "gemini-3-pro-preview", messages: [userTurn("again")] });
    expect(events).toEqual([
      { type: "message_start" },
      { type: "text_delta", text: "x" },
      { type: "message_end", stopReason: "stop" },
    ]);
    expect(requests.map((request) => request.url.split("/").pop())).toEqual(["interactions", "completions", "completions"]);
  });

  it("mints history-unique tool ids and replays server call ids in function results", async () => {
    stubAuth();
    const requests = stubFetch([() => ok(toolTurn("a")), () => ok(textTurn("done"))]);
    const provider = new VertexAIProvider("unused");
    const events = await collect(provider, { model: "vertex/gemini-3.8-flash", messages: [userTurn("read")] });
    const ids = events.flatMap((event) => event.type === "tool_call_start" ? [event.toolCallId] : []);
    expect(ids).toHaveLength(2);
    ids.forEach((id) => expect(id).toMatch(/^vertex_call_[0-9a-f-]{36}$/));

    const metadata = new Map<string, Record<string, unknown>>();
    for (const event of events) {
      if (event.type === "tool_call_delta" && event.providerMetadata) metadata.set(event.toolCallId, event.providerMetadata);
    }
    await collect(provider, {
      model: "vertex/gemini-3.8-flash",
      messages: [
        userTurn("read"),
        { role: "assistant", content: ids.map((id, index) => ({
          type: "tool_use" as const, toolCallId: id, toolName: "read_file",
          toolInput: index === 0 ? { path: "a.ts" } : { path: "b.ts" }, providerMetadata: metadata.get(id),
        })) },
        { role: "user", content: ids.map((id) => ({ type: "tool_result" as const, toolCallId: id, toolResult: "ok" })) },
      ],
    });
    expect(requests[1]!.body.input.slice(1)).toEqual([
      ...expectedToolSteps("a"),
      { type: "function_result", call_id: "fc_a_1", name: "read_file", result: [{ type: "text", text: "ok" }] },
      { type: "function_result", call_id: "fc_a_2", name: "read_file", result: [{ type: "text", text: "ok" }] },
    ]);
  });

  it("keeps the Vertex error format for rejected requests", async () => {
    stubAuth();
    stubFetch([() => ({ ok: false, status: 429, text: async () => "quota" })]);
    await expect(collect(new VertexAIProvider("unused"), { model: "vertex/gemini-3.8-flash", messages: [userTurn("hi")] }))
      .rejects.toThrow("Vertex AI API error 429: quota");
  });

  it("retries a missing-signature rejection once with sentinels", async () => {
    stubAuth();
    const requests = stubFetch([
      () => ({ ok: false, status: 400, text: async () => '{"error":{"message":"missing a thought_signature"}}' }),
      () => ok(textTurn("done")),
    ]);
    await collect(new VertexAIProvider("unused"), {
      model: "vertex/gemini-3.8-flash",
      messages: [
        { role: "assistant", content: [{ type: "tool_use", toolCallId: "old", toolName: "overview", toolInput: {} }] },
        { role: "user", content: [{ type: "tool_result", toolCallId: "old", toolResult: "result" }] },
      ],
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.body.input[0]).toEqual({ type: "thought", signature: "skip_thought_signature_validator" });
  });

  it("does not retry a thought_signature 400 on Vertex when no sentinels are needed", async () => {
    stubAuth();
    const requests = stubFetch([
      () => ({ ok: false, status: 400, text: async () => '{"error":{"message":"invalid thought_signature"}}' }),
    ]);
    await expect(collect(new VertexAIProvider("unused"), {
      model: "vertex/gemini-3.8-flash",
      messages: [userTurn("hi")],
    })).rejects.toThrow("Vertex AI API error 400");
    expect(requests).toHaveLength(1);
  });
});
