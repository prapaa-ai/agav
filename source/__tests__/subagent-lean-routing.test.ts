import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leanRoutingStatus, selectLeanRoute } from "../agent/lean-routing.js";
import { runAgentLoop } from "../agent/loop.js";
import { fetchAvailableModels } from "../commands/model.js";
import type { AgavConfig } from "../config/config.js";
import { createProvider } from "../providers/registry.js";
import { fileReadTool } from "../tools/file-read.js";
import { ToolRegistry } from "../tools/registry.js";
import { createSubagentTool } from "../tools/subagent.js";
import { createWorktree } from "../utils/worktree.js";

vi.mock("../agent/loop.js", () => ({ runAgentLoop: vi.fn() }));
vi.mock("../commands/model.js", () => ({ fetchAvailableModels: vi.fn(), findMatchingModels: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: vi.fn() }));
vi.mock("../utils/worktree.js", () => ({ createWorktree: vi.fn(), removeWorktree: vi.fn(), applyWorktreeChanges: vi.fn() }));

const lean = { version: 1, mode: "lean", source: "session" } as const;
const extract = { title: "Extract value", task: "Return the value of item: mango", task_type: "extraction", complexity: "low" };
const primary = "main-2026-01-01";
const small = "mini-2026-01-01";
const expiresAt = "2026-01-02T00:00:00Z";
const evidence = { trials: 100, lower95: 0.94, calibration: "fixture-v1" };
function row(model: string, rate: number) {
  return {
    provider: "openai", model, immutable: true, available: true, effort: "medium", expiresAt,
    contextWindow: 32_768, maxOutputTokens: 2048, tools: ["read_file"],
    inputUsdPerMillion: rate, outputUsdPerMillion: rate,
    classes: { extraction: { ...evidence }, search: { ...evidence } },
  };
}
const baseline = row(primary, 10);
const cheap = row(small, 1);
function routes(...rows: unknown[]) {
  vi.stubEnv("AGAV_LEAN_ROUTES", JSON.stringify(rows));
}
const request = {
  provider: "openai", model: primary, effort: "medium", taskClass: "extraction",
  tools: [], inputTokens: 100, outputTokens: 100, permitted: () => true,
} as const;

function harness() {
  const parent = { name: "openai", stream: vi.fn() };
  const config = {
    provider: "openai", model: primary, effort: "medium", maxTokens: 512,
    openaiApiKey: "fixture-credential", errorRetries: 0, permissionMode: "auto-accept",
  } as AgavConfig;
  const parentToolRegistry = new ToolRegistry();
  parentToolRegistry.registerBuiltin(fileReadTool);
  const shell = vi.fn();
  parentToolRegistry.registerBuiltin({ schema: { name: "run_command", description: "shell", inputSchema: {} }, execute: shell });
  const enqueue = vi.fn<Parameters<typeof createSubagentTool>[0]["confirmationQueue"]["enqueue"]>(async () => "yes");
  const budget = { remaining: 8, total: 8 };
  const signal = new AbortController();
  const tool = createSubagentTool({
    provider: parent, parentToolRegistry,
    getConfig: () => ({ model: config.model, effort: config.effort, systemPrompt: "fixture", permissionMode: config.permissionMode, iterationsBudget: budget }),
    getProviderConfig: () => config,
    confirmationQueue: { enqueue, rejectBySubagentId: vi.fn() },
    getSignal: () => signal.signal, onProgressUpdate: vi.fn(), onTokenUsage: vi.fn(),
  });
  return { tool, enqueue, config, parent, parentToolRegistry, shell, budget, signal };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubEnv("AGAV_LEAN_DISABLE", "");
  routes(baseline, cheap);
  vi.mocked(createProvider).mockImplementation(() => ({ name: "openai", stream: vi.fn(), getContextWindow: vi.fn() }));
  vi.mocked(runAgentLoop).mockImplementation(async function* () {
    yield { type: "assistant_message_complete", text: "finished" };
  });
});

afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("trusted route selection", () => {
  it("ranks only comparable, fresh, same-provider and same-effort routes with deterministic ties", () => {
    routes(baseline, cheap, row("aaa-2026-01-01", 1), { ...row("other-2026-01-01", 0.01), provider: "anthropic" },
      { ...row("fast-2026-01-01", 0.01), effort: "low" }, { ...row("down-2026-01-01", 0.01), available: false },
      { ...row("old-2026-01-01", 0.01), expiresAt: "2026-01-01T00:00:00Z" });
    expect(selectLeanRoute(request, lean)?.model).toBe("aaa-2026-01-01");
    expect(selectLeanRoute({ ...request, permitted: (model: string) => model !== "aaa-2026-01-01" }, lean)?.model).toBe(small);
    expect(selectLeanRoute({ ...request, taskClass: "search", tools: ["list_directory"] }, lean)).toBeUndefined();
    expect(selectLeanRoute({ ...request, inputTokens: 33_000 }, lean)).toBeUndefined();
    expect(selectLeanRoute({ ...request, outputTokens: 2049 }, lean)).toBeUndefined();
  });

  it.each([
    { ...cheap, inputUsdPerMillion: 9, outputUsdPerMillion: 9 },
    { ...cheap, classes: { search: evidence } },
    { ...cheap, classes: { extraction: { ...evidence, calibration: "different" } } },
    { ...cheap, classes: { extraction: { ...evidence, trials: 3 } } },
    { ...cheap, classes: { extraction: { ...evidence, lower95: 0.89 } } },
  ])("does not route when the evidence or recovery-adjusted savings are insufficient", candidate => {
    routes(baseline, candidate);
    expect(selectLeanRoute(request, lean)).toBeUndefined();
  });

  it("rejects alias selectors, ambiguity, stale baselines and malformed rates; status stays local", () => {
    expect(leanRoutingStatus("openai", primary, "medium")).toMatch(/pool size: 2/);
    for (const rows of [[baseline, cheap, cheap], [baseline, { ...cheap, model: "vendor/latest" }],
      [baseline, { ...cheap, inputUsdPerMillion: 0 }], [{ ...baseline, expiresAt: "2025-01-01T00:00:00Z" }, cheap]]) {
      routes(...rows);
      expect(selectLeanRoute(request, lean)).toBeUndefined();
      expect(leanRoutingStatus("openai", primary)).toMatch(/^Routing: off/);
    }
    expect(fetchAvailableModels).not.toHaveBeenCalled();
  });
});

