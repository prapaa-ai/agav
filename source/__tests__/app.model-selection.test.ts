import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  provider: null as import("../providers/types.js").LLMProvider | null,
  config: undefined as import("../config/config.js").AgavConfig | undefined,
  prompt: undefined as any,
  context: undefined as import("../commands/types.js").CommandContext | undefined,
  createdConfigs: [] as import("../config/config.js").AgavConfig[],
  dispatches: [] as { provider: string; model: string; failoverEvents: number }[],
  failPrimaryFor: new Set<string>(),
  catalogByProvider: {} as Record<string, import("../commands/model.js").FetchedModel[]>,
}));

vi.mock("../providers/registry.js", async () => {
  const { FailoverProvider } = await import("../providers/failover.js");
  const { resolveFallbackRoute } = await import("../config/fallback.js");
  type Config = import("../config/config.js").AgavConfig;
  type LLMProvider = import("../providers/types.js").LLMProvider;
  type StreamParams = import("../providers/types.js").StreamParams;
  type StreamEvent = import("../providers/types.js").StreamEvent;

  function makeAdapter(name: string): LLMProvider {
    return {
      name,
      async *stream(params: StreamParams): AsyncIterable<StreamEvent> {
        boundary.dispatches.push({ provider: name, model: params.model, failoverEvents: 0 });
        if (boundary.failPrimaryFor.has(name)) {
          yield { type: "error", error: Object.assign(new Error("HTTP 429: rate limit"), { status: 429 }) };
          return;
        }
        yield { type: "text_delta", text: "ok" };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };
  }

  return {
    createProvider: (config: Config): LLMProvider => {
      boundary.createdConfigs.push(config);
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

const originalFetch = globalThis.fetch;
vi.mock("../config/recent-models.js", () => ({
  loadRecentModels: vi.fn(async () => []),
  recordRecentModel: vi.fn(async () => {}),
}));
vi.mock("../hooks/use-agent.js", async importOriginal => {
  const original = await importOriginal<typeof import("../hooks/use-agent.js")>();
  return {
    ...original,
    useAgent: (...args: Parameters<typeof original.useAgent>) => {
      boundary.provider = args[0];
      boundary.config = args[1];
      return original.useAgent(...args);
    },
  };
});
vi.mock("../commands/registry.js", async importOriginal => {
  const mod = await importOriginal<typeof import("../commands/registry.js")>();
  const original = mod.CommandRegistry.prototype.execute;
  mod.CommandRegistry.prototype.execute = function (input, context) {
    boundary.context = context;
    return original.call(this, input, context);
  };
  return mod;
});
vi.mock("../components/input-prompt.js", () => ({ default: (props: any) => { boundary.prompt = props; return null; } }));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../config/history.js", () => ({
  saveSession: vi.fn(async () => "session"),
  saveSessionDraft: vi.fn(async () => {}),
  listSessions: vi.fn(async () => []),
  loadSession: vi.fn(async () => null),
}));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: async () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "", buildSystemPrompt: async () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(async () => {}), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));

import { modelSelectionError, providerMemoDependencies } from "../app.js";
import { modelCommand, clearModelCatalogCache } from "../commands/model.js";
import { createProvider } from "../providers/registry.js";
import { FailoverProvider } from "../providers/failover.js";
import { recordRecentModel } from "../config/recent-models.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import render from "../ink/render.js";
import type { AgavConfig } from "../config/config.js";
import type { FetchedModel } from "../commands/model.js";

const config: AgavConfig = {
  provider: "anthropic",
  model: "allowed-main",
  anthropicApiKey: "sk-ant-test",
  openaiApiKey: "sk-test",
  openaiBaseURL: "https://gateway.example.invalid/v1",
  fastModel: { anthropic: "allowed-fast", openai: "blocked-fast" },
  fallbackModel: "fast",
  orgAllowedModels: ["allowed-main", "allowed-fast", "blocked-main"],
  effort: "low",
  maxTokens: 1000,
  maxIterations: 4,
  errorRetries: 0,
  permissionMode: "ask",
};

