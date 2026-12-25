import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop, MAX_FEEDBACK_LENGTH, countGraphemes, TOOL_OUTPUT_THROTTLE_MS } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { ConfirmationQueue } from "../agent/confirmation-queue.js";
import { ToolRegistry } from "../tools/registry.js";
import { updatePlanTool } from "../tools/plan.js";
import { loadPlan, savePlan } from "../agent/planner.js";
import { getProjectFileIndex } from "../utils/project-files.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import type { ToolDefinition } from "../tools/types.js";
import type { AgentEvent, ConfirmToolFn } from "../agent/loop.js";

class MockProvider implements LLMProvider {
  streams: StreamEvent[][];
  name = "mock";
  constructor(streams: StreamEvent[][]) {
    this.streams = streams;
  }
  stream = vi.fn((params: StreamParams) => {
    const events = this.streams.shift() ?? [];
    return (async function* () {
      void params;
      for (const event of events) {
        yield event;
      }
    })();
  });
}

function createTool(
  name: string,
  execute: ToolDefinition["execute"],
): ToolDefinition {
  return {
    schema: {
      name,
      description: `${name} tool`,
      inputSchema: { type: "object", properties: {} },
    },
    execute,
  };
}

async function collectEvents(
  loop: AsyncIterable<AgentEvent>,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of loop) {
    events.push(event);
  }
  return events;
}

