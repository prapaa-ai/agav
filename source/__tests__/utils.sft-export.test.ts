import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildOpenAISftRecord,
  describeMissingReasoning,
  extractMessageReasoning,
  formatOpenAISftJsonl,
  writeSftJsonlFile,
} from "../utils/sft-export.js";
import type { ContentBlock, Message, ToolSchema } from "../providers/types.js";
import { MAX_STEPS_PROMPT } from "../agent/internal-prompts.js";

const SAMPLE_TOOLS: ToolSchema[] = [
  {
    name: "read_file",
    description: "Read a file from disk",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    destructive: false,
  },
  {
    name: "run_command",
    description: "Run a shell command",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
    destructive: true,
  },
];

describe("extractMessageReasoning", () => {
  it("prefers message.reasoning without double-counting Claude thinking blocks", () => {
    const msg: Message = {
      role: "assistant",
      reasoning: "Full captured reasoning",
      content: [
        { type: "thinking", thinking: "Full captured reasoning", signature: "sig" },
        { type: "text", text: "Answer" },
      ],
    };
    expect(extractMessageReasoning(msg)).toBe("Full captured reasoning");
  });

  it("falls back to legacy Claude thinking blocks and skips redacted_thinking", () => {
    const msg: Message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Part 1. ", signature: "s1" },
        { type: "redacted_thinking", data: "encrypted-base64" },
        { type: "thinking", thinking: "Part 2.", signature: "s2" },
        { type: "text", text: "Answer" },
      ],
    };
    expect(extractMessageReasoning(msg)).toBe("Part 1. Part 2.");
  });

  it("falls back to legacy Gemini geminiRawTurnParts thought parts", () => {
    const msg: Message = {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          toolCallId: "gemini_call_0",
          toolName: "read_file",
          toolInput: { path: "a.ts" },
          providerMetadata: {
            geminiRawTurnParts: [
              { text: "Inspecting ", thought: true },
              { text: "the file.", thought: true },
              { text: "Visible text" },
              { functionCall: { name: "read_file", args: { path: "a.ts" } } },
            ],
          },
        },
      ],
    };
    expect(extractMessageReasoning(msg)).toBe("Inspecting the file.");
  });
});

