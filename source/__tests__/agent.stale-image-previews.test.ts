import { describe, expect, it } from "vitest";

import { ConversationState } from "../agent/conversation.js";
import type { ContentBlock } from "../providers/types.js";

function imageResult(i: number): ContentBlock {
  return {
    type: "tool_result",
    toolCallId: `shot-${i}`,
    toolResult: `Image preview: shot-${i}.png\nPath: /tmp/shot-${i}.png`,
    toolResultContent: [
      { type: "text", text: `Image preview: shot-${i}.png\nPath: /tmp/shot-${i}.png` },
      { type: "image", imageData: "AAAA", imageMediaType: "image/jpeg", imageWidth: 800, imageHeight: 600 },
    ],
  } as ContentBlock;
}

describe("stale image previews", () => {
  it("keeps only the most recent image results and notes the path of the rest", () => {
    const convo = new ConversationState();
    convo.setModel("test");
    for (let i = 0; i < 5; i++) {
      convo.addUserMessage(`look at screenshot ${i}`);
      convo.addAssistantMessage([{ type: "tool_use", toolCallId: `shot-${i}`, toolName: "read_file", toolInput: {} } as ContentBlock]);
      convo.addToolResults([imageResult(i)]);
    }
    // Trim with a target that is already met, so only the stale-image step runs.
    (convo as unknown as { trimToolResults(target: number, recent: number): void }).trimToolResults(Infinity, 0);

    const results = convo.getMessages().flatMap(m => m.content.filter(b => b.type === "tool_result"));
    const imageCount = results.reduce((n, b) => n + (b.toolResultContent ?? []).filter(c => c.type === "image").length, 0);
    expect(imageCount).toBe(3);
    const first = results[0]!;
    expect(first.toolResultContent?.some(c => c.type === "text" && c.text?.includes("/tmp/shot-0.png") && c.text.includes("800x600"))).toBe(true);
  });
});
