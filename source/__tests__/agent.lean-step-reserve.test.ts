import { describe, expect, it, vi } from "vitest";
import { AttemptLedger } from "../agent/attempt-ledger.js";
import { ConfirmationQueue } from "../agent/confirmation-queue.js";
import { ConversationState } from "../agent/conversation.js";
import { runAgentLoop, SUMMARY_SYSTEM_PROMPT, type AgentEvent, type LoopParams } from "../agent/loop.js";
import { resolveOptimizationPolicy } from "../agent/optimization.js";
import type { StreamEvent, StreamParams } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { createSubagentTool } from "../tools/subagent.js";

const lean = resolveOptimizationPolicy({}, "lean");
const scopedChild = new AttemptLedger().createScope({ defaultPhase: "delegation" });
const answer = (text: string): StreamEvent[] => [{ type: "text_delta", text }];
const toolCall = (id: string, toolName: string, input = {}): StreamEvent[] => [
  { type: "tool_call_start", toolCallId: id, toolName },
  { type: "tool_call_delta", toolCallId: id, argsJson: JSON.stringify(input) },
];

function run(budget: NonNullable<LoopParams["iterationsBudget"]>, overrides: Partial<LoopParams> = {}) {
  return runAgentLoop({
    provider: { name: "mock", async *stream() { yield* answer("done"); } },
    conversation: new ConversationState(), toolRegistry: new ToolRegistry(), model: "mock",
    optimizationPolicy: lean, iterationsBudget: budget, ...overrides,
  });
}

async function collect(loop: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = [];
  for await (const event of loop) events.push(event);
  return events;
}

