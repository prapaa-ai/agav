import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationState } from "../agent/conversation.js";
import { runAgentLoop } from "../agent/loop.js";
import { resolveOptimizationPolicy } from "../agent/optimization.js";
import type { AgavConfig } from "../config/config.js";
import type { StreamParams } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { createSubagentTool } from "../tools/subagent.js";

// Serialized HEAD schema: cover descriptions and insertion order as well as keys.
const baseline = '{"name":"subagent","description":"Spawn an independent subagent to handle a self-contained task. The subagent runs its own agent loop with access to all tools (files, shell, search, etc.) but has its own conversation context. Use this when a task can be decomposed into independent pieces that can run in parallel. Provide all necessary context in the task description — the subagent cannot ask follow-up questions. Returns the subagent\'s final response.","inputSchema":{"type":"object","properties":{"title":{"type":"string","description":"A short, action-oriented label describing what this subagent does (e.g. \'Analyzing dependencies\', \'Fixing auth validation\', \'Writing unit tests\'). Shown to the user as a progress indicator."},"task":{"type":"string","description":"A clear, self-contained description of what the subagent should accomplish. Include file paths, function names, and any context needed."},"model":{"type":"string","description":"Only set this when the user explicitly requested a different model. Omit to use the active model. The requested model must exist."}},"required":["title","task"]}}';
const model = "main-2026-01-01";
const child = "mini-2026-01-01";
function row(id: string, rate: number) {
  return {
    provider: "openai", model: id, effort: "medium", immutable: true, available: true,
    expiresAt: "2099-01-01T00:00:00Z", contextWindow: 32000, maxOutputTokens: 2048, tools: [],
    inputUsdPerMillion: rate, outputUsdPerMillion: rate,
    classes: { extraction: { trials: 100, lower95: 0.95, calibration: "fixture" } },
  };
}
function setRoutes(...rows: unknown[]) {
  vi.stubEnv("AGAV_LEAN_ROUTES", JSON.stringify(rows));
}

function harness({ mode = "lean", headless = false, changeRoutes, callTool = false }: {
  mode?: "lean" | "unset";
  headless?: boolean;
  changeRoutes?: () => void;
  callTool?: boolean;
} = {}) {
  const config = { provider: "openai", model, effort: "medium", maxTokens: 512, permissionMode: "auto-accept" } as AgavConfig;
  const toolRegistry = new ToolRegistry();
  const budget = { remaining: 8, total: 8 };
  const enqueue = vi.fn(async () => "no" as const);
  let called = false;
  const stream = vi.fn(async function* (params: StreamParams) {
    if (callTool && !called && params.systemPrompt === "parent") {
      called = true;
      changeRoutes?.();
      yield { type: "tool_call_start", toolCallId: "sa-test", toolName: "subagent" } as const;
      yield { type: "tool_call_delta", toolCallId: "sa-test", argsJson: JSON.stringify({
        title: "Extract value", task: "Return the value of item: mango", task_type: "extraction", complexity: "low", headless: false,
      }) } as const;
    } else {
      yield { type: "text_delta", text: "done" } as const;
    }
  });
  const provider = { name: "openai", stream };
  const subagent = createSubagentTool({
    provider, parentToolRegistry: toolRegistry, getProviderConfig: () => config,
    getConfig: () => ({ model: config.model, effort: config.effort, systemPrompt: "parent", permissionMode: config.permissionMode, iterationsBudget: budget }),
    confirmationQueue: { enqueue, rejectBySubagentId: vi.fn() },
    onProgressUpdate: vi.fn(), onTokenUsage: vi.fn(), getSignal: () => undefined,
  });
  const execute = vi.spyOn(subagent, "execute");
  toolRegistry.registerBuiltin(subagent);
  async function run() {
    const conversation = new ConversationState();
    conversation.addUserMessage("test");
    for await (const _ of runAgentLoop({
      provider, conversation, toolRegistry, model, effort: "medium", systemPrompt: "parent", headless,
      permissionMode: "auto-accept", iterationsBudget: budget,
      optimizationPolicy: resolveOptimizationPolicy({}, mode === "unset" ? undefined : mode),
    })) { /* consume */ }
    return stream.mock.calls.filter(([params]) => params.systemPrompt === "parent")
      .map(([params]) => JSON.stringify(params.tools?.find(schema => schema.name === "subagent")));
  }
  return { run, enqueue, subagent, toolRegistry, execute };
}

beforeEach(() => {
  vi.stubEnv("AGAV_LEAN_DISABLE", "");
  setRoutes(row(model, 10), row(child, 1));
});
afterEach(() => vi.unstubAllEnvs());

describe("per-loop subagent schema", () => {
  it.each(["unset", "absent", "wrong primary", "wrong effort", "primary only", "invalid", "stale", "disabled"] as const)(
    "sends the exact HEAD schema for %s", async reason => {
      if (reason === "absent") vi.stubEnv("AGAV_LEAN_ROUTES", undefined);
      if (reason === "wrong primary") setRoutes(row("different-2026-01-01", 10), row(child, 1));
      if (reason === "wrong effort") setRoutes({ ...row(model, 10), effort: "high" }, row(child, 1));
      if (reason === "primary only") setRoutes(row(model, 10));
      if (reason === "invalid") setRoutes(row(model, 10), row(child, 1), row(child, 1));
      if (reason === "stale") setRoutes(row(model, 10), { ...row(child, 1), expiresAt: "2020-01-01T00:00:00Z" });
      if (reason === "disabled") vi.stubEnv("AGAV_LEAN_DISABLE", "routing");
      const h = harness({ mode: reason === "unset" ? reason : "lean" });
      expect(await h.run()).toEqual([baseline]);
    },
  );

  it("only augments the live Lean request and requires exact approval", async () => {
    const h = harness({ callTool: true });
    expect(h.toolRegistry.getSchemas().map(schema => JSON.stringify(schema))).toEqual([baseline]);
    const schemas = await h.run();
    expect(Object.keys(JSON.parse(schemas[0]!).inputSchema.properties)).toEqual([
      "title", "task", "model", "task_type", "complexity", "required_tools", "reuse_inflight",
    ]);
    expect(schemas).toEqual([schemas[0], schemas[0]]);
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      toolName: "subagent_model", explicitApprovalOnly: true, input: expect.objectContaining({ model: child }),
    }), undefined);
    expect(h.toolRegistry.getSchemas().map(schema => JSON.stringify(schema))).toEqual([baseline]);
  });

  it("keeps the selected schema stable but never selects from a changed snapshot mid-loop", async () => {
    const h = harness({ callTool: true, changeRoutes: () => setRoutes(row(model, 10), row("replacement-2026-01-01", 1)) });
    const schemas = await h.run();
    expect(schemas[0]).toContain('"task_type"');
    expect(schemas).toEqual([schemas[0], schemas[0]]);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("does not enable routing mid-loop when a snapshot appears later", async () => {
    vi.stubEnv("AGAV_LEAN_ROUTES", undefined);
    const h = harness({ callTool: true, changeRoutes: () => setRoutes(row(model, 10), row(child, 1)) });
    expect(await h.run()).toEqual([baseline, baseline]);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("passes trusted headless context and never asks for automatic approval", async () => {
    const h = harness({ headless: true, callTool: true });
    expect(await h.run()).toEqual([baseline, baseline]);
    expect(h.execute).toHaveBeenCalledWith(expect.objectContaining({ headless: false }), expect.objectContaining({ headless: true }));
    expect(h.enqueue).not.toHaveBeenCalled();
  });
});
