import { describe, expect, it, vi } from "vitest";
import { runAgentLoop, SUMMARY_SYSTEM_PROMPT } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { ToolRegistry } from "../tools/registry.js";
import { executeSkill } from "../skills/executor.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import type { SkillDefinition } from "../skills/types.js";
import { estimateTokens } from "../utils/tokens.js";
import type { PromptSegment, UsageComponents } from "../utils/usage-attribution.js";

vi.mock("../skills/improvement.js", () => ({ recordSkillTrace: vi.fn(() => Promise.resolve()) }));

function provider(streams: StreamEvent[][]): LLMProvider & { requests: StreamParams[] } {
  const requests: StreamParams[] = [];
  return {
    name: "mock",
    requests,
    stream(params: StreamParams) {
      requests.push(params);
      const events = streams.shift() ?? [{ type: "text_delta", text: "done" }, { type: "message_end", stopReason: "end_turn" }];
      return (async function* () { yield* events; })();
    },
  };
}

const text = (value: string): StreamEvent[] => [
  { type: "text_delta", text: value },
  { type: "message_end", stopReason: "end_turn" },
];

async function drain(loop: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of loop) { /* consume */ }
}

describe("runAgentLoop usage attribution", () => {
  it("reports every request as it is sent, counting resent tool results again", async () => {
    const registry = new ToolRegistry();
    registry.register({
      schema: { name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: {} } },
      execute: async () => ({ output: "FILE CONTENTS ".repeat(20), isError: false }),
    });
    registry.register({
      schema: { name: "github__list", description: "List issues", inputSchema: { type: "object", properties: {} } },
      mcpServerName: "github",
      execute: async () => ({ output: "", isError: false }),
    });
    const conversation = new ConversationState();
    conversation.addUserMessage("Read a.ts please");
    const memory = "Memories:\n- prefers tabs";
    const systemPrompt = `You are Agav.\n\n${memory}`;
    const segments: PromptSegment[] = [{ component: "memory", start: systemPrompt.indexOf(memory), end: systemPrompt.length }];
    const mock = provider([
      [
        { type: "tool_call_start", toolCallId: "c1", toolName: "read_file" },
        { type: "tool_call_delta", toolCallId: "c1", argsJson: "{}" },
        { type: "message_end", stopReason: "tool_calls" },
      ],
      text("It exports a constant."),
      text("Anything else?"),
    ]);
    const requests: UsageComponents[] = [];

    await drain(runAgentLoop({
      provider: mock, conversation, toolRegistry: registry, model: "test-model", systemPrompt,
      permissionMode: "auto-accept", iterationsBudget: { remaining: 5, total: 5 },
      usageAttribution: { onRequest: (components) => requests.push(components), systemPromptSegments: segments },
    }));

    expect(requests).toHaveLength(mock.requests.length);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    const [first, second] = requests as [UsageComponents, UsageComponents];
    // The system prompt and tool schemas are resent with every request.
    for (const request of requests) {
      expect(request.memory).toBe(estimateTokens(memory));
      expect(request.basePrompt).toBe(estimateTokens("You are Agav.\n\n"));
      expect(request.builtinTools).toBeGreaterThan(0);
      expect(request.mcpTools).toBeGreaterThan(0);
    }
    expect(first.toolResults).toBe(0);
    expect(second.toolResults).toBeGreaterThan(estimateTokens("FILE CONTENTS ".repeat(20)));
    expect(second.conversation).toBeGreaterThan(first.conversation);
    // Attribution never touches what the provider receives.
    expect(mock.requests[0]!.systemPrompt).toBe(systemPrompt);
  });

  it("attributes a compaction summary request, with its instruction as other", async () => {
    const conversation = new ConversationState();
    conversation.setModel("test-model");
    conversation.setContextWindow(2_000);
    for (let i = 0; i < 12; i++) {
      conversation.addUserMessage(`question ${i} ${"lorem ipsum ".repeat(40)}`);
      conversation.addAssistantMessage([{ type: "text", text: `answer ${i} ${"dolor sit ".repeat(40)}` }]);
    }
    conversation.addUserMessage("final question");
    const mock = provider([text("Summary of earlier work."), text("Final answer.")]);
    const requests: UsageComponents[] = [];

    await drain(runAgentLoop({
      provider: mock, conversation, toolRegistry: new ToolRegistry(), model: "test-model", systemPrompt: "You are Agav.",
      iterationsBudget: { remaining: 3, total: 3 },
      usageAttribution: { onRequest: (components) => requests.push(components) },
    }));

    expect(mock.requests[0]!.systemPrompt).toBe(SUMMARY_SYSTEM_PROMPT);
    expect(requests).toHaveLength(mock.requests.length);
    const summary = requests[0]!;
    expect(summary.other).toBe(estimateTokens(SUMMARY_SYSTEM_PROMPT));
    expect(summary.basePrompt).toBe(0);
    expect(summary.conversation).toBeGreaterThan(0);
  });

  it("emits nothing and computes nothing when attribution is not requested", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("hi");
    const registry = new ToolRegistry();
    const list = vi.spyOn(registry, "list");
    await drain(runAgentLoop({
      provider: provider([text("hello")]), conversation, toolRegistry: registry, model: "m",
      iterationsBudget: { remaining: 1, total: 1 },
    }));
    expect(list).not.toHaveBeenCalled();
  });
});

