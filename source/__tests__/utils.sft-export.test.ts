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
import type { Message, ToolSchema } from "../providers/types.js";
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
