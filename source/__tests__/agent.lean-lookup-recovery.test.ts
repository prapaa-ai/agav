import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationState } from "../agent/conversation.js";
import { runAgentLoop, type AgentEvent, type LoopParams } from "../agent/loop.js";
import { resolveOptimizationPolicy } from "../agent/optimization.js";
import type { StreamEvent } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ToolResult } from "../tools/types.js";

const missing = { output: "ENOENT: no such file or directory", isError: true };
const ok = { output: "ok", isError: false };
const read = (args = '{"path":"src/main.ts","start_line":1}') => ["read_file", args] as const;
const recovery = "Lean lookup recovery";

async function scenario(
  batches: ReadonlyArray<ReadonlyArray<readonly [string, string]>>,
  {
    mode = "lean", reads = [], overrides = {}, builtin = true, extra = {},
  }: {
    mode?: "lean" | "default";
    reads?: ToolResult[];
    overrides?: Partial<LoopParams>;
    builtin?: boolean;
    extra?: Record<string, () => ToolResult>;
  } = {},
) {
  const execute = vi.fn(async () => reads.shift() ?? missing);
  const toolRegistry = new ToolRegistry();
  const lookup = { schema: { name: "read_file", description: "mock", inputSchema: { type: "object" } }, execute };
  if (builtin) toolRegistry.registerBuiltin(lookup);
  else toolRegistry.register(lookup);
  for (const [name, result] of Object.entries(extra)) {
    toolRegistry.registerBuiltin({ schema: { name, description: "mock", inputSchema: { type: "object" } }, execute: async () => result() });
  }
  let round = 0;
  const stream = vi.fn(async function* (): AsyncGenerator<StreamEvent> {
    const batch = batches[round++];
    if (batch) {
      for (const [i, [toolName, argsJson]] of batch.entries()) {
        const toolCallId = `${round}-${i}`;
        yield { type: "tool_call_start", toolCallId, toolName };
        yield { type: "tool_call_delta", toolCallId, argsJson };
      }
    }
    yield { type: "message_end", stopReason: batch ? "tool_use" : "end_turn" };
  });
  const conversation = new ConversationState();
  conversation.addUserMessage("Inspect the workspace");
  const budget = { remaining: 20, total: 20 };
  const events: AgentEvent[] = [];
  for await (const event of runAgentLoop({
    conversation, toolRegistry, provider: { name: "mock", stream }, model: "mock", permissionMode: "auto-accept",
    optimizationPolicy: resolveOptimizationPolicy({}, mode === "default" ? undefined : mode), iterationsBudget: budget,
    ...overrides,
  })) events.push(event);
  const messages = conversation.getMessages();
  return {
    execute, stream, budget,
    events: events.filter(e => e.type === "tool_result"),
    results: messages.flatMap(m => m.content.filter(b => b.type === "tool_result")),
    prompts: messages.filter(m => m.internal).flatMap(m => m.content.map(b => b.text ?? "")),
  };
}

