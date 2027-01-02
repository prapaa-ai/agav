import { EventEmitter } from "node:events";
import { statSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../providers/vertex-ai.js", () => ({ fetchVertexAIModels: vi.fn() }));
vi.mock("node:fs", () => ({ statSync: vi.fn() }));
vi.mock("../ink/termio/clipboard.js", () => ({ writeClipboard: vi.fn() }));
// Keep these tests away from the home directory; commands.model-recent.test.ts covers the store.
vi.mock("../config/recent-models.js", () => ({ loadRecentModels: vi.fn(async () => []), recordRecentModel: async () => {} }));

const { fetchVertexAIModels } = await import("../providers/vertex-ai.js");
const { loadRecentModels } = await import("../config/recent-models.js");
const { clearModelCatalogCache, fetchAvailableModels, modelCommand } = await import("../commands/model.js");

import type { CommandContext } from "../commands/types.js";
import type { AgavConfig } from "../config/config.js";
import { formatKeys, keyHint } from "../utils/key-labels.js";

const originalFetch = globalThis.fetch;
const MINUTE = 60_000;

/** What a provider's listing answers: model IDs, or a failed request. */
type Listing = string[] | "down";
const HOSTS = {
  anthropic: "api.anthropic.com",
  openai: ".corp/v1/models",
  openrouter: "openrouter.ai",
  ollama: "/api/tags",
} as const;
let listings: Partial<Record<keyof typeof HOSTS, Listing>>;
let requests: { provider: keyof typeof HOSTS; url: string; headers: Record<string, string> }[];

const fetched = (provider: keyof typeof HOSTS) => requests.filter((request) => request.provider === provider).length;

function config(overrides: Partial<AgavConfig> = {}): AgavConfig {
  return {
    provider: "anthropic", model: "claude-a",
    anthropicApiKey: "anthropic-key", openrouterApiKey: "openrouter-key", ...overrides,
  } as AgavConfig;
}

function createContext(overrides: Partial<AgavConfig> = {}): CommandContext {
  return {
    conversation: {} as any,
    config: config(overrides),
    setModel: vi.fn(() => null),
    setProvider: vi.fn(() => null),
    setEffort: vi.fn(),
    clearMessages: vi.fn(),
    refreshPlan: vi.fn(),
    showStatus: vi.fn(),
    saveSession: vi.fn(),
    refreshDisplay: vi.fn(),
    loadSession: vi.fn(),
    activateSession: vi.fn(),
    renameSession: vi.fn(),
    exit: vi.fn(),
    getDebugState: vi.fn(),
    submit: vi.fn(),
    handleSubmit: vi.fn(),
    toolRegistry: {} as any,
    addTokenUsage: vi.fn(),
    setRunningSkill: vi.fn(),
    setPickerActive: vi.fn(),
    suspendTerminal: vi.fn(() => vi.fn()),
    showAgentsTUI: vi.fn(),
    showSkillsTUI: vi.fn(),
  };
}

async function openPicker(args = "", overrides: Partial<AgavConfig> = {}) {
  const context = createContext(overrides);
  const stdin = Object.assign(new EventEmitter(), {
    isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
  });
  const stdout = { rows: 24, columns: 120, write: vi.fn() };
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  const result = modelCommand.execute(args, context);
  await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1));
  const frame = () => stripVTControlCharacters(stdout.write.mock.lastCall?.[0] as string).split("\r\n");
  return {
    context, result, frame, stdout,
    /** The list lines below the three header lines, without trailing blanks. */
    list: () => frame().slice(3).map((line) => line.trimEnd()).filter(Boolean),
    send: (input: string) => stdin.emit("data", Buffer.from(input)),
  };
}

function messageText(result: Awaited<ReturnType<typeof modelCommand.execute>>): string {
  expect(result.type).toBe("message");
  return result.type === "message" ? result.text : "";
}

