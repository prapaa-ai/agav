import { describe, expect, it } from "vitest";
import { ConversationState } from "../agent/conversation.js";
import type { Message } from "../providers/types.js";

function cycle(conversation: ConversationState, id: string, output: string) {
  conversation.addAssistantMessage([{ type: "tool_use", toolCallId: id, toolName: "read_file", toolInput: { path: "fixture" } }]);
  conversation.addToolResults([{ type: "tool_result", toolCallId: id, toolResult: output,
    toolResultContent: [{ type: "text", text: output }] }]);
}

describe("execution transcript", () => {
  it("preserves full rich tool results when trimming alone reduces context below the threshold", async () => {
    const conversation = new ConversationState(true);
    conversation.setModel("mock");
    conversation.setContextWindow(4000);
    conversation.addUserMessage("Original task");
    const output = "payload ".repeat(2000);
    cycle(conversation, "first", output);
    for (let i = 0; i < 5; i++) cycle(conversation, `recent-${i}`, "small result");
    const before = conversation.getTranscript();
    const result = await conversation.compactIfNeeded();
    expect(result.compacted).toBe(false);
    expect(conversation.getMessages()[2]!.content[0]!.toolResult).toContain("...(trimmed)");
    expect(conversation.getTranscript()).toEqual(before);
    const restored = new ConversationState(true);
    restored.setMessages(conversation.getMessages(), conversation.wasCompacted, conversation.getExportContext());
    expect(restored.isTranscriptComplete).toBe(true);
    expect(restored.getTranscript()).toEqual(before);
    expect(restored.getTranscript()[2]!.content[0]!.toolResultContent).toEqual([{ type: "text", text: output }]);
  });

  it("records internal turns, appended context and injected turns in protocol-safe order", () => {
    const conversation = new ConversationState(true);
    conversation.addUserMessage("task");
    conversation.appendToLastUserMessage("environment");
    cycle(conversation, "answered", "result");
    conversation.addAssistantMessage([{ type: "tool_use", toolCallId: "pending", toolName: "read_file" }]);
    conversation.injectUserMessage("steer");
    conversation.addToolResults([{ type: "tool_result", toolCallId: "pending", toolResult: "result" }]);
    conversation.addInternalUserMessage("retry");
    expect(conversation.getTranscript()).toEqual(conversation.getMessages());
    const snapshot = conversation.getTranscript();
    snapshot[0]!.content[0]!.text = "modified";
    expect(conversation.getTranscript()[0]!.content[0]!.text).toBe("task");
  });

  it("resets recording on clear and sanitizes restored messages", () => {
    const conversation = new ConversationState(true);
    conversation.addUserMessage("old");
    conversation.clear();
    expect(conversation.getTranscript()).toEqual([]);
    conversation.setMessages([{ role: "user", content: [{ type: "text", text: "" }] },
      { role: "user", content: [{ type: "text", text: "restored" }] }] as Message[]);
    conversation.appendToLastUserMessage("context");
    expect(conversation.getTranscript()).toEqual(conversation.getMessages());
  });
});

it("remembers loss on legacy compacted resume even after more compaction and restore", async () => {
  const legacy = new ConversationState(true);
  legacy.setMessages([{ role: "user", content: [{ type: "text", text: "old summary" }] }], true);
  for (let i = 0; i < 12; i++) legacy.addUserMessage(`later ${i}`);
  const before = legacy.getTranscript();
  await legacy.compactIfNeeded(true);
  const restored = new ConversationState(true);
  restored.setMessages(legacy.getMessages(), true, legacy.getExportContext());
  expect(restored.getTranscript()).toEqual(before);
  expect(restored.isTranscriptComplete).toBe(false);
  restored.clear();
  expect(restored.isTranscriptComplete).toBe(true);
});

it("restores a recorded reasoning-only response without feeding an empty block to the provider", () => {
  const original = new ConversationState(true);
  original.addUserMessage("think");
  original.addAssistantMessage([], "partial reasoning");
  const restored = new ConversationState(true);
  restored.setMessages(original.getMessages(), false, original.getExportContext());
  expect(restored.getMessages()).toHaveLength(1);
  expect(restored.getTranscript()).toEqual(original.getTranscript());
  const next = new ConversationState(true);
  next.setMessages(restored.getMessages(), false, restored.getExportContext());
  expect(next.getTranscript()).toEqual(original.getTranscript());
});