describe("Lean shared step reserve", () => {
  it("lets only one of two real subagents take the last child step and leaves the parent a check and final answer", async () => {
    const budget = { remaining: 4, total: 4 };
    const registry = new ToolRegistry();
    const check = vi.fn(async () => ({ output: "checks passed", isError: false }));
    registry.register({ schema: { name: "run_command", description: "Check", inputSchema: { type: "object" } }, execute: check });
    let parentCalls = 0;
    const stream = vi.fn(async function* (params: StreamParams) {
      await Promise.resolve();
      if (params.systemPrompt !== "parent") yield* answer("child finding");
      else if (++parentCalls === 1) yield* [
        ...toolCall("child-1", "subagent", { title: "One", task: "Inspect first" }),
        ...toolCall("child-2", "subagent", { title: "Two", task: "Inspect second" }),
      ];
      else if (parentCalls === 2) yield* toolCall("check", "run_command", { command: "check" });
      else yield* answer("verified by parent");
    });
    const provider = { name: "mock", stream };
    registry.register(createSubagentTool({
      provider, parentToolRegistry: registry, confirmationQueue: new ConfirmationQueue(),
      getConfig: () => ({ model: "mock", systemPrompt: "parent", effort: "low", permissionMode: "auto-accept", iterationsBudget: budget }),
      onProgressUpdate: () => {}, onTokenUsage: () => {}, getSignal: () => undefined,
    }));

    const events = await collect(run(budget, { provider, toolRegistry: registry, systemPrompt: "parent", permissionMode: "auto-accept" }));

    const children = events.filter(event => event.type === "tool_result" && event.toolName === "subagent");
    expect(children).toHaveLength(2);
    expect(children).toEqual(expect.arrayContaining([
      expect.objectContaining({ output: "child finding", isError: false }),
      expect.objectContaining({ output: expect.stringContaining("reserved for parent verification"), isError: true }),
    ]));
    expect(check).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ type: "assistant_message_complete", text: "verified by parent" });
    expect(events.at(-1)).toEqual({ type: "turn_complete", stepLimit: 4 });
    expect(stream).toHaveBeenCalledTimes(4);
    expect(budget.remaining).toBe(0);
  });

  it.each([undefined] as const)("keeps existing child limits in %s mode", async mode => {
    const budget = { remaining: 1, total: 1 };
    const events = await collect(run(budget, {
      optimizationPolicy: resolveOptimizationPolicy({}, mode), attemptLedger: scopedChild,
    }));
    expect(events.at(-1)).toEqual({ type: "turn_complete" });
    expect(budget.remaining).toBe(0);
  });

  it("uses the baseline child limit when reserve is disabled in Lean mode", async () => {
    const budget = { remaining: 1, total: 1 };
    const events = await collect(run(budget, {
      optimizationPolicy: { ...lean, disabledLeanFeatures: ["reserve"] }, attemptLedger: scopedChild,
    }));
    expect(events.at(-1)).toEqual({ type: "turn_complete" });
    expect(budget.remaining).toBe(0);
  });

  it("honors the explicit delegation phase and preserves abort priority at the floor", async () => {
    const budget = { remaining: 2, total: 2 };
    const stream = vi.fn(async function* () { yield* answer("unreachable"); });
    const controller = new AbortController();
    const drainSteers = vi.fn(() => { controller.abort(); return []; });
    const events = await collect(run(budget, {
      attemptPhase: "delegation", provider: { name: "mock", stream }, signal: controller.signal, drainSteers,
    }));
    expect(drainSteers).toHaveBeenCalledExactlyOnceWith({ final: true, canContinue: false });
    expect(events).toEqual([{ type: "error", error: new Error("Aborted") }]);
    expect(stream).not.toHaveBeenCalled();
    expect(budget.remaining).toBe(2);
  });

  it.each(["refund", "abort", "error"] as const)("settles contended child continuations on %s", async outcome => {
    const budget = { remaining: 4, total: 4 };
    const controller = new AbortController();
    const failure = new Error("drain failed");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const drainSteers = vi.fn(async (options) => {
      if (options.final && options.canContinue) {
        await held;
        if (outcome === "error") throw failure;
      }
      return [];
    });
    const owner = collect(run(budget, { attemptLedger: scopedChild, drainSteers })).catch(error => error as unknown);
    const stream = vi.fn(async function* () { yield* answer("child done"); });
    let waiter: Promise<AgentEvent[]> | undefined;
    try {
      await vi.waitFor(() => expect(drainSteers).toHaveBeenCalledWith({ final: true, canContinue: true }));
      expect(budget.remaining).toBe(2);
      waiter = collect(run(budget, { attemptLedger: scopedChild, signal: controller.signal, provider: { name: "mock", stream } }));
      expect(stream).not.toHaveBeenCalled();
      if (outcome === "abort") {
        controller.abort();
        expect((await waiter).at(-1)).toEqual({ type: "error", error: new Error("Aborted") });
        expect(stream).not.toHaveBeenCalled();
      }
    } finally {
      release();
      await Promise.all([owner, waiter]);
    }
    if (outcome === "error") expect(await owner).toBe(failure);
    if (outcome === "abort") expect(budget.remaining).toBe(3); // Owner's unused slot was refunded.
    else {
      expect((await waiter)?.at(-1)).toEqual({ type: "turn_complete", stepLimit: 4 });
      expect(stream).toHaveBeenCalledTimes(1);
      expect(budget.remaining).toBe(2);
    }
  });

  it.each([3, 4])("charges optional child compaction only above the floor (total %i)", async total => {
    const budget = { remaining: total, total };
    const conversation = new ConversationState();
    vi.spyOn(conversation, "compactIfNeeded").mockImplementation(async (_force, summarize) => {
      await summarize?.([]);
      return { compacted: true, droppedCount: 1 };
    });
    const stream = vi.fn(async function* () { yield* answer("done"); });
    await collect(run(budget, { attemptLedger: scopedChild, provider: { name: "mock", stream }, conversation }));
    expect(stream.mock.calls).toHaveLength(total - 2);
    if (total === 4) expect(stream).toHaveBeenNthCalledWith(1, expect.objectContaining({ systemPrompt: SUMMARY_SYSTEM_PROMPT }));
    expect(budget.remaining).toBe(2);
  });
});
