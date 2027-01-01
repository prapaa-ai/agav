import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../commands/model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../commands/model.js")>();
  return { ...actual, fetchAvailableModels: vi.fn() };
});
vi.mock("../agent/loop.js", () => ({ runAgentLoop: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: vi.fn() }));
vi.mock("../utils/worktree.js", () => ({
  createWorktree: vi.fn(() => Promise.resolve(null)),
  removeWorktree: vi.fn(() => Promise.resolve()),
  applyWorktreeChanges: vi.fn(() => Promise.resolve({ applied: true })),
}));
vi.mock("../commands/steer.js", () => ({
  formatSteersForPrompt: vi.fn(() => ""),
  createSteerQueue: () => ({ drain: () => [], dispose: vi.fn() }),
}));

import { fetchAvailableModels } from "../commands/model.js";
import { runAgentLoop, type AgentEvent, type LoopParams } from "../agent/loop.js";
import { createProvider } from "../providers/registry.js";
import { FailoverProvider } from "../providers/failover.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import type { AgavConfig } from "../config/config.js";
import { createSubagentTool, type SubagentToolDeps } from "../tools/subagent.js";
import { ToolRegistry } from "../tools/registry.js";

type ConfirmEnqueue = SubagentToolDeps["confirmationQueue"]["enqueue"];

interface Harness {
  tool: ReturnType<typeof createSubagentTool>;
  enqueue: ReturnType<typeof vi.fn<ConfirmEnqueue>>;
  configs: AgavConfig[];
  fallbackModels: string[];
  loops: LoopParams[];
}

const CHILD_MODEL = "vertex/gemini-3.6-flash";
const FALLBACK_MODEL = "openai:backup-model";

function makeHarness(fallbackDecision: "yes" | "no", configOverrides: Partial<AgavConfig> = {}): Harness {
  const configs: AgavConfig[] = [];
  const fallbackModels: string[] = [];
  const loops: LoopParams[] = [];

  // An approved child whose first response is a pre-content 429. It must never
  // reach the configured fallback unless that route was approved separately.
  const rateLimited: LLMProvider = {
    name: "vertex-ai",
    async *stream(): AsyncIterable<StreamEvent> {
      yield { type: "error", error: Object.assign(new Error("HTTP 429: rate limit"), { status: 429 }) };
    },
  };
  const unapprovedFallback: LLMProvider = {
    name: "openai",
    async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
      fallbackModels.push(params.model);
      yield { type: "text_delta", text: "running on an unapproved route" };
    },
  };

  vi.mocked(createProvider).mockImplementation((config: AgavConfig): LLMProvider => {
    configs.push(config);
    if (!config.fallbackModel) return rateLimited;
    return new FailoverProvider({
      primary: rateLimited,
      fallback: unapprovedFallback,
      fallbackModel: config.fallbackModel,
    });
  });
  vi.mocked(runAgentLoop).mockImplementation((params: LoopParams): AsyncGenerator<AgentEvent> => {
    loops.push(params);
    return (async function* (): AsyncGenerator<AgentEvent> {
      yield { type: "assistant_message_complete", text: "done" };
    })();
  });
  vi.mocked(fetchAvailableModels).mockResolvedValue({
    models: [{ id: CHILD_MODEL, provider: "vertex-ai", contextWindow: 256_000 }],
    warnings: [],
  });

  const enqueue = vi.fn<ConfirmEnqueue>(async (item) =>
    item.input.fallbackFor === undefined ? "yes" : fallbackDecision);
  const providerConfig: AgavConfig = {
    provider: "anthropic",
    model: "active-model",
    effort: "medium",
    maxTokens: 1000,
    maxIterations: 2,
    errorRetries: 0,
    permissionMode: "auto-accept",
    anthropicApiKey: "parent-key",
    openaiApiKey: "fallback-key",
    vertexAICredentialsPath: "/tmp/vertex.json",
    fallbackModel: FALLBACK_MODEL,
    ...configOverrides,
  };
  const tool = createSubagentTool({
    provider: { name: "anthropic" } as LLMProvider,
    parentToolRegistry: new ToolRegistry(),
    getConfig: () => ({
      model: "active-model",
      systemPrompt: "test prompt",
      permissionMode: "auto-accept",
      effort: "medium",
      iterationsBudget: { remaining: 2, total: 2 },
    }),
    getProviderConfig: () => structuredClone(providerConfig),
    confirmationQueue: { enqueue, rejectBySubagentId: vi.fn() },
    onProgressUpdate: vi.fn(),
    onTokenUsage: vi.fn(),
    getSignal: () => undefined,
  });
  return { tool, enqueue, configs, fallbackModels, loops };
}

async function spawn(h: Harness): Promise<LoopParams> {
  const result = await h.tool.execute({ title: "inspect", task: "inspect the module", model: "gemini-3.6-flash" });
  expect(result.isError, String(result.output)).toBe(false);
  const loop = h.loops.at(-1);
  if (!loop) throw new Error("subagent loop was not started");
  return loop;
}

async function drive(loop: LoopParams): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of loop.provider.stream({ model: loop.model, messages: [], systemPrompt: "test" })) {
    events.push(event);
  }
  return events;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("explicit subagent_model fallback authorization", () => {
  it("does not inherit the configured fallback when only the child route was approved", async () => {
    const h = makeHarness("no");

    const loop = await spawn(h);
    expect(h.configs.at(-1)).toMatchObject({
      provider: "vertex-ai",
      model: CHILD_MODEL,
      fallbackModel: undefined,
    });

    const events = await drive(loop);
    expect(events.some(event => event.type === "failover")).toBe(false);
    expect(h.fallbackModels).toEqual([]);
    expect(events.some(event => event.type === "error")).toBe(true);
  });

  it("prompts for the fallback route and keeps it when separately approved", async () => {
    const h = makeHarness("yes");

    await spawn(h);

    expect(h.enqueue).toHaveBeenCalledTimes(2);
    expect(h.enqueue).toHaveBeenNthCalledWith(2, expect.objectContaining({
      toolName: "subagent_model",
      explicitApprovalOnly: true,
      input: expect.objectContaining({
        provider: "openai",
        model: "backup-model",
        activeModel: CHILD_MODEL,
        fallbackFor: `vertex-ai:${CHILD_MODEL}`,
      }),
    }), undefined);
    expect(h.configs.at(-1)).toMatchObject({ fallbackModel: FALLBACK_MODEL });
  });

  it("keeps a fallback that resolves to the approved route without a second prompt", async () => {
    const h = makeHarness("no", {
      provider: "vertex-ai",
      model: "active-model",
      anthropicApiKey: undefined,
      fallbackModel: CHILD_MODEL,
    });

    await spawn(h);

    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.configs.at(-1)).toMatchObject({ fallbackModel: CHILD_MODEL });
  });
});
