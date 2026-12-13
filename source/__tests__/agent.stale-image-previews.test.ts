import { describe, expect, it, vi } from "vitest";

import { runAgentLoop } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ContentBlock, LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import { getContextLimits } from "../utils/tokens.js";

function imageResult(i: number, includePath = true): ContentBlock {
  const description = `Image preview: shot-${i}.png${includePath ? `\nPath: /tmp/shot-${i}.png` : ""}`;
  return {
    type: "tool_result",
    toolCallId: `shot-${i}`,
    toolResult: description,
    toolResultContent: [
      { type: "text", text: description },
      { type: "image", imageData: "AAAA", imageMediaType: "image/jpeg", imageWidth: 800, imageHeight: 600 },
    ],
  } as ContentBlock;
}

describe("stale image previews", () => {
  it("replaces stale previews at request time and keeps the same prompt on the next request", async () => {
    const requests: StreamParams[] = [];
    const responses: StreamEvent[][] = [
      [
        { type: "tool_call_start", toolCallId: "lookup-1", toolName: "lookup" },
        { type: "tool_call_delta", toolCallId: "lookup-1", argsJson: "{}" },
        { type: "message_end", stopReason: "tool_use" },
      ],
      [{ type: "text_delta", text: "done" }, { type: "message_end", stopReason: "end_turn" }],
    ];
    const provider: LLMProvider = {
      name: "mock",
      stream: vi.fn((params: StreamParams) => {
        requests.push(params);
        const events = responses.shift() ?? [];
        return (async function* () { yield* events; })();
      }),
    } as unknown as LLMProvider;
    const conversation = new ConversationState(true);
    conversation.setModel("test");
    for (let i = 0; i < 7; i++) {
      conversation.addUserMessage(`look at screenshot ${i}`);
      conversation.addAssistantMessage([{ type: "tool_use", toolCallId: `shot-${i}`, toolName: "read_file", toolInput: {} }]);
      conversation.addToolResults([imageResult(i, i !== 0)]);
      conversation.addAssistantMessage([{ type: "text", text: `inspected screenshot ${i}` }]);
    }
    expect(conversation.tokenCount).toBeLessThan(getContextLimits("test").warningThreshold);
    const tools = new ToolRegistry();
    tools.register({
      schema: { name: "lookup", description: "lookup tool", inputSchema: { type: "object", properties: {} } },
      execute: async () => ({ output: "lookup result", isError: false }),
    });

    for await (const _event of runAgentLoop({
      provider,
      conversation,
      toolRegistry: tools,
      model: "test",
      iterationsBudget: { remaining: 5, total: 5 },
    })) { /* consume the loop */ }

    expect(requests).toHaveLength(2);
    const imageResults = (request: StreamParams) => request.messages.flatMap(message =>
      message.content.filter(block =>
        block.type === "tool_result" && block.toolCallId?.startsWith("shot-")));
    const firstRequestResults = imageResults(requests[0]!);
    const secondRequestResults = imageResults(requests[1]!);
    expect(firstRequestResults.filter(result => result.toolResultContent?.some(block => block.type === "image"))).toHaveLength(3);
    expect(firstRequestResults[0]?.toolResultContent?.some(block => block.type === "text" &&
      block.text?.includes("source unavailable (800x600)") && block.text.includes("Re-run the tool"))).toBe(true);
    expect(firstRequestResults[1]?.toolResultContent?.some(block => block.type === "text" &&
      block.text?.includes("/tmp/shot-1.png (800x600)") && block.text.includes("Read the file again"))).toBe(true);
    expect(secondRequestResults).toEqual(firstRequestResults);

    const recorded = conversation.getTranscript().flatMap(message => message.content.filter(block =>
      block.type === "tool_result" && block.toolCallId?.startsWith("shot-")));
    expect(recorded.reduce((count, result) => count + (result.toolResultContent ?? []).filter(block => block.type === "image").length, 0)).toBe(7);
  });

  it("rewrites history once per batch of extra images, not on every new image", async () => {
    const conversation = new ConversationState(true);
    conversation.setModel("test");
    const retainedImageResults = () => conversation.getMessages().flatMap(message => message.content.filter(block =>
      block.type === "tool_result" && block.toolResultContent?.some(b => b.type === "image"))).length;
    const retained: number[] = [];
    for (let i = 0; i < 11; i++) {
      conversation.addUserMessage(`look at screenshot ${i}`);
      conversation.addAssistantMessage([{ type: "tool_use", toolCallId: `shot-${i}`, toolName: "read_file", toolInput: {} }]);
      conversation.addToolResults([imageResult(i)]);
      conversation.addAssistantMessage([{ type: "text", text: `inspected screenshot ${i}` }]);
      await conversation.compactIfNeeded();
      retained.push(retainedImageResults());
    }
    // Retains up to KEEP + SLACK (6) image results; cuts back to KEEP (3) only when the 7th arrives.
    expect(retained).toEqual([1, 2, 3, 4, 5, 6, 3, 4, 5, 6, 3]);
  });
});