describe("buildOpenAISftRecord", () => {
  it("exports multi-turn tool-calling conversations with system prompt, tools, and reasoning_content", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Check a.ts and run tests" }] },
      {
        role: "assistant",
        reasoning: "First inspect a.ts and run tests in parallel.",
        content: [
          { type: "tool_use", toolCallId: "call_1", toolName: "read_file", toolInput: { path: "a.ts" } },
          { type: "tool_use", toolCallId: "call_2", toolName: "run_command", toolInput: { command: "pnpm test" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: "call_1", toolResult: "export const x = 1;", isError: false },
          { type: "tool_result", toolCallId: "call_2", toolResult: "All passed", isError: false },
        ],
      },
      {
        role: "assistant",
        reasoning: "Both succeeded, ready to summarize.",
        content: [{ type: "text", text: "Everything looks good." }],
      },
    ];

    const { record, omissions } = buildOpenAISftRecord(messages, {
      systemPrompt: "You are Agav.",
      tools: SAMPLE_TOOLS,
    });

    expect(omissions).toEqual({ imagePayloads: 0 });
    expect(record).toEqual({
      messages: [
        { role: "system", content: "You are Agav." },
        { role: "user", content: "Check a.ts and run tests" },
        {
          role: "assistant",
          reasoning_content: "First inspect a.ts and run tests in parallel.",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
            { id: "call_2", type: "function", function: { name: "run_command", arguments: '{"command":"pnpm test"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", name: "read_file", content: "export const x = 1;" },
        { role: "tool", tool_call_id: "call_2", name: "run_command", content: "All passed" },
        {
          role: "assistant",
          reasoning_content: "Both succeeded, ready to summarize.",
          content: "Everything looks good.",
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a file from disk",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "run_command",
            description: "Run a shell command",
            parameters: {
              type: "object",
              properties: { command: { type: "string" } },
              required: ["command"],
            },
          },
        },
      ],
    });
  });

  it("preserves assistant text alongside tool_calls when both exist", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Read it" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading the file now." },
          { type: "tool_use", toolCallId: "c1", toolName: "read_file", toolInput: { path: "b.ts" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", toolCallId: "c1", toolResult: "ok" }] },
    ];
    const { record } = buildOpenAISftRecord(messages);
    expect(record?.messages[1]).toEqual({
      role: "assistant",
      content: "Reading the file now.",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } }],
    });
  });

  it("drops unanswered dangling tool_calls and orphaned tool_results", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "tool_result", toolCallId: "orphan_id", toolResult: "stale" }] },
      { role: "user", content: [{ type: "text", text: "Start" }] },
      {
        role: "assistant",
        reasoning: "About to call a tool that gets cancelled",
        content: [
          { type: "tool_use", toolCallId: "unanswered", toolName: "run_command", toolInput: { command: "sleep 99" } },
        ],
      },
    ];
    const { record } = buildOpenAISftRecord(messages);
    expect(record?.messages).toEqual([
      { role: "user", content: "Start" },
      { role: "assistant", reasoning_content: "About to call a tool that gets cancelled", content: "" },
    ]);
  });

  it("filters internal user prompts and inherited messages in branch-only mode", () => {
    const messages: Message[] = [
      { role: "user", inherited: true, content: [{ type: "text", text: "Old parent msg" }] },
      { role: "user", internal: true, content: [{ type: "text", text: "Agent steer" }] },
      { role: "user", content: [{ type: "text", text: MAX_STEPS_PROMPT }] },
      { role: "user", content: [{ type: "text", text: "New branch prompt" }] },
      { role: "assistant", content: [{ type: "text", text: "Branch answer" }] },
    ];
    const { record } = buildOpenAISftRecord(messages, { branchOnly: true });
    expect(record?.messages).toEqual([
      { role: "user", content: "New branch prompt" },
      { role: "assistant", content: "Branch answer" },
    ]);
  });

  it("redacts secrets and home paths across all fields and omits images when sanitized", () => {
    const secret = "sk-abcdefgh123456789";
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: `Inspect /home/ann/project with ${secret}` },
          { type: "image", imageData: "aW1hZ2U=", imageMediaType: "image/png" },
        ],
      },
      {
        role: "assistant",
        reasoning: `Token is ${secret} in /home/ann/.env`,
        content: [
          { type: "tool_use", toolCallId: "c1", toolName: "read_file", toolInput: { path: "/home/ann/.env", apiKey: "my-secret" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "c1",
            toolResult: `OPENAI_API_KEY=${secret}`,
            toolResultContent: [
              { type: "text", text: `OPENAI_API_KEY=${secret}` },
              { type: "image", imageData: "cHJldmlldw==", imageMediaType: "image/jpeg" },
            ],
          },
        ],
      },
    ];

    const unsanitized = buildOpenAISftRecord(messages);
    expect(unsanitized.omissions.imagePayloads).toBe(0);
    expect(Array.isArray(unsanitized.record?.messages[0]?.content)).toBe(true);
    expect(unsanitized.record?.messages.some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((p) => p.type === "image_url" && p.image_url.url.includes("cHJldmlldw==")))).toBe(true);

    const sanitized = buildOpenAISftRecord(messages, {
      systemPrompt: `Working in /home/ann/project with ${secret}`,
      tools: [{ name: "read_file", description: "Reads /home/ann/files", inputSchema: { type: "object" } }],
      sanitize: true,
      homeDir: "/home/ann",
      platform: "linux",
    });

    expect(sanitized.omissions.imagePayloads).toBe(2);
    const serialized = JSON.stringify(sanitized.record);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("my-secret");
    expect(serialized).not.toContain("/home/ann");
    expect(serialized).not.toContain("aW1hZ2U=");
    expect(serialized).not.toContain("cHJldmlldw==");
    expect(sanitized.record?.messages[2]).toMatchObject({
      role: "assistant",
      reasoning_content: "Token is ***REDACTED*** in ~/.env",
    });
  });

  it("reports reasoning coverage and explains exports without traces", () => {
    const withTrace = buildOpenAISftRecord([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", reasoning: "Greeting", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Anything else?" }] },
    ]);
    expect(withTrace.reasoning).toEqual({ assistantTurns: 2, withReasoning: 1, hidden: 0 });
    expect(describeMissingReasoning(withTrace.reasoning)).toBeUndefined();

    const hidden = buildOpenAISftRecord([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Bye" }] },
    ]);
    expect(hidden.reasoning).toEqual({ assistantTurns: 2, withReasoning: 0, hidden: 1 });
    expect(describeMissingReasoning(hidden.reasoning)).toBe(
      "No reasoning traces: reasoning_content is missing from all 2 assistant turns. 1 had reasoning the provider hid (signature-only thinking), so no text was saved.",
    );

    const none = buildOpenAISftRecord([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "Hello" }] },
    ]);
    expect(describeMissingReasoning(none.reasoning)).toBe(
      "No reasoning traces: reasoning_content is missing from the only assistant turn. The model returned no reasoning text, or the session was recorded before reasoning capture.",
    );

    expect(describeMissingReasoning(buildOpenAISftRecord([]).reasoning)).toBeUndefined();
  });

  it("returns null record when no conversational messages remain", () => {
    expect(buildOpenAISftRecord([], { systemPrompt: "System only", tools: SAMPLE_TOOLS }).record).toBeNull();
    expect(buildOpenAISftRecord([{ role: "user", internal: true, content: [{ type: "text", text: "x" }] }]).record).toBeNull();
  });
});

