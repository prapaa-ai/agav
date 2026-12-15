import { describe, expect, it } from "vitest";
import { ConfirmationQueue, type QueuePosition } from "../agent/confirmation-queue.js";
import { ConversationState } from "../agent/conversation.js";
import { runAgentLoop } from "../agent/loop.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";

function watchedQueue(): { queue: ConfirmationQueue; position: () => QueuePosition | null } {
  const queue = new ConfirmationQueue();
  let position: QueuePosition | null = null;
  queue.bind(() => {}, (next) => { position = next; });
  return { queue, position: () => position };
}

describe("confirmation queue position", () => {
  it("counts the shown prompt and those waiting behind it", () => {
    const { queue, position } = watchedQueue();

    void queue.enqueue({ toolName: "edit_file", input: {} });
    expect(position()).toEqual({ position: 1, total: 1 });
    void queue.enqueue({ toolName: "edit_file", input: {} });
    void queue.enqueue({ toolName: "write_file", input: {} });
    expect(position()).toEqual({ position: 1, total: 3 });
  });

  it("moves forward as prompts are answered and resets once the queue is empty", () => {
    const { queue, position } = watchedQueue();
    for (let i = 0; i < 3; i++) void queue.enqueue({ toolName: "edit_file", input: {} });

    queue.resolve("yes");
    expect(position()).toEqual({ position: 2, total: 3 });
    void queue.enqueue({ toolName: "write_file", input: {} });
    expect(position()).toEqual({ position: 2, total: 4 });
    queue.resolve("no");
    queue.resolve("yes");
    queue.resolve("yes");
    expect(position()).toBeNull();

    void queue.enqueue({ toolName: "edit_file", input: {} });
    expect(position()).toEqual({ position: 1, total: 1 });
  });

  it("drops withdrawn prompts from the total", () => {
    const { queue, position } = watchedQueue();
    const controller = new AbortController();
    void queue.enqueue({ toolName: "edit_file", input: {} });
    void queue.enqueue({ toolName: "edit_file", input: {} }, controller.signal);
    void queue.enqueue({ toolName: "edit_file", input: {}, subagentId: "a" });

    controller.abort();
    expect(position()).toEqual({ position: 1, total: 2 });
    queue.rejectBySubagentId("a");
    expect(position()).toEqual({ position: 1, total: 1 });
  });

  it("drops prompts that Always approves from the total", () => {
    const { queue, position } = watchedQueue();
    void queue.enqueue({ toolName: "edit_file", input: {} });
    void queue.enqueue({ toolName: "edit_file", input: {} });
    void queue.enqueue({ toolName: "run_command", input: {}, explicitApprovalOnly: true });

    queue.resolve("always");
    expect(position()).toEqual({ position: 2, total: 2 });
  });

  it("clears the position when the turn is cancelled", () => {
    const { queue, position } = watchedQueue();
    void queue.enqueue({ toolName: "edit_file", input: {} });
    void queue.enqueue({ toolName: "edit_file", input: {} });

    queue.clear();
    expect(position()).toBeNull();
  });
});

describe("ConfirmationQueue position through runAgentLoop", () => {
  it("reports no queue for one response's tool calls, which are asked one at a time", async () => {
    const calls: StreamEvent[] = [];
    for (let i = 1; i <= 4; i++) {
      calls.push({ type: "tool_call_start", toolCallId: `w-${i}`, toolName: "my_write" });
      calls.push({ type: "tool_call_delta", toolCallId: `w-${i}`, argsJson: JSON.stringify({ n: i }) });
    }
    calls.push({ type: "message_end", stopReason: "tool_use" });
    const streams: StreamEvent[][] = [
      calls,
      [{ type: "text_delta", text: "done" }, { type: "message_end", stopReason: "end_turn" }],
    ];
    const provider: LLMProvider = {
      name: "mock",
      stream: () => (async function* () { for (const event of streams.shift() ?? []) yield event; })(),
    };
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      schema: { name: "my_write", description: "w", inputSchema: { type: "object", properties: {} } },
      execute: async () => ({ output: "ok", isError: false }),
    });

    const queue = new ConfirmationQueue();
    const seen: (QueuePosition | null)[] = [];
    queue.bind(
      (pending) => { if (pending) setTimeout(() => queue.resolve("yes"), 0); },
      (position) => seen.push(position),
    );
    const conversation = new ConversationState();
    conversation.addUserMessage("go");
    for await (const _ of runAgentLoop({
      provider, conversation, toolRegistry, model: "m", permissionMode: "ask",
      confirmTool: (toolName, input) => queue.enqueue({ toolName, input }),
      iterationsBudget: { remaining: 3, total: 3 },
    })) { /* drain */ }

    expect(seen.filter(Boolean)).toEqual(Array(4).fill({ position: 1, total: 1 }));
  });
});