describe("skill usage attribution", () => {
  const skill: SkillDefinition = {
    name: "Spec checker",
    slug: "spec-checker",
    description: "Checks code against the spec",
    body: "Always compare the implementation with SPEC.md and list deviations.",
    frontmatter: { name: "Spec checker", description: "Checks code against the spec" },
    filePath: "/skills/spec-checker/SKILL.md",
    origin: "global",
  } as SkillDefinition;

  it("counts the skill's body and preamble as loaded skill instructions, apart from the base prompt", async () => {
    const mock = provider([text("No deviations.")]);
    const requests: UsageComponents[] = [];
    const base = "You are Agav.";

    await executeSkill(skill, "", {
      provider: mock, parentRegistry: new ToolRegistry(), model: "m", systemPrompt: base,
      permissionMode: "auto-accept", effort: "medium", iterationsBudget: { remaining: 2, total: 2 },
      onUsageAttribution: (components) => requests.push(components),
    });

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const sentPrompt = mock.requests[0]!.systemPrompt!;
    expect(request.basePrompt).toBe(estimateTokens(base));
    expect(request.skillInstructions).toBe(
      estimateTokens(sentPrompt.slice(base.length)) // preamble
      + estimateTokens(skill.body) + 4, // body message
    );
    expect(request.conversation).toBe(0);
    expect(request.skillCatalog).toBe(0);
  });

  async function runSkill(definition: SkillDefinition, args: string, systemPrompt = "You are Agav.", systemPromptSegments?: PromptSegment[]) {
    const mock = provider([text("ok")]);
    const requests: UsageComponents[] = [];
    await executeSkill(definition, args, {
      provider: mock, parentRegistry: new ToolRegistry(), model: "m", systemPrompt, systemPromptSegments,
      permissionMode: "auto-accept", effort: "medium", iterationsBudget: { remaining: 2, total: 2 },
      onUsageAttribution: (components) => requests.push(components),
    });
    return { request: requests[0]!, sent: mock.requests[0]! };
  }

  it("keeps the parent's memory and skill catalog spans in an inherited prompt", async () => {
    const memory = "Memories:\n- prefers tabs";
    const catalog = "Available skills:\n- pdf: work with PDFs";
    const parentPrompt = `You are Agav.\n\n${memory}\n\n${catalog}`;
    const segments: PromptSegment[] = [
      { component: "memory", start: parentPrompt.indexOf(memory), end: parentPrompt.indexOf(memory) + memory.length },
      { component: "skillCatalog", start: parentPrompt.indexOf(catalog), end: parentPrompt.length },
      // A span past the inherited prompt must not claim the skill's own preamble.
      { component: "memory", start: parentPrompt.length - 2, end: parentPrompt.length + 500 },
    ];
    const { request, sent } = await runSkill(skill, "", parentPrompt, segments);
    expect(request.memory).toBe(estimateTokens(memory));
    expect(request.skillCatalog).toBe(estimateTokens(catalog));
    expect(request.basePrompt).toBe(estimateTokens("You are Agav.\n\n") + estimateTokens("\n\n"));
    // The overrunning span is clipped to the inherited prompt: the preamble stays the skill's.
    expect(request.skillInstructions).toBe(estimateTokens(sent.systemPrompt!.slice(parentPrompt.length)) + estimateTokens(skill.body) + 4);
  });

  it("counts appended arguments as conversation, not loaded instructions", async () => {
    const short = await runSkill(skill, "a.ts");
    const long = await runSkill(skill, "a.ts " + "please also review this long pasted document ".repeat(50));
    // The instructions are the same however long the request is.
    expect(long.request.skillInstructions).toBe(short.request.skillInstructions);
    const sentText = long.sent.messages.at(-1)!.content[0]!.text!;
    const suffix = sentText.slice(skill.body.length);
    expect(suffix.startsWith("\n\nUser request: a.ts please")).toBe(true);
    expect(long.request.conversation).toBe(estimateTokens(suffix));
  });

  it("counts arguments substituted for $ARGUMENTS as conversation", async () => {
    const template = { ...skill, body: "Review $ARGUMENTS against SPEC.md and list each deviation." } as SkillDefinition;
    const args = "the payment module and its retry handling";
    const { request, sent } = await runSkill(template, args);
    const prompt = sent.messages.at(-1)!.content[0]!.text!;
    expect(prompt).toBe(`Review ${args} against SPEC.md and list each deviation.`);
    expect(request.conversation).toBe(estimateTokens(args));
    expect(request.skillInstructions - estimateTokens(sent.systemPrompt!.slice("You are Agav.".length)) - 4)
      .toBe(estimateTokens(prompt) - estimateTokens(args));
  });
});