describe("SFT tool cycles and trainable targets", () => {
  const user = (...content: ContentBlock[]): Message => ({ role: "user", content });
  const assistant = (...content: ContentBlock[]): Message => ({ role: "assistant", content });
  const text = (text: string): ContentBlock => ({ type: "text", text });
  const call = (toolCallId: string, toolName: string): ContentBlock => ({ type: "tool_use", toolCallId, toolName });
  const result = (toolCallId: string, toolResult: string): ContentBlock => ({ type: "tool_result", toolCallId, toolResult });

  it.each(["distillation", "openai"] as const)("pairs only within the originating cycle in %s", (format) => {
    const id = "call_read_file_0";
    const messages = [
      user(text("start")), assistant(call(id, "cancelled")),
      assistant(call(id, "first"), call("other", "parallel")), user(result("other", "A")),
      user(result(id, "B"), result(id, "duplicate")),
      assistant(call(id, "second")), user(result(id, "C")),
      assistant(call(id, "interrupted")), user(text("new request")), user(result(id, "too late")),
      assistant(text("done")),
    ];
    const { record } = buildOpenAISftRecord(messages, { format });
    const emitted = record!.messages;
    expect(emitted.map(m => m.role)).toEqual(["user", "assistant", "tool", "tool", "assistant", "tool", "user", "assistant"]);
    const calls = emitted.flatMap(m => m.role === "assistant" ? m.tool_calls ?? [] : []);
    expect(calls.map(c => c.function.name)).toEqual(["first", "parallel", "second"]);
    expect(new Set(calls.map(c => c.id)).size).toBe(3);
    expect(emitted.filter(m => m.role === "tool").map(m => [m.tool_call_id, m.content])).toEqual([
      [calls[1].id, "A"], [calls[0].id, "B"], [calls[2].id, "C"],
    ]);
  });

  it("consumes duplicate IDs in a parallel batch by occurrence, even with shared input blocks", () => {
    const repeated = call("id", "lookup");
    const reply = result("id", "ok");
    const { record } = buildOpenAISftRecord([
      user(text("start")), assistant(repeated, repeated, repeated), user(reply, reply), assistant(repeated),
    ]);
    const calls = record!.messages.flatMap(m => m.role === "assistant" ? m.tool_calls ?? [] : []);
    expect(calls).toHaveLength(2);
    expect(calls[0].id).not.toBe(calls[1].id);
    expect(record!.messages.filter(m => m.role === "tool").map(m => m.tool_call_id)).toEqual(calls.map(c => c.id));
  });

  it.each(["distillation", "openai"] as const)("skips prompts with no usable assistant target in %s", (format) => {
    for (const suffix of [[], [assistant(text("  "))], [assistant(call("lost", "lookup"))], [user(result("lost", "stale"))]]) {
      expect(buildOpenAISftRecord([user(text("hi")), ...suffix], { format, systemPrompt: "sys" }).record).toBeNull();
    }
  });

  it("keeps reasoning-only targets and trailing context only for distillation", () => {
    const prompt = user(text("hi"));
    const thought = { ...assistant(), reasoning: "thinking" };
    const messages = [prompt, thought, user(text("pending"))];
    const legacy = buildOpenAISftRecord(messages);
    expect(legacy).toEqual(buildOpenAISftRecord(messages, { format: "distillation" }));
    expect(legacy.record!.messages).toEqual([
      { role: "user", content: "hi" }, { role: "assistant", reasoning_content: "thinking", content: "" },
      { role: "user", content: "pending" },
    ]);
    expect(legacy.reasoning).toEqual({ assistantTurns: 1, withReasoning: 1, hidden: 0 });
    expect(buildOpenAISftRecord(messages, { format: "openai" }).record).toBeNull();
  });

  it("ends strict records on observed text or a matched function-call target (never fabricated text)", () => {
    const callMessage = { ...assistant(call("c", "read_file")), reasoning: "private" };
    const cycle = [user(text("read")), callMessage, user(result("c", "ok"))];
    const target = { role: "assistant", tool_calls: [{ id: "c", type: "function", function: { name: "read_file", arguments: "{}" } }] };
    const options = { format: "openai" as const, tools: SAMPLE_TOOLS };
    const prompt = { role: "user", content: "read" };
    expect(buildOpenAISftRecord(cycle, options).record!.messages).toEqual([prompt, target]);
    expect(buildOpenAISftRecord([
      ...cycle, { ...assistant(text("answer")), reasoning: "private" }, user(text("pending")), { ...assistant(), reasoning: "private" },
    ], options).record!.messages).toEqual([
      prompt, target, { role: "tool", tool_call_id: "c", content: "ok" }, { role: "assistant", content: "answer" },
    ]);
  });

  it("reserves literal IDs and schema names that look like generated aliases", () => {
    const exportPair = (names: string[], ids: string[]) => buildOpenAISftRecord([
      user(text("hi")), assistant(...names.map((name, i) => call(ids[i], name))),
      user(...ids.map(id => result(id, "ok"))), assistant(text("done")),
    ], { format: "openai", tools: names.map(name => ({ ...SAMPLE_TOOLS[0], name })) }).record!;
    const invalidName = "tool.with.dots";
    const invalidId = "id/with/slashes";
    const first = exportPair([invalidName], [invalidId]);
    const aliasName = first.tools![0].function.name;
    const aliasId = first.messages.flatMap(m => m.role === "assistant" ? m.tool_calls ?? [] : [])[0].id;
    expect(aliasName).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(aliasId).toMatch(/^[a-zA-Z0-9_-]{1,40}$/);

    const colliding = exportPair([invalidName, aliasName], [invalidId, aliasId]);
    const [a, b] = colliding.messages.flatMap(m => m.role === "assistant" ? m.tool_calls ?? [] : []);
    expect(a.id).not.toBe(b.id);
    expect(a.function.name).not.toBe(b.function.name);
    expect([b.id, b.function.name]).toEqual([aliasId, aliasName]);
    expect(colliding.tools!.map(t => t.function.name)).toEqual([a.function.name, b.function.name]);
    expect(colliding.messages.filter(m => m.role === "tool").map(m => m.tool_call_id)).toEqual([a.id, b.id]);
  });

  it.each(["openai", "distillation"] as const)("exports stable, distinct sanitized identifiers in %s", (format) => {
    const names = ["sk-123456789abc", "sk-987654321abc", "/home/ann/tool", "n".repeat(65), "mcp__ghp_private123", "read_file"];
    const ids = ["ghp_123456789abc", "ghp_987654321abc", "/home/ann/id", "i".repeat(65), "call_sk-private123_0", "call_1"];
    const tools = names.map(name => ({ name, description: "tool", inputSchema: { type: "object" } }));
    const options = { format, tools, sanitize: true, homeDir: "/home/ann", platform: "linux" as const };
    const messages = [user(text("start")), assistant(...names.map((n, i) => call(ids[i], n))),
      user(...ids.map((id, i) => result(id, String(i)))), assistant(text("end"))];
    const { record } = buildOpenAISftRecord(messages, options);
    expect(record).toEqual(buildOpenAISftRecord(structuredClone(messages), options).record);
    const calls = record!.messages.flatMap(m => m.role === "assistant" ? m.tool_calls ?? [] : []);
    const exportedNames = calls.map(c => c.function.name);
    const exportedIds = calls.map(c => c.id);
    expect(record!.tools!.map(t => t.function.name)).toEqual(exportedNames);
    expect(new Set(exportedNames).size).toBe(names.length);
    expect(new Set(exportedIds).size).toBe(ids.length);
    for (const identifier of [...exportedNames, ...exportedIds]) expect(identifier).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    for (const raw of [...names.slice(0, -1), ...ids.slice(0, -1)]) expect(JSON.stringify(record)).not.toContain(raw);
    expect(exportedNames.at(-1)).toBe("read_file");
    expect(exportedIds.at(-1)).toBe("call_1");
    expect(record!.messages.filter(m => m.role === "tool")).toEqual(calls.map((c, i) => ({
      role: "tool", tool_call_id: c.id, content: String(i), ...(format === "distillation" ? { name: c.function.name } : {}),
    })));
  });
});

describe("formatOpenAISftJsonl & writeSftJsonlFile", () => {
  it("formats strict single-line JSONL and escapes Unicode line separators", () => {
    const jsonl = formatOpenAISftJsonl([
      { messages: [{ role: "user", content: "line1\nline2\u2028sep\u2029para" }] },
      { messages: [{ role: "user", content: "second" }] },
    ]);
    const lines = jsonl.split("\n");
    expect(lines.at(-1)).toBe("");
    expect(lines.slice(0, -1)).toHaveLength(2);
    expect(lines[0]).not.toContain("\u2028");
    expect(lines[0]).not.toContain("\u2029");
    expect(JSON.parse(lines[0]!).messages[0].content).toBe("line1\nline2\u2028sep\u2029para");
    expect(JSON.parse(lines[1]!).messages[0].content).toBe("second");
  });

  it("writes JSONL atomically with private file permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agav-sft-test-"));
    try {
      const target = join(dir, "train.jsonl");
      const content = formatOpenAISftJsonl([{ messages: [{ role: "user", content: "hi" }] }]);
      await writeSftJsonlFile(target, content);
      expect(await readFile(target, "utf8")).toBe(content);
      if (process.platform !== "win32") {
        expect((await stat(target)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