beforeEach(() => {
  listings = { anthropic: ["claude-a"], openrouter: ["vendor/coder"] };
  requests = [];
  vi.mocked(fetchVertexAIModels).mockReset();
  vi.mocked(statSync).mockReset().mockReturnValue({ mtimeMs: 1 } as ReturnType<typeof statSync>);
  vi.mocked(loadRecentModels).mockReset().mockResolvedValue([]);
  // Ollama is unreachable unless a test lists it, so nothing touches the network.
  globalThis.fetch = vi.fn(async (input: any, init: any) => {
    const url = String(input);
    const provider = (Object.keys(HOSTS) as (keyof typeof HOSTS)[]).find((name) => url.includes(HOSTS[name]));
    if (!provider) throw new Error("unreachable");
    requests.push({ provider, url, headers: { ...init?.headers } });
    const listing = listings[provider] ?? "down";
    if (listing === "down") return { ok: false, status: 503 } as any;
    return {
      ok: true,
      json: async () => provider === "ollama"
        ? { models: listing.map((name) => ({ name })) }
        : { data: listing.map((id) => ({ id })) },
    } as any;
  }) as any;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCatalogCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("model catalog cache", () => {
  it("reuses each provider's catalog for ten minutes, then fetches it again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = await fetchAvailableModels(config());
    expect(first.models.map((m) => m.id)).toEqual(["claude-a", "vendor/coder"]);
    expect(first.cached).toBe(false);

    listings.anthropic = ["claude-a", "claude-b"];
    vi.advanceTimersByTime(10 * MINUTE - 1);
    const second = await fetchAvailableModels(config());
    expect(second.models).toEqual(first.models);
    expect(second.cached).toBe(true);
    expect([fetched("anthropic"), fetched("openrouter")]).toEqual([1, 1]);

    vi.advanceTimersByTime(1);
    const third = await fetchAvailableModels(config());
    expect(third.models.map((m) => m.id)).toEqual(["claude-a", "claude-b", "vendor/coder"]);
    expect([fetched("anthropic"), fetched("openrouter")]).toEqual([2, 2]);
  });

  it("refreshes the local Ollama catalog after 30 seconds without refetching remote providers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    listings.ollama = ["llama3.2"];

    await fetchAvailableModels(config());
    vi.advanceTimersByTime(30_000 - 1);
    await fetchAvailableModels(config());
    expect([fetched("anthropic"), fetched("openrouter"), fetched("ollama")]).toEqual([1, 1, 1]);

    vi.advanceTimersByTime(1);
    await fetchAvailableModels(config());
    expect([fetched("anthropic"), fetched("openrouter"), fetched("ollama")]).toEqual([1, 1, 2]);
  });

  it("opens the picker a second time without a request to a cached provider", async () => {
    listings.ollama = ["llama3.2"];
    const first = await openPicker();
    first.send("\x03");
    await first.result;
    expect(requests).toHaveLength(3);

    const second = await openPicker();
    try {
      expect(second.list()).toEqual(["  ❯ claude-a ◀", "    vendor/coder [openrouter]", "    llama3.2 [ollama]"]);
      expect(requests).toHaveLength(3);
    } finally {
      second.send("\x03");
      await second.result;
    }
  });

  it.each([
    ["failed", "down"],
    ["returned no models", []],
  ] as const)("asks a provider again next time when it %s", async (_name, outage) => {
    listings.openrouter = outage as Listing;
    expect((await fetchAvailableModels(config())).models.map((m) => m.id)).toEqual(["claude-a"]);

    listings.openrouter = ["vendor/coder"];
    expect((await fetchAvailableModels(config())).models.map((m) => m.id)).toEqual(["claude-a", "vendor/coder"]);
    // Ollama was unreachable both times as well.
    expect([fetched("anthropic"), fetched("openrouter"), fetched("ollama")]).toEqual([1, 2, 2]);
  });

  it("does not reuse a listing that a failed page cut short", async () => {
    let failSecondPage = true;
    const pages: string[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = new URL(String(input));
      if (url.hostname !== "generativelanguage.googleapis.com") throw new Error("unreachable");
      const token = url.searchParams.get("pageToken");
      pages.push(token ?? "first");
      if (token && failSecondPage) return { ok: false, status: 500 } as any;
      const name = token ? "models/gemini-b" : "models/gemini-a";
      return {
        ok: true,
        json: async () => ({
          models: [{ name, supportedGenerationMethods: ["generateContent"] }],
          nextPageToken: token ? undefined : "p2",
        }),
      } as any;
    }) as any;
    const gemini = config({ anthropicApiKey: undefined, openrouterApiKey: undefined, geminiApiKey: "g-key" });

    expect((await fetchAvailableModels(gemini)).models.map((m) => m.id)).toEqual(["gemini-a"]);
    failSecondPage = false;
    expect((await fetchAvailableModels(gemini)).models.map((m) => m.id)).toEqual(["gemini-a", "gemini-b"]);
    expect((await fetchAvailableModels(gemini)).models.map((m) => m.id)).toEqual(["gemini-a", "gemini-b"]);
    expect(pages).toEqual(["first", "p2", "first", "p2"]);
  });

  it("fetches a provider again when its credentials change and keeps the others", async () => {
    await fetchAvailableModels(config());
    listings.anthropic = ["claude-other-account"];

    const { models } = await fetchAvailableModels(config({ anthropicApiKey: "new-anthropic-key" }));
    expect(models.map((m) => m.id)).toEqual(["claude-other-account", "vendor/coder"]);
    expect(requests.filter((r) => r.provider === "anthropic").map((r) => r.headers["x-api-key"]))
      .toEqual(["anthropic-key", "new-anthropic-key"]);
    expect(fetched("openrouter")).toBe(1);

    // The catalog of the earlier key is gone, not kept beside the new one.
    await fetchAvailableModels(config());
    expect(fetched("anthropic")).toBe(3);
  });

  it.each<[string, Partial<AgavConfig>, Partial<AgavConfig>, keyof typeof HOSTS]>([
    ["the OpenAI gateway URL", { openaiBaseURL: "https://gw-a.corp/v1" }, { openaiBaseURL: "https://gw-b.corp/v1" }, "openai"],
    ["the OpenAI gateway headers", { openaiHeaders: { Authorization: "Bearer a" } }, { openaiHeaders: { Authorization: "Bearer b" } }, "openai"],
    ["the configured context windows", {}, { openaiContextWindows: { "corp-coder": 64_000 } }, "openai"],
    ["the Ollama port", { ollamaPort: 11434 }, { ollamaPort: 11500 }, "ollama"],
    ["the Ollama endpoint", { ollamaEndpoint: "http://box-a:11434" }, { ollamaEndpoint: "http://box-b:11434" }, "ollama"],
  ])("fetches again after a change to %s", async (_name, before, after, provider) => {
    listings.openai = ["corp-coder"];
    listings.ollama = ["llama3.2"];
    const gateway = { openaiGatewayAuth: true, openaiBaseURL: "https://gw.corp/v1", openaiHeaders: { Authorization: "Bearer gw" } };

    await fetchAvailableModels(config({ ...gateway, ...before }));
    await fetchAvailableModels(config({ ...gateway, ...before }));
    expect(fetched(provider)).toBe(1);

    await fetchAvailableModels(config({ ...gateway, ...after }));
    expect(fetched(provider)).toBe(2);
    expect(fetched("anthropic")).toBe(1);
  });

  it("keeps the catalogs when only the active provider and model change", async () => {
    await fetchAvailableModels(config());
    const { cached } = await fetchAvailableModels(config({ provider: "openrouter", model: "vendor/coder", effort: "high" }));

    expect(cached).toBe(true);
    expect([fetched("anthropic"), fetched("openrouter")]).toEqual([1, 1]);
  });

  it("retries Vertex AI after a failure and drops the warning once it lists", async () => {
    vi.mocked(fetchVertexAIModels).mockRejectedValueOnce(new Error("ENOENT")).mockResolvedValue(["vertex/gemini-3.5-pro"]);
    const vertex = config({ vertexAICredentialsPath: "/tmp/sa.json" });

    expect((await fetchAvailableModels(vertex)).warnings).toEqual(["Vertex AI models unavailable: ENOENT"]);
    const second = await fetchAvailableModels(vertex);
    expect(second.warnings).toEqual([]);
    expect(second.models.map((m) => m.id)).toContain("vertex/gemini-3.5-pro");
    await fetchAvailableModels(vertex);
    expect(fetchVertexAIModels).toHaveBeenCalledTimes(2);

    vi.mocked(statSync).mockReturnValue({ mtimeMs: 2 } as ReturnType<typeof statSync>);
    await fetchAvailableModels(vertex);
    expect(fetchVertexAIModels).toHaveBeenCalledTimes(3);

    await fetchAvailableModels(config({ vertexAICredentialsPath: "/tmp/sa.json", vertexAILocation: "us-east5" }));
    expect(fetchVertexAIModels).toHaveBeenCalledTimes(4);
  });
});