describe("runAgentLoop", () => {
  let cwd: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    cwd = await mkdtemp(join(tmpdir(), "agav-agent-loop-"));
    process.chdir(cwd);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(cwd, { recursive: true, force: true });
  });

  it("executes a seeded skill call before any provider routing, retaining paired history", async () => {
    const provider = new MockProvider([[{ type: "text_delta", text: "follow-up" }]]);
    const conversation = new ConversationState();
    conversation.addUserMessage("prior context");
    conversation.addUserMessage("/demo exact args");
    const context = conversation.getMessages();
    const tools = new ToolRegistry();
    const execute = vi.fn(async (_input, toolContext) => {
      expect(provider.stream).not.toHaveBeenCalled();
      expect(toolContext.conversation).toEqual(context);
      return { output: "skill result", isError: false };
    });
    tools.register(createTool("activate_skill", execute));
    const budget = { remaining: 3, total: 3 };
    const events = await collectEvents(runAgentLoop({
      provider, conversation, toolRegistry: tools, model: "m", iterationsBudget: budget,
      initialToolCall: { name: "activate_skill", input: { name: "Demo", arguments: "exact args" } },
    }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0]).toEqual({ name: "Demo", arguments: "exact args" });
    expect(provider.stream).toHaveBeenCalledTimes(1);
    expect(budget.remaining).toBe(2); // Only real model requests spend iterations.
    const messages = conversation.getMessages();
    expect(messages[2]?.content[0]).toMatchObject({ type: "tool_use", toolName: "activate_skill" });
    expect(messages[3]?.content[0]).toMatchObject({ type: "tool_result", toolResult: "skill result" });
    expect(messages[2]?.content[0]?.toolCallId).toBe(messages[3]?.content[0]?.toolCallId);
    expect(events).toContainEqual(expect.objectContaining({ type: "tool_result", output: "skill result" }));
    expect(events.at(-1)).toEqual({ type: "turn_complete" });
  });

  it("refreshes project-file suggestions after a successful file write", async () => {
    const before = (await getProjectFileIndex(process.cwd())).map((file) => file.path);
    expect(before).not.toContain("newly-written.ts");

    const provider = new MockProvider([
      [
        { type: "tool_call_start", toolCallId: "write-1", toolName: "write_file" },
        { type: "tool_call_delta", toolCallId: "write-1", argsJson: JSON.stringify({ path: "newly-written.ts", content: "export {};" }) },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [{ type: "text_delta", text: "done" }, { type: "message_end", stopReason: "end_turn" }],
    ]);
    const tools = new ToolRegistry();
    tools.register(createTool("write_file", async (input) => {
      await writeFile(join(cwd, String(input.path)), String(input.content));
      return { output: "written", isError: false };
    }));

    await collectEvents(runAgentLoop({
      provider, conversation: new ConversationState(), toolRegistry: tools, model: "m",
      permissionMode: "auto-accept", iterationsBudget: { remaining: 3, total: 3 },
    }));

    expect((await getProjectFileIndex(process.cwd())).map((file) => file.path)).toContain("newly-written.ts");
  });

  it.each(["execution", "result event"] as const)("aborts a seeded skill at budget exhaustion during %s without completing or draining steers", async (abortAt) => {
    const controller = new AbortController();
    const provider = new MockProvider([]);
    const conversation = new ConversationState();
    conversation.addUserMessage("/demo");
    const tools = new ToolRegistry();
    const budget = { remaining: 1, total: 1 };
    const execute = vi.fn(async () => {
      budget.remaining--; // The child consumes the last shared model request.
      if (abortAt === "execution") controller.abort();
      return { output: "partial skill result", isError: true };
    });
    tools.register(createTool("activate_skill", execute));
    const drainSteers = vi.fn(() => ["pending directive"]);
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider, conversation, toolRegistry: tools, model: "m", iterationsBudget: budget,
      initialToolCall: { name: "activate_skill", input: { name: "Demo" } },
      signal: controller.signal, drainSteers,
    })) {
      events.push(event);
      if (abortAt === "result event" && event.type === "tool_result") controller.abort();
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(budget.remaining).toBe(0);
    expect(provider.stream).not.toHaveBeenCalled();
    expect(drainSteers).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({ type: "error", error: new Error("Aborted") });
    expect(events.some(event => event.type === "turn_complete" || event.type === "steer_applied"
      || (event.type === "assistant_message_complete" && event.text.includes("maximum iterations")))).toBe(false);
    const messages = conversation.getMessages();
    expect(messages).toHaveLength(3);
    const call = messages[1]?.content[0];
    expect(call).toMatchObject({ type: "tool_use", toolName: "activate_skill" });
    expect(messages[2]?.content[0]).toMatchObject({
      type: "tool_result", toolCallId: call?.toolCallId, toolResult: "partial skill result", isError: true,
    });
  });

  it("reports abort instead of completion when entering with an exhausted budget", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new MockProvider([]);
    const drainSteers = vi.fn(() => ["pending directive"]);
    const events = await collectEvents(runAgentLoop({
      provider, conversation: new ConversationState(), toolRegistry: new ToolRegistry(), model: "m",
      iterationsBudget: { remaining: 0, total: 1 }, signal: controller.signal, drainSteers,
    }));
    expect(events).toEqual([{ type: "error", error: new Error("Aborted") }]);
    expect(provider.stream).not.toHaveBeenCalled();
    expect(drainSteers).not.toHaveBeenCalled();
  });

  it.each(["confirmation", "confirmation event"] as const)("cancels all pending destructive calls after abort at %s", async (abortAt) => {
    const controller = new AbortController();
    const queue = new ConfirmationQueue();
    const prompts = vi.fn();
    queue.bind(prompts);
    const provider = new MockProvider([[
      { type: "usage", inputTokens: 5, outputTokens: 3 },
      { type: "tool_call_start", toolCallId: "write-1", toolName: "write_file" },
      { type: "tool_call_delta", toolCallId: "write-1", argsJson: '{"path":"one","content":"one"}' },
      { type: "tool_call_start", toolCallId: "write-2", toolName: "write_file" },
      { type: "tool_call_delta", toolCallId: "write-2", argsJson: '{"path":"two","content":"two"}' },
      { type: "message_end", stopReason: "tool_calls" },
    ]]);
    const execute = vi.fn(async () => ({ output: "written", isError: false }));
    const tools = new ToolRegistry();
    tools.register({ ...createTool("write_file", execute), schema: {
      ...createTool("write_file", execute).schema, destructive: true,
    } });
    const confirmTool = vi.fn(async (toolName: string, input: Record<string, unknown>) => {
      const pending = queue.enqueue({ toolName, input });
      controller.abort();
      queue.clear();
      return pending;
    });
    const conversation = new ConversationState();
    conversation.addUserMessage("write two files");
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider, conversation, toolRegistry: tools, model: "m", signal: controller.signal,
      confirmTool, iterationsBudget: { remaining: 3, total: 3 },
    })) {
      events.push(event);
      if (abortAt === "confirmation event" && event.type === "tool_confirmation_request") {
        controller.abort();
        queue.clear();
      }
    }
    expect(confirmTool).toHaveBeenCalledTimes(abortAt === "confirmation" ? 1 : 0);
    expect(prompts.mock.calls.filter(([pending]) => pending !== null)).toHaveLength(abortAt === "confirmation" ? 1 : 0);
    expect(events.filter(event => event.type === "tool_confirmation_request")).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    expect(provider.stream).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(expect.objectContaining({ type: "usage", inputTokens: 5, outputTokens: 3 }));
    expect(events.at(-1)).toEqual({ type: "error", error: new Error("Aborted") });
    const results = conversation.getMessages().flatMap(message => message.content).filter(block => block.type === "tool_result");
    expect(results.map(block => block.toolCallId)).toEqual(["write-1", "write-2"]);
    expect(results.every(block => block.isError && block.toolResult === "Tool cancelled.")).toBe(true);
    expect(events.filter(event => event.type === "tool_result")).toHaveLength(2);
  });

  it("streams text/thinking/usage and completes without tool calls", async () => {
    const provider = new MockProvider([
      [
        { type: "thinking_delta", text: "considering" },
        { type: "text_delta", text: "Hello" },
        { type: "text_delta", text: " world" },
        {
          type: "usage",
          inputTokens: 11,
          outputTokens: 7,
          cacheReadTokens: 2,
          cacheWriteTokens: 1,
        },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("Hi");

    const toolRegistry = new ToolRegistry();

    const events = await collectEvents(
      runAgentLoop({ provider, conversation, toolRegistry, model: "gpt-4", iterationsBudget:{remaining:5,total:5} }),
    );

    expect(events).toEqual([
      { type: "thinking", text: "considering" },
      { type: "streaming_text", text: "Hello" },
      { type: "streaming_text", text: " world" },
      {
        type: "usage",
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 2,
        cacheWriteTokens: 1,
      },
      { type: "assistant_message_complete", text: "Hello world" },
      { type: "turn_complete" },
    ]);

    expect(conversation.getMessages()).toEqual([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      {
        role: "assistant",
        reasoning: "considering",
        content: [{ type: "text", text: "Hello world" }],
      },
    ]);

    expect(provider.stream).toHaveBeenCalledTimes(1);
  });

  it("persists ordered thinking blocks through a tool continuation and JSON history", async () => {
    const signed = { type: "thinking" as const, thinking: "thought", signature: "signed" };
    const redacted = { type: "redacted_thinking" as const, data: "encrypted" };
    const provider = new MockProvider([
      [
        { type: "thinking_block", block: signed },
        { type: "text_delta", text: "Checking" },
        { type: "thinking_block", block: redacted },
        { type: "tool_call_start", toolCallId: "c", toolName: "lookup" },
        { type: "tool_call_delta", toolCallId: "c", argsJson: "{}" },
        { type: "tool_call_end", toolCallId: "c" },
      ],
      [{ type: "text_delta", text: "done" }],
    ]);
    const conversation = new ConversationState(true);
    conversation.addUserMessage("lookup");
    const tools = new ToolRegistry();
    tools.register(createTool("lookup", async () => ({ output: "ok", isError: false })));
    const events = await collectEvents(runAgentLoop({ provider, conversation, toolRegistry: tools, model: "m", iterationsBudget: { remaining: 5, total: 5 } }));
    const expected = [signed, { type: "text", text: "Checking" }, redacted, { type: "tool_use", toolCallId: "c", toolName: "lookup", toolInput: {} }];
    expect(provider.stream.mock.calls[1]?.[0].messages[1]?.content).toEqual(expected);
    expect(JSON.parse(JSON.stringify(conversation.getTranscript()))[1].content).toEqual(expected);
    expect(events.some(e => e.type === "streaming_text" && e.text.includes("signed"))).toBe(false);
  });

  it("persists provider metadata returned with a tool call", async () => {
    const provider = new MockProvider([
      [
        { type: "tool_call_start", toolCallId: "call-1", toolName: "lookup" },
        {
          type: "tool_call_delta",
          toolCallId: "call-1",
          argsJson: "{}",
          providerMetadata: { vertexAIThoughtSignature: "opaque-signature" },
        },
        { type: "tool_call_end", toolCallId: "call-1" },
        { type: "message_end", stopReason: "tool_calls" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_end", stopReason: "stop" },
      ],
    ]);
    const conversation = new ConversationState();
    conversation.addUserMessage("look it up");
    const tools = new ToolRegistry();
    tools.register(createTool("lookup", async () => ({ output: "result", isError: false })));

    await collectEvents(runAgentLoop({ provider, conversation, toolRegistry: tools, model: "m", iterationsBudget:{remaining:5,total:5} }));

    const toolUse = conversation.getMessages()[1]?.content[0];
    expect(toolUse).toMatchObject({
      type: "tool_use",
      toolCallId: "call-1",
      providerMetadata: { vertexAIThoughtSignature: "opaque-signature" },
    });
  });

  it("executes safe tools and continues into a follow-up provider turn", async () => {
    const execute = vi.fn(async (input: Record<string, unknown>) => ({
      output: `read:${String(input.path)}`,
      isError: false,
    }));

    const provider = new MockProvider([
      [
        { type: "text_delta", text: "Checking" },
        {
          type: "tool_call_start",
          toolCallId: "tool-1",
          toolName: "read_file",
        },
        {
          type: "tool_call_delta",
          toolCallId: "tool-1",
          argsJson: '{"path":"src/index.ts"}',
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Done." },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("inspect file");

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("read_file", execute));

    const events = await collectEvents(
      runAgentLoop({ provider, conversation, toolRegistry, model: "gpt-4", iterationsBudget:{remaining:5,total:5} }),
    );

    expect(events).toEqual([
      { type: "streaming_text", text: "Checking" },
      {
        type: "tool_call_start",
        toolName: "read_file",
        toolCallId: "tool-1",
      },
      {
        type: "tool_call_input_delta",
        toolCallId: "tool-1",
        argsJson: '{"path":"src/index.ts"}',
      },
      { type: "assistant_message_complete", text: "Checking" },
      {
        type: "tool_result",
        toolName: "read_file",
        toolCallId: "tool-1",
        output: "read:src/index.ts",
        isError: false,
        diffLines: undefined,
      },
      { type: "streaming_text", text: "Done." },
      { type: "assistant_message_complete", text: "Done." },
      { type: "turn_complete" },
    ]);

    expect(execute).toHaveBeenCalledWith({ path: "src/index.ts" });
    expect(provider.stream).toHaveBeenCalledTimes(2);

    expect(conversation.getMessages()).toEqual([
      { role: "user", content: [{ type: "text", text: "inspect file" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking" },
          {
            type: "tool_use",
            toolCallId: "tool-1",
            toolName: "read_file",
            toolInput: { path: "src/index.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: "tool-1",
            toolResult: "read:src/index.ts",
            isError: false,
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ]);
  });

  it.each([undefined, 2])("previews the selected write (occurrence %s) and honors always approval", async (occurrence) => {
    const targetFile = join(cwd, "note.txt");
    const newString = occurrence === undefined ? "changed" : "";
    const input = { path: targetFile, old_string: "value", new_string: newString, ...(occurrence && { occurrence }) };
    await writeFile(targetFile, occurrence ? "before\nvalue\nbetween\nvalue\nafter\n" : "before\nvalue\nafter\n", "utf8");

    const editExecute = vi.fn(async (input: Record<string, unknown>) => ({
      output: `edited:${String(input.path)}`,
      isError: false,
    }));
    const shellExecute = vi.fn(async () => ({
      output: "shell ok",
      isError: false,
    }));

    const provider = new MockProvider([
      [
        {
          type: "tool_call_start",
          toolCallId: "edit-1",
          toolName: "edit_file",
        },
        {
          type: "tool_call_delta",
          toolCallId: "edit-1",
          argsJson: JSON.stringify(input),
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        {
          type: "tool_call_start",
          toolCallId: "shell-1",
          toolName: "shell",
        },
        {
          type: "tool_call_delta",
          toolCallId: "shell-1",
          argsJson: '{"command":"pwd"}',
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "complete" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const confirmTool = vi.fn().mockResolvedValueOnce("always");

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("make edits");

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("edit_file", editExecute));
    toolRegistry.register(createTool("shell", shellExecute));

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget:{remaining:5,total:5},
      }),
    );

    const confirmation = events.find(
      (event) =>
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        event.type === "tool_confirmation_request",
    );
    expect(confirmation).toBeDefined();
    expect(confirmation).toMatchObject({
      type: "tool_confirmation_request",
      toolName: "edit_file",
      toolCallId: "edit-1",
      input,
    });
    const expectedDiff = occurrence ? [
      { type: "context", lineNo: 1, text: "before" },
      { type: "context", lineNo: 2, text: "value" },
      { type: "context", lineNo: 3, text: "between" },
      { type: "remove", lineNo: 4, text: "value" },
      { type: "add", lineNo: 4, text: "" },
      { type: "context", lineNo: 5, text: "after" },
      { type: "context", lineNo: 6, text: "" },
    ] : [
      { type: "context", lineNo: 1, text: "before" },
      { type: "remove", lineNo: 2, text: "value" },
      { type: "add", lineNo: 2, text: "changed" },
      { type: "context", lineNo: 3, text: "after" },
      { type: "context", lineNo: 4, text: "" },
    ];
    expect((confirmation as any)?.diffLines).toEqual(expectedDiff);
    expect(confirmTool.mock.calls[0]?.[2]).toEqual(expectedDiff);
    expect(confirmTool).toHaveBeenCalledTimes(1);
    expect(editExecute).toHaveBeenCalledTimes(1);
    expect(shellExecute).toHaveBeenCalledTimes(1);

    expect(events).toContainEqual({
      type: "tool_result",
      toolName: "edit_file",
      toolCallId: "edit-1",
      output: `edited:${targetFile}`,
      isError: false,
      diffLines: undefined,
    });
    expect(events).toContainEqual({
      type: "tool_result",
      toolName: "shell",
      toolCallId: "shell-1",
      output: "shell ok",
      isError: false,
      diffLines: undefined,
    });
  });

  it.each([
    [{ replace_all: true }, [
      { type: "remove", lineNo: 1, text: "value" },
      { type: "add", lineNo: 1, text: "changed" },
      { type: "context", lineNo: 2, text: "between" },
      { type: "remove", lineNo: 3, text: "value" },
      { type: "add", lineNo: 3, text: "changed" },
    ]],
    [{ replace_all: true, occurrence: 1 }, undefined],
    [{ replace_all: false }, undefined],
    [{ replace_all: "true", old_string: "between" }, undefined],
    // In a Latin-1 file, edit_file refuses text that Latin-1 does not have.
    [{ old_string: "between", new_string: "caf\u00e9" }, [
      { type: "context", lineNo: 1, text: "value" },
      { type: "remove", lineNo: 2, text: "between" },
      { type: "add", lineNo: 2, text: "caf\u00e9" },
      { type: "context", lineNo: 3, text: "value \u00e9" },
    ], " \xe9"],
    [{ old_string: "between", new_string: "5 \u20ac" }, undefined, " \xe9"],
    [{ replace_all: true, new_string: "5 \u20ac" }, undefined, " \xe9"],
  ])("previews an edit of repeated text with %o", async (extra, expectedDiff, end = "") => {
    const targetFile = join(cwd, "note.txt");
    await writeFile(targetFile, `value\nbetween\nvalue${end}`, "latin1");
    const provider = new MockProvider([
      [
        { type: "tool_call_start", toolCallId: "edit-1", toolName: "edit_file" },
        {
          type: "tool_call_delta",
          toolCallId: "edit-1",
          argsJson: JSON.stringify({ path: targetFile, old_string: "value", new_string: "changed", ...extra }),
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [{ type: "message_end", stopReason: "end_turn" }],
    ]);
    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("rename it");
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("edit_file", vi.fn(async () => ({ output: "edited", isError: false }))));
    const confirmTool = vi.fn().mockResolvedValue("yes");

    await collectEvents(
      runAgentLoop({ provider, conversation, toolRegistry, model: "gpt-4", confirmTool, iterationsBudget: { remaining: 5, total: 5 } }),
    );

    expect(confirmTool.mock.calls[0]?.[2]).toEqual(expectedDiff);
  });

  it("does not let interactive 'always' widen past the org permission floor", async () => {
    // With a floor of "ask", choosing "always" on the first write must NOT
    // auto-accept the next write: confirmation is requested for both tools.
    const editExecute = vi.fn(async () => ({ output: "edited", isError: false }));
    const shellExecute = vi.fn(async () => ({ output: "shell ok", isError: false }));

    const provider = new MockProvider([
      [
        { type: "tool_call_start", toolCallId: "edit-1", toolName: "write_file" },
        { type: "tool_call_delta", toolCallId: "edit-1", argsJson: '{"path":"a.txt","content":"x"}' },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "tool_call_start", toolCallId: "shell-1", toolName: "shell" },
        { type: "tool_call_delta", toolCallId: "shell-1", argsJson: '{"command":"pwd"}' },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "complete" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const confirmTool = vi.fn().mockResolvedValue("always");

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("make edits");

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("write_file", editExecute));
    toolRegistry.register(createTool("shell", shellExecute));

    await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        permissionMode: "ask",
        permissionFloor: "ask",
        iterationsBudget: { remaining: 5, total: 5 },
      }),
    );

    // Both write/shell tools re-request confirmation: the floor blocked widening.
    expect(confirmTool).toHaveBeenCalledTimes(2);
  });

  it("denies write tools in deny-writes mode without executing them", async () => {
    const execute = vi.fn(async () => ({
      output: "should not run",
      isError: false,
    }));

    const provider = new MockProvider([
      [
        {
          type: "tool_call_start",
          toolCallId: "write-1",
          toolName: "write_file",
        },
        {
          type: "tool_call_delta",
          toolCallId: "write-1",
          argsJson: '{"path":"blocked.txt","content":"x"}',
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "cannot do that" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write file");

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("write_file", execute));

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        permissionMode: "deny-writes",
        iterationsBudget:{remaining:5,total:5},
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    expect(events).toContainEqual({
      type: "tool_result",
      toolName: "write_file",
      output: "Write operations are denied (--deny-writes mode).",
      isError: true,
    });
  });

  it("denies write tools without confirmation handler in headless mode", async () => {
    const execute = vi.fn(async () => ({
      output: "should not run",
      isError: false,
    }));

    const provider = new MockProvider([
      [
        {
          type: "tool_call_start",
          toolCallId: "write-1",
          toolName: "write_file",
        },
        {
          type: "tool_call_delta",
          toolCallId: "write-1",
          argsJson: '{"path":"blocked.txt","content":"x"}',
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "cannot do that" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write file");

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("write_file", execute));

    // No confirmTool provided — simulates headless/pipe mode.
    // Default permissionMode is "ask", so without a handler there is no way
    // to approve the tool; it must be denied rather than silently executed.
    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        iterationsBudget:{remaining:5,total:5},
        // confirmTool intentionally omitted (headless mode)
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    expect(events).toContainEqual({
      type: "tool_result",
      toolName: "write_file",
      output: "Tool 'write_file' requires confirmation but no confirmation handler is available (headless mode).",
      isError: true,
    });
  });

  describe("destructive commands in headless mode", () => {
    const DESTRUCTIVE = "git clean -fdx";

    const runDestructive = async (
      execute: ToolDefinition["execute"],
      params: { allowedTools?: string[]; permissionMode?: "ask" | "auto-accept" | "deny-writes" },
    ) => {
      const provider = new MockProvider([
        [
          { type: "tool_call_start", toolCallId: "cmd-1", toolName: "run_command" },
          {
            type: "tool_call_delta",
            toolCallId: "cmd-1",
            argsJson: JSON.stringify({ command: DESTRUCTIVE }),
          },
          { type: "message_end", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "done" },
          { type: "message_end", stopReason: "end_turn" },
        ],
      ]);

      const conversation = new ConversationState();
      conversation.setModel("gpt-4");
      conversation.addUserMessage("clean the tree");

      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createTool("run_command", execute));

      // confirmTool intentionally omitted throughout — this is headless mode.
      return collectEvents(
        runAgentLoop({ provider, conversation, toolRegistry, model: "gpt-4",iterationsBudget:{remaining:5,total:5}, ...params }),
      );
    };

    it("runs one when the allowlist names it", async () => {
      const execute = vi.fn(async () => ({ output: "cleaned", isError: false }));

      await runDestructive(execute, { allowedTools: [`run_command:${DESTRUCTIVE}`] });

      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("still blocks one behind a blanket run_command grant", async () => {
      const execute = vi.fn(async () => ({ output: "should not run", isError: false }));

      const events = await runDestructive(execute, { allowedTools: ["run_command"] });

      expect(execute).not.toHaveBeenCalled();
      expect(events).toContainEqual({
        type: "tool_result",
        toolName: "run_command",
        output: "Tool 'run_command' requires confirmation but no confirmation handler is available (headless mode).",
        isError: true,
      });
    });

    it("still blocks one under --auto-accept", async () => {
      const execute = vi.fn(async () => ({ output: "should not run", isError: false }));

      await runDestructive(execute, { permissionMode: "auto-accept" });

      expect(execute).not.toHaveBeenCalled();
    });

    it("lets --deny-writes outrank a naming allowlist rule", async () => {
      const execute = vi.fn(async () => ({ output: "should not run", isError: false }));

      const events = await runDestructive(execute, {
        allowedTools: [`run_command:${DESTRUCTIVE}`],
        permissionMode: "deny-writes",
      });

      expect(execute).not.toHaveBeenCalled();
      expect(events).toContainEqual({
        type: "tool_result",
        toolName: "run_command",
        output: "Write operations are denied (--deny-writes mode).",
        isError: true,
      });
    });
  });

  describe("run_command allow rules and cwd", () => {
    const runEcho = async (cwd: string, confirmTool: ConfirmToolFn) => {
      const execute = vi.fn(async () => ({ output: "hi", isError: false }));
      const provider = new MockProvider([
        [
          { type: "tool_call_start", toolCallId: "cmd-1", toolName: "run_command" },
          { type: "tool_call_delta", toolCallId: "cmd-1", argsJson: JSON.stringify({ command: "echo hi", cwd }) },
          { type: "message_end", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "done" },
          { type: "message_end", stopReason: "end_turn" },
        ],
      ]);
      const conversation = new ConversationState();
      conversation.setModel("gpt-4");
      conversation.addUserMessage("say hi");
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createTool("run_command", execute));
      const events = await collectEvents(runAgentLoop({
        provider, conversation, toolRegistry, model: "gpt-4",
        allowedTools: ["run_command:echo *"], confirmTool,
        iterationsBudget: { remaining: 5, total: 5 },
      }));
      return { execute, events };
    };

    it("auto-approves a matching rule for a command inside the workspace", async () => {
      const confirmTool = vi.fn(async () => "no" as const);
      const { execute } = await runEcho(".", confirmTool);
      expect(confirmTool).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("auto-approves a matching rule for a command in a workspace subdirectory", async () => {
      const confirmTool = vi.fn(async () => "no" as const);
      await mkdir(join(cwd, "source"));
      const { execute } = await runEcho("source", confirmTool);
      expect(confirmTool).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not auto-approve a matching rule for a cwd that does not exist yet", async () => {
      const confirmTool = vi.fn(async () => "no" as const);
      const { execute } = await runEcho("not-created-yet", confirmTool);
      expect(confirmTool).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it("does not auto-approve a matching rule for a command outside the workspace", async () => {
      const confirmTool = vi.fn(async () => "no" as const);
      const { execute, events } = await runEcho("..", confirmTool);
      // With allowedTools set, run_command is not SAFE, so the outside cwd is refused before confirmation.
      expect(confirmTool).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(events).toContainEqual(expect.objectContaining({
        type: "tool_result", toolName: "run_command", isError: true,
        output: expect.stringContaining("not permitted in this mode"),
      }));
    });

    it("names the cwd as the cause only when it is what blocks the call", async () => {
      const refusalFor = async (allowedTools: string[], command: string) => {
        const provider = new MockProvider([
          [
            { type: "tool_call_start", toolCallId: "cmd-1", toolName: "run_command" },
            { type: "tool_call_delta", toolCallId: "cmd-1", argsJson: JSON.stringify({ command, cwd: ".." }) },
            { type: "message_end", stopReason: "tool_use" },
          ],
          [
            { type: "text_delta", text: "done" },
            { type: "message_end", stopReason: "end_turn" },
          ],
        ]);
        const conversation = new ConversationState();
        conversation.setModel("gpt-4");
        conversation.addUserMessage("say hi");
        const toolRegistry = new ToolRegistry();
        toolRegistry.register(createTool("run_command", vi.fn(async () => ({ output: "hi", isError: false }))));
        const events = await collectEvents(runAgentLoop({
          provider, conversation, toolRegistry, model: "gpt-4", allowedTools,
          confirmTool: vi.fn(async () => "no" as const), iterationsBudget: { remaining: 5, total: 5 },
        }));
        return events.find(event => event.type === "tool_result" && event.toolName === "run_command");
      };

      // The rule would allow the command in the workspace, so the outside cwd is what blocks it.
      expect(await refusalFor(["run_command:echo *"], "echo hi")).toEqual(expect.objectContaining({
        isError: true, output: expect.stringContaining("cwd outside the workspace"),
      }));
      // No run_command rule at all: the cwd is not the cause.
      expect(await refusalFor(["read_file"], "echo hi")).toEqual(expect.objectContaining({
        isError: true, output: "Tool 'run_command' is not permitted in this mode.",
      }));
      // The rule does not match the command: the cwd is not the cause.
      expect(await refusalFor(["run_command:npm test"], "echo hi")).toEqual(expect.objectContaining({
        isError: true, output: "Tool 'run_command' is not permitted in this mode.",
      }));
    });
  });

  describe("fetch_url method gating", () => {
    const runFetch = async (
      input: Record<string, unknown>,
      params: { permissionMode?: "ask" | "auto-accept" | "deny-writes"; confirm?: boolean },
    ) => {
      const provider = new MockProvider([
        [
          { type: "tool_call_start", toolCallId: "f-1", toolName: "fetch_url" },
          { type: "tool_call_delta", toolCallId: "f-1", argsJson: JSON.stringify(input) },
          { type: "message_end", stopReason: "tool_use" },
        ],
        [{ type: "text_delta", text: "done" }, { type: "message_end", stopReason: "end_turn" }],
      ]);
      const conversation = new ConversationState();
      conversation.setModel("gpt-4");
      conversation.addUserMessage("fetch it");
      const execute = vi.fn(async () => ({ output: "ok", isError: false }));
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createTool("fetch_url", execute));
      const confirmTool = params.confirm === undefined ? undefined : vi.fn().mockResolvedValue(params.confirm ? "yes" : "no");
      const events = await collectEvents(runAgentLoop({
        provider, conversation, toolRegistry, model: "gpt-4",
        iterationsBudget: { remaining: 5, total: 5 },
        permissionMode: params.permissionMode, ...(confirmTool ? { confirmTool } : {}),
      }));
      return { execute, confirmTool, events };
    };

    it("auto-approves GET without a confirmation handler", async () => {
      const { execute } = await runFetch({ url: "https://example.com/" }, {});
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("auto-approves HEAD without a confirmation handler", async () => {
      const { execute } = await runFetch({ url: "https://example.com/", method: "HEAD" }, {});
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("prompts for POST and runs it when confirmed", async () => {
      const { execute, confirmTool } = await runFetch({ url: "https://example.com/", method: "POST" }, { confirm: true });
      expect(confirmTool).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it.each(["POST", "PUT", "DELETE", "PATCH"])("blocks %s in headless mode", async (method) => {
      const { execute, events } = await runFetch({ url: "https://example.com/", method }, {});
      expect(execute).not.toHaveBeenCalled();
      expect(events).toContainEqual(expect.objectContaining({
        type: "tool_result", toolName: "fetch_url", isError: true,
        output: expect.stringContaining("requires confirmation"),
      }));
    });

    it("still prompts for POST under --auto-accept", async () => {
      const { execute } = await runFetch({ url: "https://example.com/", method: "POST" }, { permissionMode: "auto-accept" });
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it("handles invalid tool JSON by passing raw input through to the registry", async () => {
    const execute = vi.fn(async (input: Record<string, unknown>) => ({
      output: JSON.stringify(input),
      isError: false,
    }));

    const provider = new MockProvider([
      [
        {
          type: "tool_call_start",
          toolCallId: "tool-1",
          toolName: "shell",
        },
        {
          type: "tool_call_delta",
          toolCallId: "tool-1",
          argsJson: "{not-json",
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [{ type: "message_end", stopReason: "end_turn" }],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("broken args");

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("shell", execute));

    await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool: vi.fn().mockResolvedValue("yes"),
        iterationsBudget:{remaining:5,total:5},
      }),
    );

    expect(execute).toHaveBeenCalledWith({ raw: "{not-json" });
  });

  it("yields provider and thrown errors", async () => {
    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("hi");

    const toolRegistry = new ToolRegistry();

    const providerError = new MockProvider([
      [{ type: "error", error: new Error("provider failed") }],
    ]);
    const providerThrow: LLMProvider = {
      name: "throwing",
      async *stream() {
        throw new Error("stream exploded");
      },
    };

    const providerErrorEvents = await collectEvents(
      runAgentLoop({
        provider: providerError,
        conversation,
        toolRegistry,
        model: "gpt-4",
        iterationsBudget:{remaining:5,total:5},
      }),
    );
    expect(providerErrorEvents).toEqual([
      { type: "error", error: new Error("provider failed") },
    ]);

    const conversation2 = new ConversationState();
    conversation2.setModel("gpt-4");
    conversation2.addUserMessage("hi");
    const thrownEvents = await collectEvents(
      runAgentLoop({
        provider: providerThrow,
        conversation: conversation2,
        toolRegistry,
        model: "gpt-4",
        iterationsBudget:{remaining:5,total:5},
      }),
    );
    expect(thrownEvents).toEqual([
      { type: "error", error: new Error("stream exploded") },
    ]);
  });

  it("aborts when the signal is already aborted during streaming", async () => {
    const controller = new AbortController();
    controller.abort();

    const provider = new MockProvider([
      [{ type: "text_delta", text: "partial" }],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("stop");

    const toolRegistry = new ToolRegistry();

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        signal: controller.signal,
        iterationsBudget:{remaining:5,total:5},
      }),
    );

    expect(events).toEqual([
      { type: "error", error: new Error("Aborted") },
    ]);
  });

  it("tracks plan updates through the real update_plan tool", async () => {
    const plan = {
      goal: "Ship loop tests",
      createdAt: new Date().toISOString(),
      currentStep: 0,
      steps: [
        {
          id: 1,
          title: "Write tests",
          description: "Add coverage",
          status: "pending" as const,
        },
        {
          id: 2,
          title: "Run suite",
          description: "Verify all tests",
          status: "pending" as const,
          verifyCommand: "pnpm test",
        },
      ],
    };
    await savePlan(plan);

    const provider = new MockProvider([
      [
        {
          type: "tool_call_start",
          toolCallId: "plan-1",
          toolName: "update_plan",
        },
        {
          type: "tool_call_delta",
          toolCallId: "plan-1",
          argsJson: '{"step":1,"status":"in_progress"}',
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        {
          type: "tool_call_start",
          toolCallId: "plan-2",
          toolName: "update_plan",
        },
        {
          type: "tool_call_delta",
          toolCallId: "plan-2",
          argsJson: '{"step":1,"status":"done"}',
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        {
          type: "tool_call_start",
          toolCallId: "plan-3",
          toolName: "update_plan",
        },
        {
          type: "tool_call_delta",
          toolCallId: "plan-3",
          argsJson: '{"step":2,"status":"done"}',
        },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "plan complete" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("follow the plan");

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(updatePlanTool);

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        iterationsBudget:{remaining:5,total:5},
      }),
    );

    expect(events).toContainEqual({
      type: "tool_result",
      toolName: "update_plan",
      toolCallId: "plan-1",
      output: "Step 1 marked in_progress. Progress: 0/2 steps done.",
      isError: false,
      diffLines: undefined,
    });
    expect(events).toContainEqual({
      type: "tool_result",
      toolName: "update_plan",
      toolCallId: "plan-2",
      output: "Step 1 marked done. Progress: 1/2 steps done.",
      isError: false,
      diffLines: undefined,
    });
    expect(events).toContainEqual({
      type: "tool_result",
      toolName: "update_plan",
      toolCallId: "plan-3",
      output: "Step 2 marked done. All 2 steps complete! Plan finished.",
      isError: false,
      diffLines: undefined,
    });

    const saved = await loadPlan();
    expect(saved?.steps.map((step) => step.status)).toEqual(["done", "done"]);
    expect(saved?.currentStep).toBe(-1);
  });

  it("does not re-prompt for a tool call the user already denied", async () => {
    const writeCall = (id: string): StreamEvent[] => [
      { type: "tool_call_start", toolCallId: id, toolName: "risky_write" },
      {
        type: "tool_call_delta",
        toolCallId: id,
        argsJson: '{"path":"out.txt"}',
      },
      { type: "message_end", stopReason: "tool_use" },
    ];

    const provider = new MockProvider([
      writeCall("deny-1"),
      writeCall("deny-2"),
      [
        { type: "text_delta", text: "giving up" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write the file");

    const execute = vi.fn(async () => ({ output: "written", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("risky_write", execute));

    const confirmTool = vi.fn(async () => "no" as const);

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget:{remaining:5,total:5},
      }),
    );

    // The user is asked exactly once; the identical retry is refused for them.
    expect(confirmTool).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();

    const denials = events.filter(
      (event) => event.type === "tool_result" && event.toolName === "risky_write",
    );
    expect(denials).toHaveLength(2);
    expect(denials.every((event) => (event as { isError?: boolean }).isError)).toBe(true);
    expect((denials[1] as { output: string }).output).toContain("already denied");
  });

  it("denies tool with feedback, includes feedback in tool_result, and feeds it to the next provider turn", async () => {
    let turn = 0;
    const provider: LLMProvider = {
      name: "mock",
      stream: vi.fn((_params: StreamParams) => {
        turn++;
        const events: StreamEvent[] = turn === 1
          ? [
              { type: "tool_call_start", toolCallId: "call-1", toolName: "risky_write" },
              { type: "tool_call_delta", toolCallId: "call-1", argsJson: '{"path":"a.txt"}' },
              { type: "tool_call_end", toolCallId: "call-1" },
              { type: "message_end", stopReason: "tool_calls" },
            ]
          : [
              { type: "text_delta", text: "Understood, will write b.txt instead." },
              { type: "message_end", stopReason: "end_turn" },
            ];
        return (async function* () {
          for (const event of events) yield event;
        })();
      }),
    };

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write file");

    const execute = vi.fn(async () => ({ output: "written", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("risky_write", execute));

    const confirmTool = vi.fn(async () => ({
      choice: "no" as const,
      feedback: "Do not write a.txt; write b.txt instead.",
    }));

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget: { remaining: 5, total: 5 },
      }),
    );

    expect(confirmTool).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();

    const toolResultEvent = events.find(
      (e) => e.type === "tool_result" && e.toolName === "risky_write",
    );
    expect(toolResultEvent).toBeDefined();
    expect((toolResultEvent as any).isError).toBe(true);
    expect((toolResultEvent as any).output).toContain("User denied this tool call with feedback: Do not write a.txt; write b.txt instead.");

    expect(provider.stream).toHaveBeenCalledTimes(2);
    const secondCallParams = (provider.stream as any).mock.calls[1][0];
    const secondCallMessages = secondCallParams.messages;
    const userMsgWithToolResult = secondCallMessages.find(
      (m: any) => m.role === "user" && m.content.some((c: any) => c.type === "tool_result"),
    );
    expect(userMsgWithToolResult).toBeDefined();
    const resultBlock = userMsgWithToolResult.content.find((c: any) => c.type === "tool_result");
    expect(resultBlock.toolResult).toContain("User denied this tool call with feedback: Do not write a.txt; write b.txt instead.");
    expect(resultBlock.isError).toBe(true);
  });

  it("treats blank or whitespace-only feedback as a standard denial", async () => {
    const provider = new MockProvider([[
      { type: "tool_call_start", toolCallId: "call-blank", toolName: "risky_write" },
      { type: "tool_call_delta", toolCallId: "call-blank", argsJson: '{"path":"blank.txt"}' },
      { type: "tool_call_end", toolCallId: "call-blank" },
      { type: "message_end", stopReason: "tool_calls" },
    ]]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write blank");

    const execute = vi.fn(async () => ({ output: "written", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("risky_write", execute));

    const confirmTool = vi.fn(async () => ({
      choice: "no" as const,
      feedback: "   ",
    }));

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget: { remaining: 5, total: 5 },
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    const toolResultEvent = events.find(
      (e) => e.type === "tool_result" && e.toolName === "risky_write",
    );
    expect((toolResultEvent as any).output).toBe(
      "User denied this tool call. Do not retry it with the same arguments — take a different approach, or stop and explain what you need.",
    );
    expect((toolResultEvent as any).output).not.toContain("with feedback");
  });

  it("truncates denial feedback exceeding MAX_FEEDBACK_LENGTH", async () => {
    const provider = new MockProvider([[
      { type: "tool_call_start", toolCallId: "call-long", toolName: "risky_write" },
      { type: "tool_call_delta", toolCallId: "call-long", argsJson: '{"path":"long.txt"}' },
      { type: "tool_call_end", toolCallId: "call-long" },
      { type: "message_end", stopReason: "tool_calls" },
    ]]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write long");

    const execute = vi.fn(async () => ({ output: "written", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("risky_write", execute));

    const confirmTool = vi.fn(async () => ({
      choice: "no" as const,
      feedback: "a".repeat(MAX_FEEDBACK_LENGTH + 100),
    }));

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget: { remaining: 5, total: 5 },
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    const toolResultEvent = events.find(
      (e) => e.type === "tool_result" && e.toolName === "risky_write",
    );
    expect((toolResultEvent as any).output).toContain(
      `User denied this tool call with feedback: ${"a".repeat(MAX_FEEDBACK_LENGTH)}\nDo not retry it with the same arguments`,
    );
    expect((toolResultEvent as any).output).not.toContain("a".repeat(MAX_FEEDBACK_LENGTH + 1));
  });

  it("defensively truncates denial feedback exceeding MAX_FEEDBACK_LENGTH without splitting composite grapheme clusters", async () => {
    const provider = new MockProvider([[
      { type: "tool_call_start", toolCallId: "call-emoji", toolName: "risky_write" },
      { type: "tool_call_delta", toolCallId: "call-emoji", argsJson: '{"path":"emoji.txt"}' },
      { type: "tool_call_end", toolCallId: "call-emoji" },
      { type: "message_end", stopReason: "tool_calls" },
    ]]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write emoji");

    const execute = vi.fn(async () => ({ output: "written", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("risky_write", execute));

    const compositeEmoji = "👨‍👩‍👧‍👦";
    const confirmTool = vi.fn(async () => ({
      choice: "no" as const,
      feedback: compositeEmoji.repeat(MAX_FEEDBACK_LENGTH + 10),
    }));

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget: { remaining: 5, total: 5 },
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    const toolResultEvent = events.find(
      (e) => e.type === "tool_result" && e.toolName === "risky_write",
    );
    expect((toolResultEvent as any).output).toContain(
      `User denied this tool call with feedback: ${compositeEmoji.repeat(MAX_FEEDBACK_LENGTH)}\nDo not retry it with the same arguments`,
    );
    expect((toolResultEvent as any).output).not.toContain(compositeEmoji.repeat(MAX_FEEDBACK_LENGTH + 1));
  });

  it("preserves joined emoji and combining characters across the boundary and never produces partial graphemes", async () => {
    const provider = new MockProvider([[
      { type: "tool_call_start", toolCallId: "call-combining", toolName: "risky_write" },
      { type: "tool_call_delta", toolCallId: "call-combining", argsJson: '{"path":"combining.txt"}' },
      { type: "tool_call_end", toolCallId: "call-combining" },
      { type: "message_end", stopReason: "tool_calls" },
    ]]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("write combining");

    const execute = vi.fn(async () => ({ output: "written", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("risky_write", execute));

    // Construct a sequence of 499 ASCII characters, followed by a joined emoji as the 500th grapheme,
    // and combining character sequences + skin-tone emoji as the 501st and beyond.
    const familyZWJ = "👨‍👩‍👧‍👦"; // 1 grapheme cluster (11 UTF-16 code units with ZWJ)
    const acuteE = "e\u0301"; // 1 grapheme cluster (2 UTF-16 code units)
    const technologist = "👩‍💻"; // 1 grapheme cluster (5 UTF-16 code units)
    const wavingHand = "👋🏽"; // 1 grapheme cluster (4 UTF-16 code units)

    const prefix = "a".repeat(499);
    // Graphemes: 499 (prefix) + 1 (familyZWJ) + 1 (acuteE) + 1 (technologist) + 1 (wavingHand) = 503 graphemes
    const oversizedFeedback = `${prefix}${familyZWJ}${acuteE}${technologist}${wavingHand}`;

    const confirmTool = vi.fn(async () => ({
      choice: "no" as const,
      feedback: oversizedFeedback,
    }));

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget: { remaining: 5, total: 5 },
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    const toolResultEvent = events.find(
      (e) => e.type === "tool_result" && e.toolName === "risky_write",
    );
    expect(toolResultEvent).toBeDefined();

    // Extract the feedback substring from the toolResult output
    const match = /with feedback: (.*?)\nDo not retry/s.exec((toolResultEvent as any).output);
    expect(match).not.toBeNull();
    const finalFeedback = match![1]!;

    // Exactly 500 grapheme clusters: 499 'a's plus the unbroken family ZWJ emoji
    expect(countGraphemes(finalFeedback)).toBe(MAX_FEEDBACK_LENGTH);
    expect(finalFeedback).toBe(`${prefix}${familyZWJ}`);

    // Must NOT contain any part of the 501st grapheme (acuteE) or subsequent graphemes
    expect(finalFeedback).not.toContain(acuteE);
    expect(finalFeedback).not.toContain(technologist);
    expect(finalFeedback).not.toContain(wavingHand);

    // Verify there are no lone surrogates or trailing unattached combining marks / ZWJ
    expect(finalFeedback.endsWith("\u200D")).toBe(false);
    expect(/\p{M}$/u.test(finalFeedback)).toBe(false);
  });

  it("handles a mixed batch of tool calls by denying one with feedback and executing the approved tool", async () => {
    const provider = new MockProvider([
      [
        { type: "tool_call_start", toolCallId: "call-a", toolName: "tool_a" },
        { type: "tool_call_delta", toolCallId: "call-a", argsJson: '{"target":"a"}' },
        { type: "tool_call_end", toolCallId: "call-a" },
        { type: "tool_call_start", toolCallId: "call-b", toolName: "tool_b" },
        { type: "tool_call_delta", toolCallId: "call-b", argsJson: '{"target":"b"}' },
        { type: "tool_call_end", toolCallId: "call-b" },
        { type: "message_end", stopReason: "tool_calls" },
      ],
      [
        { type: "text_delta", text: "completed turn" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ]);

    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("run both tools");

    const executeA = vi.fn(async () => ({ output: "output A", isError: false }));
    const executeB = vi.fn(async () => ({ output: "output B", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createTool("tool_a", executeA));
    toolRegistry.register(createTool("tool_b", executeB));

    const confirmTool = vi.fn(async (toolName: string) => {
      if (toolName === "tool_a") {
        return { choice: "no" as const, feedback: "skip tool A" };
      }
      return "yes" as const;
    });

    const events = await collectEvents(
      runAgentLoop({
        provider,
        conversation,
        toolRegistry,
        model: "gpt-4",
        confirmTool,
        iterationsBudget: { remaining: 5, total: 5 },
      }),
    );

    expect(executeA).not.toHaveBeenCalled();
    expect(executeB).toHaveBeenCalledTimes(1);

    const resultA = events.find((e) => e.type === "tool_result" && e.toolName === "tool_a");
    const resultB = events.find((e) => e.type === "tool_result" && e.toolName === "tool_b");

    expect((resultA as any).isError).toBe(true);
    expect((resultA as any).output).toContain("User denied this tool call with feedback: skip tool A");

    expect((resultB as any).isError).toBe(false);
    expect((resultB as any).output).toBe("output B");

    // Both results are in conversation
    const messages = conversation.getMessages();
    const toolResultMsg = messages.find((m) => m.role === "user" && m.content.some((c) => c.type === "tool_result"));
    expect(toolResultMsg?.content).toHaveLength(2);
    expect(toolResultMsg?.content[0]?.toolCallId).toBe("call-a");
    expect(toolResultMsg?.content[1]?.toolCallId).toBe("call-b");
  });

  it("passes no output callback and emits no tool_output unless the host asks for live output", async () => {
    const provider = new MockProvider([
      [
        { type: "tool_call_start", toolCallId: "sh-1", toolName: "run_command" },
        { type: "tool_call_delta", toolCallId: "sh-1", argsJson: JSON.stringify({ command: "npm test" }) },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [{ type: "text_delta", text: "done" }, { type: "message_end", stopReason: "end_turn" }],
    ]);
    const conversation = new ConversationState();
    conversation.setModel("gpt-4");
    conversation.addUserMessage("run tests");
    const toolRegistry = new ToolRegistry();
    let hadCallback: boolean | undefined;
    toolRegistry.register(createTool("run_command", async (_input, context) => {
      hadCallback = typeof context?.onOutput === "function";
      context?.onOutput?.("line 1");
      return { output: "final output", isError: false };
    }));

    const events = await collectEvents(runAgentLoop({
      provider, conversation, toolRegistry, model: "gpt-4", permissionMode: "auto-accept",
      iterationsBudget: { remaining: 5, total: 5 },
    }));
    expect(hadCallback).toBe(false);
    expect(events.filter((e) => e.type === "tool_output")).toEqual([]);
    expect(events.find((e) => e.type === "tool_result")).toMatchObject({ output: "final output", isError: false });
  });

  it("throttles run_command live output and disposes timers when the command finishes", async () => {
    vi.useFakeTimers();
    try {
      const provider = new MockProvider([
        [
          { type: "tool_call_start", toolCallId: "sh-1", toolName: "run_command" },
          { type: "tool_call_delta", toolCallId: "sh-1", argsJson: JSON.stringify({ command: "npm test" }) },
          { type: "message_end", stopReason: "tool_use" },
        ],
        [{ type: "text_delta", text: "all good" }, { type: "message_end", stopReason: "end_turn" }],
      ]);

      const conversation = new ConversationState();
      conversation.setModel("gpt-4");
      conversation.addUserMessage("run tests");

      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createTool("run_command", async (_input, context) => {
        // Burst 1: first line fires immediately; yield a tick so the loop can emit it.
        context?.onOutput?.("line 1");
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(50);
        context?.onOutput?.("line 2");
        context?.onOutput?.("line 3");
        // Trailing timer fires after the remaining 150ms.
        await vi.advanceTimersByTimeAsync(TOOL_OUTPUT_THROTTLE_MS);
        // Burst 2 after a full throttle interval: line 4 fires immediately, line 5's trailing timer is cancelled on exit.
        await vi.advanceTimersByTimeAsync(TOOL_OUTPUT_THROTTLE_MS);
        context?.onOutput?.("line 4");
        await vi.advanceTimersByTimeAsync(20);
        context?.onOutput?.("line 5");
        return { output: "final output", isError: false };
      }));

      const events = await collectEvents(
        runAgentLoop({
          provider,
          conversation,
          toolRegistry,
          model: "gpt-4",
          permissionMode: "auto-accept",
          liveToolOutput: true,
          iterationsBudget: { remaining: 5, total: 5 },
        }),
      );

      const liveOutputs = events.filter((e) => e.type === "tool_output");
      expect(liveOutputs).toEqual([
        { type: "tool_output", toolCallId: "sh-1", output: "line 1" },
        { type: "tool_output", toolCallId: "sh-1", output: "line 3" },
        { type: "tool_output", toolCallId: "sh-1", output: "line 4" },
      ]);
      // Advancing timers after exit must not leave any stray work, and tool_result stays intact.
      vi.advanceTimersByTime(TOOL_OUTPUT_THROTTLE_MS * 2);
      const toolResult = events.find((e) => e.type === "tool_result");
      expect(toolResult).toMatchObject({ type: "tool_result", toolCallId: "sh-1", output: "final output", isError: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