describe("automatic Lean delegation", () => {
  it("asks for the exact route, passes the same effort, and dispatches without catalog or write tools", async () => {
    const h = harness();
    expect(await h.tool.execute(extract, { optimizationPolicy: lean })).toEqual({ output: "finished", isError: false });
    expect(h.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "subagent_model", explicitApprovalOnly: true,
      input: { title: extract.title, provider: "openai", model: small, activeModel: primary, effort: "medium" },
    }), h.signal.signal);
    expect(createProvider).toHaveBeenCalledWith({ ...h.config, model: small });
    const params = vi.mocked(runAgentLoop).mock.calls[0]![0];
    expect(params).toMatchObject({ model: small, effort: "medium", maxTokens: 512 });
    expect(params.conversation.getContextWindow()).toBe(32_768);
    expect(params.provider.getContextWindow).toBeUndefined();
    expect(params.systemPrompt).not.toContain("fixture-v1");
    expect(params.toolRegistry.list()).toEqual([]);
    expect(fetchAvailableModels).not.toHaveBeenCalled();
    expect(createWorktree).not.toHaveBeenCalled();
  });

  it("supports shipped text lookup tools and does not copy shell, external services or shadow tools", async () => {
    const h = harness();
    const agent = { schema: { name: "mcp_external", description: "external", inputSchema: {} }, execute: vi.fn(), mcpServerName: "example" };
    h.parentToolRegistry.register(agent);
    const lookup = { ...extract, task_type: "search", required_tools: ["read_file"], task: "Read the first line of package.json" };
    await h.tool.execute(lookup, { optimizationPolicy: lean });
    const { toolRegistry } = vi.mocked(runAgentLoop).mock.calls[0]![0];
    expect(toolRegistry.getSchemas().map(schema => schema.name)).toEqual(["read_file"]);
    const text = await toolRegistry.execute("read_file", { path: "package.json", start_line: 2, end_line: 2 });
    expect(text.isError).toBe(false);
    expect(text.output).toContain("agav-cli");
    expect(await toolRegistry.execute("read_file", { path: "../" })).toMatchObject({ isError: true, output: expect.stringContaining("workspace") });
    expect(await toolRegistry.execute("read_file", { path: "package.json", start_page: 1 })).toMatchObject({ isError: true });
    expect(await toolRegistry.execute("run_command", { command: "ignored" })).toMatchObject({ isError: true });
    expect(h.shell).not.toHaveBeenCalled();
    expect(agent.execute).not.toHaveBeenCalled();
  });

  it("leaves pinned, unhinted, not read-only, verification and non-Lean work on baseline", async () => {
    const variants: [Record<string, unknown>, Parameters<ReturnType<typeof createSubagentTool>["execute"]>[1]][] = [
      [{ ...extract, model: primary }, { optimizationPolicy: lean }],
      [{ ...extract, effort: "medium" }, { optimizationPolicy: lean }],
      [{ ...extract, required_tools: ["run_command"] }, { optimizationPolicy: lean }],
      [{ ...extract, task_type: "verification", reuse_inflight: true }, { optimizationPolicy: lean }],
      [{ ...extract, task: "Independently verify the extracted value", reuse_inflight: true }, { optimizationPolicy: lean }],
      [{ title: extract.title, task: extract.task }, { optimizationPolicy: lean }],
      [extract, { optimizationPolicy: lean, headless: true }],
    ];
    for (const [input, context] of variants) {
      const h = harness();
      await h.tool.execute(input, context);
      expect(h.enqueue).not.toHaveBeenCalled();
      const call = vi.mocked(runAgentLoop).mock.calls.at(-1)![0];
      expect(call.provider).toBe(h.parent);
      expect(call.toolRegistry.get("run_command")).toBeDefined();
    }
    expect(fetchAvailableModels).not.toHaveBeenCalled();
  });

  it("honors absent evidence, rollback, managed model policy and a tight budget without discovery", async () => {
    for (const reason of ["missing", "disabled", "managed", "budget"]) {
      const h = harness();
      routes(baseline, cheap);
      vi.stubEnv("AGAV_LEAN_DISABLE", reason === "disabled" ? " Reads, Routing " : "");
      if (reason === "missing") vi.stubEnv("AGAV_LEAN_ROUTES", undefined);
      if (reason === "managed") h.config.orgManagedModel = primary;
      if (reason === "budget") h.budget.remaining = 1;
      await h.tool.execute(extract, { optimizationPolicy: lean });
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(vi.mocked(runAgentLoop).mock.calls.at(-1)![0].provider).toBe(h.parent);
    }
    expect(fetchAvailableModels).not.toHaveBeenCalled();
  });

  it.each(["no", "always", "expired", "revoked", "snapshot", "budget", "disabled", "credentials", "cancelled"] as const)(
    "does not dispatch on %s", async change => {
      const h = harness();
      h.enqueue.mockImplementation(async () => {
        if (change === "no" || change === "always") return change;
        if (change === "expired") vi.setSystemTime(new Date(expiresAt));
        if (change === "revoked") h.config.orgAllowedModels = [primary];
        if (change === "snapshot") routes(baseline, row("replacement-2026-01-01", 1));
        if (change === "budget") h.budget.remaining = 1;
        if (change === "disabled") vi.stubEnv("AGAV_LEAN_DISABLE", "routing");
        if (change === "credentials") h.config.openaiApiKey = "different-credential";
        if (change === "cancelled") h.signal.abort();
        return "yes";
      });
      expect(await h.tool.execute(extract, { optimizationPolicy: lean })).toMatchObject({ isError: true });
      expect(createProvider).not.toHaveBeenCalled();
      expect(runAgentLoop).not.toHaveBeenCalled();
      expect(fetchAvailableModels).not.toHaveBeenCalled();
    },
  );

  it("rechecks at actual stream entry after the loop has started", async () => {
    const h = harness();
    const stream = vi.fn();
    vi.mocked(createProvider).mockReturnValue({ name: "openai", stream });
    vi.mocked(runAgentLoop).mockImplementation(async function* (params) {
      vi.setSystemTime(new Date(expiresAt));
      yield* params.provider.stream({ model: params.model, effort: params.effort, messages: [] }) as AsyncIterable<never>;
    });
    expect(await h.tool.execute(extract, { optimizationPolicy: lean })).toMatchObject({ isError: true, output: expect.stringContaining("no longer eligible") });
    expect(stream).not.toHaveBeenCalled();
  });

  it("suppresses only explicitly redundant in-flight work, never sharing approval, credentials or output", async () => {
    const h = harness();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(runAgentLoop).mockImplementation(async function* () {
      await gate;
      yield { type: "assistant_message_complete", text: "one source of evidence" };
    });
    const input = { ...extract, reuse_inflight: true };
    const context = { optimizationPolicy: lean };
    const first = h.tool.execute(input, context);
    const duplicate = await h.tool.execute(input, context);
    expect(duplicate).toMatchObject({ isError: true, output: expect.stringContaining("no independent evidence") });
    const independent = h.tool.execute({ ...input, reuse_inflight: false }, context);
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    finish();
    await Promise.all([first, independent]);
    await h.tool.execute(input, context);
    expect(h.enqueue).toHaveBeenCalledTimes(3);
    expect(runAgentLoop).toHaveBeenCalledTimes(3);
  });
});