const catalog: FetchedModel[] = [
  { id: "blocked-main", provider: "openai" },
  { id: "allowed-main", provider: "anthropic" },
  { id: "allowed-fast", provider: "anthropic" },
];

describe("interactive /model selection validation", () => {
  it("rejects a provider switch whose resolved fallback is blocked by org policy", () => {
    const error = modelSelectionError(config, { provider: "openai", model: "blocked-main" });
    expect(error).toContain("blocked-fast");
    expect(error).toContain("not permitted");
    expect(config).toMatchObject({ provider: "anthropic", model: "allowed-main" });
  });

  it("rejects a model switch the org policy did not approve", () => {
    expect(modelSelectionError(config, { model: "unlisted-model" })).toContain("not permitted");
    expect(config.model).toBe("allowed-main");
  });

  it("accepts a switch whose primary and resolved fallback are both usable", () => {
    const usable = { ...config, fastModel: { anthropic: "allowed-fast", openai: "allowed-fast" } };
    expect(modelSelectionError(usable, { provider: "openai", model: "allowed-main" })).toBeNull();
  });

  it("keeps the original route usable after a rejected switch", () => {
    expect(modelSelectionError(config, { provider: "openai", model: "blocked-main" })).not.toBeNull();
    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(FailoverProvider);
    expect(provider.name).toBe("anthropic");
  });

  it("rejects a primary incompatible with a regional Vertex endpoint", () => {
    const regional: AgavConfig = {
      ...config,
      provider: "openai",
      orgAllowedModels: undefined,
      fallbackModel: undefined,
      vertexAILocation: "us-central1",
      vertexAICredentialsPath: "/tmp/fake-sa.json",
    };
    const error = modelSelectionError(regional, { provider: "vertex-ai", model: "vertex/claude-opus-5-5" });
    expect(error).toContain("requires a Vertex AI global or multi-region endpoint");
    expect(error).toContain("us-central1");
    expect(createProvider(regional).name).toBe("openai");
  });

  it("rejects a switch to a provider whose credentials are missing", () => {
    const noKey = { ...config, fallbackModel: undefined, openaiApiKey: undefined };
    expect(modelSelectionError(noKey, { provider: "openai", model: "allowed-main" }))
      .toContain("OpenAI API key not found");
  });

  it("includes config.model in both provider memo dependency lists", () => {
    const deps = providerMemoDependencies(config);
    expect(deps).toContain("allowed-main");
    expect(providerMemoDependencies({ ...config, model: "allowed-fast" })).not.toEqual(deps);
  });
});

let instance: ReturnType<typeof render> | undefined;
let originalStdin: PropertyDescriptor | undefined;
let originalStdout: PropertyDescriptor | undefined;