describe("Lean lookup recovery", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("guides after two equivalent failures and bounds later repeats without changing the error or ID", async () => {
    const { execute, stream, budget, events, results, prompts } = await scenario([
      [read()], [read('{"start_line":1,"path":"src/main.ts"}')], [read(), read()], [read()],
    ]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(stream).toHaveBeenCalledTimes(5);
    expect(budget.remaining).toBe(15);
    expect(prompts).toEqual([expect.stringContaining("active workspace")]);
    expect(events.map(e => [e.toolCallId, e.isError])).toEqual([
      ["1-0", true], ["2-0", true], ["3-0", true], ["3-1", true], ["4-0", true],
    ]);
    expect(results.map(b => [b.toolCallId, b.isError, b.toolResult])).toEqual(
      events.map(e => [e.toolCallId, e.isError, e.output]),
    );
    expect(events.slice(0, 2).map(e => e.output)).toEqual([missing.output, missing.output]);
    for (const event of events.slice(2)) {
      expect(event.output).toContain("Skipped");
      expect(event.output).toContain(missing.output);
    }
  });

  it("learns only after parallel results settle and lets a check after another tool run fresh", async () => {
    const { execute, events, prompts } = await scenario([
      [read(), read()], [read()], [["list_directory", "{}"]], [read()],
    ], { reads: [missing, missing, ok], extra: { list_directory: () => ok } });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(prompts.filter(prompt => prompt.includes(recovery))).toHaveLength(1);
    expect(events.find(event => event.toolCallId === "2-0")?.output).toContain("Skipped");
    expect(events.at(-1)).toMatchObject({ toolCallId: "4-0", output: "ok", isError: false });
  });

  it.each(["default"] as const)("does not suppress repeats in %s mode", async mode => {
    const { execute, prompts } = await scenario([[read()], [read()], [read()], [read()]], { mode });
    expect(execute).toHaveBeenCalledTimes(4);
    expect(prompts.some(prompt => prompt.includes(recovery))).toBe(false);
  });

  it.each(["recovery", "all"])("restores baseline repeat handling with AGAV_LEAN_DISABLE=%s", async disable => {
    const batches = [[read()], [read()], [read()], [read()]];
    const baseline = await scenario(batches, { mode: "default" });
    vi.stubEnv("AGAV_LEAN_DISABLE", disable);
    const disabled = await scenario(batches);
    expect(disabled.execute).toHaveBeenCalledTimes(4);
    expect(disabled.events).toEqual(baseline.events);
    expect(disabled.prompts).toEqual(baseline.prompts);
  });

  it("lets a mixed batch and later fresh checks run, including alongside an edit", async () => {
    const check = vi.fn(() => ok);
    const { execute, events } = await scenario([
      [read()], [read()], [["edit_file", "{}"], read()], [["run_command", '{"command":"check"}']], [read()],
    ], { reads: [missing, missing, missing, ok], extra: { edit_file: () => ok, run_command: check } });
    expect(execute).toHaveBeenCalledTimes(4);
    expect(check).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ output: ok.output, isError: false });
  });

  it("clears evidence on a different lookup or a mixed batch, regardless of result order", async () => {
    const { execute, prompts } = await scenario([
      [read()], [read(), ["list_directory", "{}"]], [read()], [read('{"path":"other.ts"}')], [read()],
    ], { extra: { list_directory: () => ok } });
    expect(execute).toHaveBeenCalledTimes(5);
    expect(prompts.some(prompt => prompt.includes(recovery))).toBe(false);
  });

  it("does not count changed diagnostics or a success as equivalent failures", async () => {
    const { execute, prompts } = await scenario([[read()], [read()], [read()], [read()], [read()]], {
      reads: [missing, { ...missing, output: "ENOTDIR: not a directory" }, ok, missing, ok],
    });
    expect(execute).toHaveBeenCalledTimes(5);
    expect(prompts.some(prompt => prompt.includes(recovery))).toBe(false);
  });

  it("does not suppress malformed input, an untrusted namesake, or a path denial", async () => {
    for (const [call, options] of [
      [read('{"path":'), {}],
      [read(), { builtin: false }],
      [read(), { reads: Array<ToolResult>(3).fill({ output: "Access denied: protected credential path", isError: true }) }],
    ] as const) {
      const { execute, prompts } = await scenario([[call], [call], [call]], options);
      expect(execute).toHaveBeenCalledTimes(3);
      expect(prompts.some(prompt => prompt.includes(recovery))).toBe(false);
    }
  });

  it.each([undefined, "all"])("keeps user denials in force with AGAV_LEAN_DISABLE=%s", async disable => {
    vi.stubEnv("AGAV_LEAN_DISABLE", disable);
    const confirmTool = vi.fn(async () => "no" as const);
    const { execute, events, prompts } = await scenario([[read()], [read()], [read()]], {
      overrides: { permissionMode: "ask", toolGate: { safeTools: new Set() }, confirmTool },
    });
    expect(confirmTool).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(events.map(e => e.toolCallId)).toEqual(["1-0", "2-0", "3-0"]);
    expect(events[1]?.output).toContain("already denied");
    expect(prompts.some(prompt => prompt.includes(recovery))).toBe(false);
  });
});