describe("model picker refresh", () => {
  it("refetches every catalog on Ctrl+R, redraws, and leaves the result for the next open", async () => {
    const picker = await openPicker();
    try {
      expect(picker.frame()[1]).toContain(keyHint("ctrl+r", "refresh"));
      expect(picker.list()).toEqual(["  ❯ claude-a ◀", "    vendor/coder [openrouter]"]);

      listings.anthropic = ["claude-a", "claude-b"];
      picker.send("\x12");
      expect(picker.frame()[0]).toContain("Refreshing models...");
      await vi.waitFor(() => expect(picker.frame()[0]).toContain("(3 of 3)"));
      expect(picker.frame()[0]).not.toContain("Refreshing");
      expect(picker.list()).toEqual(["  ❯ claude-a ◀", "    claude-b", "    vendor/coder [openrouter]"]);
      expect([fetched("anthropic"), fetched("openrouter")]).toEqual([2, 2]);
    } finally {
      picker.send("\x03");
      await picker.result;
    }

    const next = await openPicker();
    try {
      expect(next.list()).toContain("    claude-b");
      expect([fetched("anthropic"), fetched("openrouter")]).toEqual([2, 2]);
    } finally {
      next.send("\x03");
      await next.result;
    }
  });

  it("keeps the filter, the highlighted model and the recent group across a refresh", async () => {
    listings.anthropic = ["claude-b", "claude-c"];
    vi.mocked(loadRecentModels).mockResolvedValue([{ provider: "anthropic", id: "claude-c" }]);
    const picker = await openPicker("", { model: "claude-b" });
    try {
      expect(picker.list()).toEqual(["  Recent", "    claude-c", "  Other models", "  ❯ claude-b ◀", "    vendor/coder [openrouter]"]);

      listings.anthropic = ["claude-a", "claude-b", "claude-c"];
      picker.send("\x12");
      await vi.waitFor(() => expect(picker.frame()[0]).toContain("(4 of 4)"));
      expect(picker.list()).toEqual([
        "  Recent", "    claude-c", "  Other models", "    claude-a", "  ❯ claude-b ◀", "    vendor/coder [openrouter]",
      ]);

      picker.send("claude");
      picker.send("\x1b[B");
      picker.send("\x1b[B");
      listings.anthropic = ["claude-0", "claude-a", "claude-b", "claude-c"];
      picker.send("\x12");
      await vi.waitFor(() => expect(picker.frame()[0]).toContain("(4 of 5)"));
      expect(picker.frame()[2]).toContain("Filter: claude");
      expect(picker.list()).toEqual(["    claude-0", "    claude-a", "    claude-b ◀", "  ❯ claude-c"]);

      picker.send("\r");
      expect(messageText(await picker.result)).toBe("Model changed to: claude-c");
    } finally {
      picker.send("\x03");
    }
  });

  it("replaces the no-match message when a refresh brings a matching model", async () => {
    const picker = await openPicker();
    try {
      picker.send("claude-b");
      expect(picker.frame()[3]).toContain('No models match "claude-b"');
      expect(picker.frame()[4]).toContain(`${formatKeys("ctrl+r")} to refresh`);

      listings.anthropic = ["claude-a", "claude-b"];
      picker.send("\x12");
      expect(picker.frame()[3]).toContain('No models match "claude-b"');
      await vi.waitFor(() => expect(picker.frame()[0]).toContain("(1 of 3)"));
      expect(picker.frame()[3]).toContain("❯ claude-b");
      expect(picker.frame().join("\n")).not.toContain("No models match");
    } finally {
      picker.send("\x03");
      await picker.result;
    }
  });

  it("keeps the list and says so when a refresh reaches no provider", async () => {
    const picker = await openPicker();
    try {
      listings = {};
      picker.send("\x12");
      await vi.waitFor(() => expect(picker.frame()[0]).toContain("No providers reachable"));
      expect(picker.list()).toEqual(["  ❯ claude-a ◀", "    vendor/coder [openrouter]"]);

      picker.send("\x1b[B");
      picker.send("\r");
      expect(messageText(await picker.result)).toContain("Model changed to: vendor/coder");
    } finally {
      picker.send("\x03");
    }
  });

  it("keeps one provider's previous models when only that provider fails to refresh", async () => {
    const picker = await openPicker();
    try {
      listings.anthropic = ["claude-a", "claude-b"];
      listings.openrouter = "down";
      picker.send("\x12");
      await vi.waitFor(() => expect(picker.frame()[0]).toContain("(3 of 3)"));
      expect(picker.list()).toEqual([
        "  ❯ claude-a ◀", "    claude-b", "    vendor/coder [openrouter]",
      ]);
    } finally {
      picker.send("\x03");
      await picker.result;
    }
  });

  it("starts one refetch at a time and ignores a result that arrives after the picker closed", async () => {
    const picker = await openPicker();
    picker.send("\x12");
    picker.send("\x12");
    picker.send("\x03");
    expect(messageText(await picker.result)).toBe("Kept model as claude-a");
    const writes = picker.stdout.write.mock.calls.length;
    await vi.waitFor(() => expect([fetched("anthropic"), fetched("openrouter")]).toEqual([2, 2]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([fetched("anthropic"), fetched("openrouter")]).toEqual([2, 2]);
    expect(picker.stdout.write).toHaveBeenCalledTimes(writes);
  });

  it("offers no refresh in the provider choice for an ambiguous /model <name>", async () => {
    listings = { anthropic: ["shared"], openrouter: ["shared"] };
    const picker = await openPicker("shared");
    try {
      expect(picker.frame()[0]).toContain("Select provider for shared");
      expect(picker.frame()[1]).not.toContain("refresh");
      picker.send("\x12");
      expect(picker.frame()[0]).not.toContain("Refreshing");
      expect(requests).toHaveLength(3);
    } finally {
      picker.send("\x03");
      await picker.result;
    }
  });
});

describe("/model <name> with cached catalogs", () => {
  it("switches from the cache without another request to a cached provider", async () => {
    await fetchAvailableModels(config());
    const context = createContext();

    expect(messageText(await modelCommand.execute("vendor/coder", context))).toBe("Model changed to: vendor/coder (switched to openrouter)");
    expect(context.setModel).toHaveBeenCalledWith("vendor/coder");
    expect([fetched("anthropic"), fetched("openrouter")]).toEqual([1, 1]);
  });

  it("refetches once before reporting a model the cached catalogs lack", async () => {
    await fetchAvailableModels(config());
    listings.anthropic = ["claude-a", "claude-new"];
    const context = createContext();

    expect(messageText(await modelCommand.execute("claude-new", context))).toBe("Model changed to: claude-new");
    expect(fetched("anthropic")).toBe(2);

    expect(messageText(await modelCommand.execute("claude-typo", context))).toContain("Model 'claude-typo' not found.");
    expect(fetched("anthropic")).toBe(3);
  });

  it("fetches once for an unknown model when nothing was cached", async () => {
    const context = createContext();

    expect(messageText(await modelCommand.execute("claude-typo", context))).toContain("Model 'claude-typo' not found.");
    expect([fetched("anthropic"), fetched("openrouter")]).toEqual([1, 1]);
  });
});