async function mount(initialConfig: AgavConfig = config) {
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null,
  }) as unknown as NodeJS.ReadStream;
  instance = render(h(App, { config: initialConfig, keybindings: DEFAULT_KEYBINDINGS }), {
    stdout: Object.assign(new EventEmitter(), { isTTY: true, columns: 100, rows: 24, write: () => true }) as unknown as NodeJS.WriteStream,
    stdin,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
  // Any slash command exposes the real CommandContext built by App.
  await submit("/status");
  await vi.waitFor(() => expect(boundary.context).toBeDefined());
}

function liveContext() {
  return { ...boundary.context!, config: boundary.config! };
}

async function submit(text: string) {
  await boundary.prompt.onSubmit(text);
  await instance!.waitUntilRenderFlush();
  await vi.waitFor(() => expect(boundary.context).toBeDefined());
}

async function dispatchCurrent(text = "hello") {
  const events: any[] = [];
  for await (const event of boundary.provider!.stream({
    model: boundary.config!.model,
    messages: [
      { role: "user", content: [{ type: "text", text }] },
    ],
    systemPrompt: "test",
  })) events.push(event);
  return events;
}

function messageText(result: Awaited<ReturnType<typeof modelCommand.execute>>): string {
  expect(result.type).toBe("message");
  return result.type === "message" ? result.text : "";
}

beforeEach(() => {
  vi.clearAllMocks();
  boundary.provider = null;
  boundary.config = undefined;
  boundary.prompt = undefined;
  boundary.context = undefined;
  boundary.createdConfigs = [];
  boundary.dispatches = [];
  boundary.failPrimaryFor = new Set();
  clearModelCatalogCache();
  boundary.catalogByProvider = {
    anthropic: catalog.filter(m => m.provider === "anthropic"),
    openai: catalog.filter(m => m.provider === "openai"),
  };
  globalThis.fetch = vi.fn(async (input: any) => {
    const url = String(input);
    if (url.startsWith("https://api.anthropic.com/v1/models")) {
      return { ok: true, json: async () => ({ data: (boundary.catalogByProvider.anthropic ?? []).map(m => ({ id: m.id })) }) } as any;
    }
    if (url.endsWith("/v1/models")) {
      return { ok: true, json: async () => ({ data: (boundary.catalogByProvider.openai ?? []).map(m => ({ id: m.id })) }) } as any;
    }
    if (url.endsWith("/api/tags")) {
      return { ok: true, json: async () => ({ models: [] }) } as any;
    }
    return { ok: false, status: 503 } as any;
  }) as typeof fetch;
  vi.mocked(recordRecentModel).mockResolvedValue(undefined);
  originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");
  originalStdout = Object.getOwnPropertyDescriptor(process, "stdout");
});

afterEach(() => {
  boundary.prompt?.cancel?.();
  instance?.unmount();
  instance = undefined;
  if (originalStdin) Object.defineProperty(process, "stdin", originalStdin);
  if (originalStdout) Object.defineProperty(process, "stdout", originalStdout);
  globalThis.fetch = originalFetch;
});

describe("interactive /model atomic commit", () => {
  it("direct selection rejects a blocked fallback without changing pair, recents or next dispatch", async () => {
    await mount();
    const result = messageText(await modelCommand.execute("blocked-main", liveContext()));
    await instance!.waitUntilRenderFlush();
    expect(result).toContain("blocked-fast");
    expect(result).toContain("not permitted");
    expect(result).not.toContain("Model changed to");
    expect(boundary.config).toMatchObject({ provider: "anthropic", model: "allowed-main" });
    expect(recordRecentModel).not.toHaveBeenCalled();
    await dispatchCurrent();
    expect(boundary.dispatches.at(-1)).toMatchObject({ provider: "anthropic", model: "allowed-main" });
  });

  it("slash command shows the real error and keeps the original provider usable", async () => {
    await mount();
    await submit("/model blocked-main");
    expect(boundary.config).toMatchObject({ provider: "anthropic", model: "allowed-main" });
    expect(recordRecentModel).not.toHaveBeenCalled();
    await dispatchCurrent();
    expect(boundary.dispatches.at(-1)).toMatchObject({ provider: "anthropic", model: "allowed-main" });
  });

  it("picker selection rejects a blocked fallback without committing or recording recents", async () => {
    await mount();
    boundary.catalogByProvider = { openai: [{ id: "blocked-main", provider: "openai" }] };
    clearModelCatalogCache();
    const pickerStdin = Object.assign(new EventEmitter(), {
      isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
    });
    const pickerStdout = { rows: 24, columns: 120, write: vi.fn() };
    Object.defineProperty(process, "stdin", { configurable: true, get: () => pickerStdin });
    Object.defineProperty(process, "stdout", { configurable: true, get: () => pickerStdout });
    const result = modelCommand.execute("", liveContext());
    await vi.waitFor(() => expect(pickerStdin.listenerCount("data")).toBe(1));
    pickerStdin.emit("data", Buffer.from("\r"));
    const text = messageText(await result);
    expect(text).toContain("blocked-fast");
    expect(text).toContain("not permitted");
    expect(text).not.toContain("Model changed to");
    expect(boundary.config).toMatchObject({ provider: "anthropic", model: "allowed-main" });
    expect(recordRecentModel).not.toHaveBeenCalled();
    await dispatchCurrent();
    expect(boundary.dispatches.at(-1)).toMatchObject({ provider: "anthropic", model: "allowed-main" });
  });

  it("commits a valid pair atomically and records the selected model", async () => {
    const usable = {
      ...config,
      fastModel: { anthropic: "allowed-fast", openai: "allowed-fast" },
    };
    await mount(usable);
    boundary.catalogByProvider = { openai: [{ id: "allowed-main", provider: "openai" }] };
    clearModelCatalogCache();
    const result = messageText(await modelCommand.execute("allowed-main", liveContext()));
    await instance!.waitUntilRenderFlush();
    expect(result).toContain("Model changed to: allowed-main (switched to openai)");
    expect(boundary.config).toMatchObject({ provider: "openai", model: "allowed-main" });
    expect(recordRecentModel).toHaveBeenCalledWith("openai", "allowed-main");
    await dispatchCurrent();
    expect(boundary.dispatches.at(-1)).toMatchObject({ provider: "openai", model: "allowed-main" });
  });
});

describe("provider memo rebuild on model change", () => {
  it("rebuilds the A->B wrapper when B becomes primary and never emits a B->B failover", async () => {
    const pair = {
      ...config,
      fastModel: { anthropic: "backup-model", openai: "allowed-main" },
      fallbackModel: "fast",
      orgAllowedModels: ["allowed-main", "allowed-fast", "backup-model"],
    };
    await mount(pair);
    const createdBefore = boundary.createdConfigs.length;
    expect(boundary.provider).toBeInstanceOf(FailoverProvider);
    expect(boundary.provider!.projectRoute?.("allowed-main")).toEqual({ provider: "anthropic", model: "allowed-main" });
    expect(createdBefore).toBeGreaterThan(0);

    boundary.catalogByProvider = { openai: [{ id: "backup-model", provider: "openai" }] };
    clearModelCatalogCache();
    const result = messageText(await modelCommand.execute("backup-model", liveContext()));
    await instance!.waitUntilRenderFlush();
    expect(result).toContain("switched to openai");
    expect(boundary.createdConfigs.length).toBeGreaterThan(createdBefore);
    expect(boundary.config).toMatchObject({ provider: "openai", model: "backup-model" });
    expect(boundary.provider).toBeInstanceOf(FailoverProvider);
    expect(boundary.provider!.projectRoute?.("backup-model")).toEqual({ provider: "openai", model: "backup-model" });

    boundary.failPrimaryFor.add("openai");
    const events = await dispatchCurrent();
    expect(events.some(e => e.type === "failover")).toBe(true);
    expect(boundary.dispatches.filter(d => d.provider === "openai" && d.model === "backup-model")).toHaveLength(1);
    expect(boundary.dispatches.at(-1)).toMatchObject({ provider: "openai", model: "allowed-main" });
  });

  it("restores fallback after switching away from an identical primary/fallback pair", async () => {
    const identical = { ...config, fallbackModel: "anthropic:allowed-main" };
    await mount(identical);
    expect(boundary.provider).not.toBeInstanceOf(FailoverProvider);
    const createdBefore = boundary.createdConfigs.length;

    boundary.catalogByProvider = { anthropic: [{ id: "allowed-fast", provider: "anthropic" }] };
    clearModelCatalogCache();
    const result = messageText(await modelCommand.execute("allowed-fast", liveContext()));
    await instance!.waitUntilRenderFlush();
    expect(result).toContain("Model changed to: allowed-fast");
    expect(boundary.createdConfigs.length).toBeGreaterThan(createdBefore);
    expect(boundary.provider).toBeInstanceOf(FailoverProvider);
    expect(boundary.provider!.name).toBe("anthropic");
  });
});