describe("text claims across compaction", () => {
  it("still attribute a skill's instructions in the summary request, which sends copies", async () => {
    const instructions = "SKILL INSTRUCTIONS: always compare the implementation with SPEC.md. ".repeat(10);
    const conversation = new ConversationState();
    conversation.setModel("test-model");
    conversation.setContextWindow(2_000);
    conversation.addUserMessage(instructions);
    for (let i = 0; i < 12; i++) {
      conversation.addAssistantMessage([{ type: "text", text: `step ${i} ${"dolor sit ".repeat(40)}` }]);
      conversation.addUserMessage(`continue ${i} ${"lorem ipsum ".repeat(40)}`);
    }
    const mock = provider([text("Summary."), text("Done.")]);
    const requests: UsageComponents[] = [];
    await drain(runAgentLoop({
      provider: mock, conversation, toolRegistry: new ToolRegistry(), model: "test-model", systemPrompt: "You are Agav.",
      iterationsBudget: { remaining: 3, total: 3 },
      usageAttribution: {
        onRequest: (components) => requests.push(components),
        claimText: (candidate) => candidate === instructions ? { skillInstructions: 77 } : undefined,
      },
    }));
    expect(mock.requests[0]!.systemPrompt).toBe(SUMMARY_SYSTEM_PROMPT);
    // The summarized copy is not the original object, but it is still the skill's instructions.
    expect(mock.requests[0]!.messages[0]).not.toBe(conversation.getMessages()[0]);
    expect(requests[0]!.skillInstructions).toBe(77 + 4);
  });
});

describe("explicit skill dispatch", () => {
  it("hands the tool the spans of the prompt it passes", async () => {
    const registry = new ToolRegistry();
    let received: import("../tools/types.js").ToolContext | undefined;
    registry.register({
      schema: { name: "activate_skill", description: "Run a skill", inputSchema: { type: "object", properties: {} } },
      execute: async (_input, context) => { received = context; return { output: "skill done", isError: false }; },
    });
    const conversation = new ConversationState();
    conversation.addUserMessage("/spec-checker");
    const segments: PromptSegment[] = [{ component: "memory", start: 15, end: 30 }];
    await drain(runAgentLoop({
      provider: provider([text("done")]), conversation, toolRegistry: registry, model: "m",
      systemPrompt: "You are Agav.\n\nMemories: tabs", permissionMode: "auto-accept",
      iterationsBudget: { remaining: 2, total: 2 },
      initialToolCall: { name: "activate_skill", input: { name: "spec-checker" } },
      usageAttribution: { onRequest: () => {}, systemPromptSegments: segments },
    }));
    expect(received?.systemPrompt).toBe("You are Agav.\n\nMemories: tabs");
    expect(received?.systemPromptSegments).toEqual(segments);
  });
});
