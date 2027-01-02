import { describe, expect, it, vi } from "vitest";

const createdConfigs = vi.hoisted(() => [] as import("../config/config.js").AgavConfig[]);

vi.mock("../agent/loop.js", () => ({ runAgentLoop: vi.fn() }));
vi.mock("../providers/registry.js", async () => {
  const { FailoverProvider } = await import("../providers/failover.js");
  const { resolveFallbackRoute } = await import("../config/fallback.js");
  type LLMProvider = import("../providers/types.js").LLMProvider;
  type StreamParams = import("../providers/types.js").StreamParams;
  type StreamEvent = import("../providers/types.js").StreamEvent;

  function makeAdapter(name: string): LLMProvider {
    return {
      name,
      async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
        if (name === "anthropic") {
          yield { type: "error", error: Object.assign(new Error("HTTP 429: rate limit"), { status: 429 }) };
          return;
        }
        yield { type: "text_delta", text: `done on ${name}/${params.model}` };
      },
    };
  }

  return {
    createProvider: (config: import("../config/config.js").AgavConfig): LLMProvider => {
      createdConfigs.push(config);
      const primary = makeAdapter(config.provider);
      const spec = config.fallbackModel?.trim();
      if (!spec) return primary;
      const route = resolveFallbackRoute(config, spec);
      if (route.provider === config.provider && route.model === config.model) return primary;
      const fallback = route.provider === config.provider ? primary : makeAdapter(route.provider);
      return new FailoverProvider({ primary, fallback, fallbackModel: route.model });
    },
  };
});
vi.mock("../utils/worktree.js", () => ({
  createWorktree: vi.fn(async () => null),
  removeWorktree: vi.fn(async () => {}),
  applyWorktreeChanges: vi.fn(async () => ({ applied: true })),
}));
vi.mock("../commands/steer.js", () => ({
  formatSteersForPrompt: vi.fn(() => ""),
  createSteerQueue: () => ({ drain: () => [], dispose: vi.fn() }),
}));

import { runAgentLoop, type AgentEvent, type LoopParams } from "../agent/loop.js";
import { FailoverProvider } from "../providers/failover.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import type { AgavConfig } from "../config/config.js";
import type { SubagentProgress } from "../agent/subagent-types.js";
import { createSubagentTool, type SubagentToolDeps } from "../tools/subagent.js";
import { ToolRegistry } from "../tools/registry.js";

const providerConfig: AgavConfig = {
  provider: "anthropic",
  model: "active-main",
  anthropicApiKey: "sk-ant-test",
  openaiApiKey: "sk-test",
  fallbackModel: "openai:backup-model",
  effort: "medium",
  maxTokens: 1000,
  maxIterations: 4,
  errorRetries: 0,
  permissionMode: "auto-accept",
};

function makeAdapter(name: string, onDispatch: (params: StreamParams) => void): LLMProvider {
  return {
    name,
    async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
      onDispatch(params);
      if (name === "anthropic") {
        yield { type: "error", error: Object.assign(new Error("HTTP 429: rate limit"), { status: 429 }) };
        return;
      }
      yield { type: "text_delta", text: `done on ${name}/${params.model}` };
    },
  };
}

