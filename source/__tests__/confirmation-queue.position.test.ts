import { describe, expect, it } from "vitest";
import { ConfirmationQueue, type QueuePosition } from "../agent/confirmation-queue.js";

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