function harness() {
  const parentDispatches: { provider: string; model: string }[] = [];
  const parentPrimary = makeAdapter("anthropic", params => parentDispatches.push({ provider: "anthropic", model: params.model }));
  const parentBackup = makeAdapter("openai", params => parentDispatches.push({ provider: "openai", model: params.model }));
  const parentProvider = new FailoverProvider({
    primary: parentPrimary, fallback: parentBackup, fallbackModel: "backup-model",
  });
  const updates: SubagentProgress[][] = [];
  const loops: LoopParams[] = [];

  vi.mocked(runAgentLoop).mockImplementation((params: LoopParams): AsyncGenerator<AgentEvent> => {
    loops.push(params);
    return (async function* (): AsyncGenerator<AgentEvent> {
      const text: string[] = [];
      for await (const event of params.provider.stream({
        model: params.model,
        messages: [],
        systemPrompt: params.systemPrompt,
      })) {
        if (event.type === "failover") yield event;
        if (event.type === "text_delta") text.push(event.text);
      }
      yield { type: "assistant_message_complete", text: text.join("") };
    })();
  });

  const deps: SubagentToolDeps = {
    provider: parentProvider,
    parentToolRegistry: new ToolRegistry(),
    getConfig: () => ({
      model: providerConfig.model,
      systemPrompt: "parent prompt",
      permissionMode: "auto-accept",
      effort: "medium",
      iterationsBudget: { remaining: 4, total: 4 },
    }),
    getProviderConfig: () => structuredClone(providerConfig),
    confirmationQueue: { enqueue: vi.fn<SubagentToolDeps["confirmationQueue"]["enqueue"]>(async () => "yes"), rejectBySubagentId: vi.fn() },
    onProgressUpdate: (states) => updates.push(states),
    onTokenUsage: vi.fn(),
    getSignal: () => undefined,
  };
  return { tool: createSubagentTool(deps), parentProvider, parentDispatches, updates, loops };
}

describe("default subagent route isolation", () => {
  it("keeps the parent's sticky route untouched and shows the child's effective model", async () => {
    createdConfigs.length = 0;
    const h = harness();
    const result = await h.tool.execute({ title: "Check", task: "inspect module" });
    expect(result.isError, String(result.output)).toBe(false);
    expect(result.output).toContain("done on openai/backup-model");

    expect(createdConfigs).toEqual([expect.objectContaining({
      provider: "anthropic",
      model: "active-main",
      fallbackModel: "openai:backup-model",
    })]);
    expect(h.loops[0]!.provider).not.toBe(h.parentProvider);
    expect(h.parentProvider.projectRoute!("active-main")).toEqual({ provider: "anthropic", model: "active-main" });
    expect(h.parentDispatches).toEqual([]);

    const snapshots = h.updates.flat();
    const failover = snapshots.find(s => s.notice?.includes("Failover activated"));
    expect(failover?.model).toBe("backup-model");
    expect(failover?.notice).toContain("openai/backup-model");

    // The next parent request must disclose its own transition via a failover event.
    const parentEvents: StreamEvent[] = [];
    for await (const event of h.parentProvider.stream({
      model: "active-main",
      messages: [],
      systemPrompt: "parent prompt",
    })) parentEvents.push(event);
    expect(parentEvents.some(e => e.type === "failover")).toBe(true);
    expect(h.parentDispatches).toEqual([
      { provider: "anthropic", model: "active-main" },
      { provider: "openai", model: "backup-model" },
    ]);
  });

  it("isolates concurrent default siblings from each other and from the parent", async () => {
    const h = harness();
    const [first, second] = await Promise.all([
      h.tool.execute({ title: "First", task: "inspect first module" }),
      h.tool.execute({ title: "Second", task: "inspect second module" }),
    ]);
    expect(first.isError, String(first.output)).toBe(false);
    expect(second.isError, String(second.output)).toBe(false);
    expect(h.loops).toHaveLength(2);
    expect(h.loops[0]!.provider).not.toBe(h.parentProvider);
    expect(h.loops[1]!.provider).not.toBe(h.parentProvider);
    expect(h.loops[0]!.provider).not.toBe(h.loops[1]!.provider);
    expect(h.parentDispatches).toEqual([]);
    expect(h.parentProvider.projectRoute!("active-main")).toEqual({ provider: "anthropic", model: "active-main" });
    const notices = h.updates.flat().filter(s => s.notice?.includes("Failover activated"));
    expect(new Set(notices.map(n => n.id)).size).toBe(2);
    expect(notices.every(n => n.model === "backup-model")).toBe(true);
  });
});
