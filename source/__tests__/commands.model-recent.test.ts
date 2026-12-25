import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = await mkdtemp(join(tmpdir(), "agav-recent-models-"));
const dir = join(home, ".agav");
const statePath = join(dir, "recent-models.json");
vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, default: actual, homedir: () => home };
});
vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return { ...actual, readFile: vi.fn(actual.readFile), writeFile: vi.fn(actual.writeFile) };
});
vi.mock("../providers/vertex-ai.js", () => ({ fetchVertexAIModels: vi.fn() }));
vi.mock("../ink/termio/clipboard.js", () => ({ writeClipboard: vi.fn() }));

const fs = await import("node:fs/promises");
const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const { loadRecentModels, recordRecentModel } = await import("../config/recent-models.js");
const { clearModelCatalogCache, modelCommand } = await import("../commands/model.js");
const { deepCommand, fastCommand } = await import("../commands/model-routing.js");

import type { CommandContext } from "../commands/types.js";
import type { AgavConfig } from "../config/config.js";

const originalFetch = globalThis.fetch;

function createContext(config: Partial<AgavConfig>): CommandContext {
  return {
    conversation: {} as any,
    config: {
      provider: "anthropic", model: "claude-0",
      anthropicApiKey: "test-anthropic", openrouterApiKey: "test-openrouter", ...config,
    } as any,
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

const ANTHROPIC_MODELS = ["claude-0", "claude-1", "claude-2", "claude-3"];

/** Answer the Anthropic and OpenRouter listings with the given models; nothing else is reachable. */
function stubCatalog(
  anthropicModels = ANTHROPIC_MODELS,
  openRouterModels = ["vendor/coder-demo"],
): void {
  globalThis.fetch = vi.fn(async (input: any) => {
    const url = String(input);
    if (url.includes("api.anthropic.com")) {
      return { ok: true, json: async () => ({ data: anthropicModels.map((id) => ({ id })) }) } as any;
    }
    if (url.includes("openrouter.ai/api/v1/models")) {
      return { ok: true, json: async () => ({ data: openRouterModels.map((id) => ({ id })) }) } as any;
    }
    throw new Error("unreachable");
  }) as any;
}

/** Open `/model` on anthropic/claude-0. */
async function openPicker(anthropicModels = ANTHROPIC_MODELS, rows = 24) {
  stubCatalog(anthropicModels);
  const context = createContext({});
  const stdin = Object.assign(new EventEmitter(), {
    isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
  });
  const stdout = { rows, columns: 100, write: vi.fn() };
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  const result = modelCommand.execute("", context);
  await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1));
  const frame = () => stripVTControlCharacters(stdout.write.mock.lastCall?.[0] as string).split("\r\n");
  return {
    context, result, frame,
    /** The list lines below the three header lines, without trailing blanks. */
    list: () => frame().slice(3).map((line) => line.trimEnd()).filter(Boolean),
    send: (input: string) => stdin.emit("data", Buffer.from(input)),
  };
}

function messageText(result: Awaited<ReturnType<typeof modelCommand.execute>>): string {
  expect(result.type).toBe("message");
  return result.type === "message" ? result.text : "";
}

const stored = async () => JSON.parse(await actualFs.readFile(statePath, "utf8"));
const store = async (models: unknown) => {
  await mkdir(dir, { recursive: true });
  await actualFs.writeFile(statePath, JSON.stringify(models));
};

beforeEach(() => {
  vi.mocked(fs.readFile).mockReset().mockImplementation(actualFs.readFile);
  vi.mocked(fs.writeFile).mockReset().mockImplementation(actualFs.writeFile);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  clearModelCatalogCache();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => { await rm(home, { recursive: true, force: true }); });

describe("recent models store", () => {
  it("keeps the five most recent provider and model pairs, newest first, without duplicates", async () => {
    for (const id of ["a", "b", "c", "d", "e", "f"]) await recordRecentModel("anthropic", id);
    await recordRecentModel("openrouter", "d");
    await recordRecentModel("anthropic", "c");

    const expected = [
      { provider: "anthropic", id: "c" },
      { provider: "openrouter", id: "d" },
      { provider: "anthropic", id: "f" },
      { provider: "anthropic", id: "e" },
      { provider: "anthropic", id: "d" },
    ];
    expect(await stored()).toEqual(expected);
    expect(await loadRecentModels()).toEqual(expected);
  });

  it.each([
    ["a missing file", undefined],
    ["invalid JSON", "{not json"],
    ["a non-list value", JSON.stringify({ provider: "anthropic", id: "claude-1" })],
  ])("loads an empty list from %s", async (_name, content) => {
    if (content !== undefined) {
      await mkdir(dir, { recursive: true });
      await actualFs.writeFile(statePath, content);
    }
    expect(await loadRecentModels()).toEqual([]);
  });

  it("ignores malformed entries and replaces an unreadable file on the next pick", async () => {
    await store([{ provider: "anthropic" }, "claude-1", null, { provider: "anthropic", id: "claude-2", extra: 1 }]);
    expect(await loadRecentModels()).toEqual([{ provider: "anthropic", id: "claude-2" }]);

    await actualFs.writeFile(statePath, "{not json");
    await recordRecentModel("anthropic", "claude-3");
    expect(await stored()).toEqual([{ provider: "anthropic", id: "claude-3" }]);
  });

  it("does not throw when the list cannot be read or written", async () => {
    await store([{ provider: "anthropic", id: "claude-1" }]);
    vi.mocked(fs.readFile).mockRejectedValue(new Error("EACCES"));
    expect(await loadRecentModels()).toEqual([]);

    vi.mocked(fs.readFile).mockImplementation(actualFs.readFile);
    vi.mocked(fs.writeFile).mockRejectedValue(new Error("EROFS"));
    await expect(recordRecentModel("anthropic", "claude-2")).resolves.toBeUndefined();
    expect(await stored()).toEqual([{ provider: "anthropic", id: "claude-1" }]);
  });
});

describe("model picker recent group", () => {
  it("lists available recent models first, most recent first, and every other model once", async () => {
    await store([
      { provider: "openrouter", id: "vendor/coder-demo" },
      { provider: "anthropic", id: "claude-retired" },
      { provider: "openrouter", id: "claude-1" },
      { provider: "anthropic", id: "claude-2" },
    ]);
    const { frame, list, result, send } = await openPicker();
    try {
      expect(frame()[0]).toContain("Select Model  (5 of 5)");
      expect(list()).toEqual([
        "  Recent",
        "    vendor/coder-demo [openrouter]",
        "    claude-2",
        "  Other models",
        "  ❯ claude-0 ◀",
        "    claude-1",
        "    claude-3",
      ]);
    } finally {
      send("\x1b");
      expect(messageText(await result)).toContain("Kept model as claude-0");
    }
  });

  it("starts on the active model inside the recent group and selects recent rows with the keyboard", async () => {
    await store([{ provider: "anthropic", id: "claude-0" }, { provider: "anthropic", id: "claude-3" }]);
    const { context, list, result, send } = await openPicker();
    expect(list().slice(0, 4)).toEqual(["  Recent", "  ❯ claude-0 ◀", "    claude-3", "  Other models"]);
    send("\x1b[B");
    expect(list()[2]).toBe("  ❯ claude-3");
    send("\r");
    expect(messageText(await result)).toBe("Model changed to: claude-3");
    expect(context.setModel).toHaveBeenCalledWith("claude-3");
    expect(await stored()).toEqual([{ provider: "anthropic", id: "claude-3" }, { provider: "anthropic", id: "claude-0" }]);
  });

  it("filters the whole catalog in its usual order and restores the groups when the filter is cleared", async () => {
    await store([{ provider: "anthropic", id: "claude-2" }]);
    const { frame, list, result, send } = await openPicker();
    try {
      send("claude");
      expect(frame()[0]).toContain("(4 of 5)");
      expect(frame()[2]).toContain("Filter: claude");
      expect(list()).toEqual(["  ❯ claude-0 ◀", "    claude-1", "    claude-2", "    claude-3"]);
      send("\x7f".repeat(6) + "coder");
      expect(list()).toEqual(["  ❯ vendor/coder-demo [openrouter]"]);
      send("\x7f".repeat(5));
      expect(list().slice(0, 3)).toEqual(["  Recent", "  ❯ claude-2", "  Other models"]);
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("maps clicks to the model on that line and ignores clicks on a group label", async () => {
    await store([{ provider: "anthropic", id: "claude-2" }]);
    const { context, frame, list, result, send } = await openPicker();
    // Lines (1-based): 4 Recent, 5 claude-2, 6 Other models, 7 claude-0, 8 claude-1.
    expect(frame()[5]).toContain("Other models");
    send("\x1b[<0;8;6M\x1b[<0;8;6m");
    expect(context.setModel).not.toHaveBeenCalled();
    send("\x1b[<35;8;8M");
    expect(list()[4]).toBe("  ❯ claude-1");
    send("\x1b[<0;8;8M\x1b[<0;8;8m");
    expect(messageText(await result)).toBe("Model changed to: claude-1");
    expect((await stored())[0]).toEqual({ provider: "anthropic", id: "claude-1" });
  });

  it("scrolls group labels with the list and counts only models in the range line", async () => {
    await store([{ provider: "anthropic", id: "claude-5" }, { provider: "anthropic", id: "claude-6" }]);
    const models = Array.from({ length: 8 }, (_, i) => `claude-${i}`);
    const { frame, list, result, send } = await openPicker(models, 12);
    try {
      // Four list lines fit; the highlight starts on the active claude-0, the first row after the labels.
      expect(list()).toEqual(["    claude-6", "  Other models", "  ❯ claude-0 ◀", "    claude-1", "  2-4 of 9"]);
      send("\x1b[A\x1b[A");
      expect(list()).toEqual(["  Recent", "  ❯ claude-5", "    claude-6", "  Other models", "  1-2 of 9"]);
      send("\x1b[B".repeat(20));
      expect(list()).toEqual(["    claude-3", "    claude-4", "    claude-7", "  ❯ vendor/coder-demo [openrouter]", "  6-9 of 9"]);
      expect(frame()).toHaveLength(8);
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("shows a single group when every model is recent", async () => {
    await store([{ provider: "openrouter", id: "vendor/coder-demo" }, { provider: "anthropic", id: "claude-0" }]);
    const { list, result, send } = await openPicker(["claude-0"]);
    try {
      expect(list()).toEqual(["  Recent", "    vendor/coder-demo [openrouter]", "  ❯ claude-0 ◀"]);
    } finally {
      send("\x1b");
      await result;
    }
  });

  it.each([
    ["is missing", undefined],
    ["is not valid JSON", "{not json"],
  ])("shows the plain list when the stored list %s", async (_name, content) => {
    if (content !== undefined) {
      await mkdir(dir, { recursive: true });
      await actualFs.writeFile(statePath, content);
    }
    const { list, result, send } = await openPicker();
    try {
      expect(list()).toEqual(["  ❯ claude-0 ◀", "    claude-1", "    claude-2", "    claude-3", "    vendor/coder-demo [openrouter]"]);
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("still opens and switches models when the list can be neither read nor written", async () => {
    await store([{ provider: "anthropic", id: "claude-2" }]);
    vi.mocked(fs.readFile).mockRejectedValue(new Error("EACCES"));
    vi.mocked(fs.writeFile).mockRejectedValue(new Error("EROFS"));
    const { context, list, result, send } = await openPicker();
    expect(list()).toEqual(["  ❯ claude-0 ◀", "    claude-1", "    claude-2", "    claude-3", "    vendor/coder-demo [openrouter]"]);
    send("\x1b[B\r");
    expect(messageText(await result)).toBe("Model changed to: claude-1");
    expect(context.setModel).toHaveBeenCalledWith("claude-1");
    expect(fs.writeFile).toHaveBeenCalled();
    expect(await stored()).toEqual([{ provider: "anthropic", id: "claude-2" }]);
  });

  it("does not remember a model when the picker is cancelled", async () => {
    const { result, send } = await openPicker();
    send("\x1b[B\x03");
    expect(messageText(await result)).toContain("Kept model as claude-0");
    expect(await loadRecentModels()).toEqual([]);
  });
});

describe("remembering models picked outside the picker", () => {
  it("records /model <name> under the provider and catalog ID it resolved to", async () => {
    stubCatalog();
    const context = createContext({});

    expect(messageText(await modelCommand.execute("claude-3", context))).toBe("Model changed to: claude-3");
    expect(messageText(await modelCommand.execute("coder-demo", context)))
      .toBe("Model changed to: coder-demo (switched to openrouter)");
    expect(messageText(await modelCommand.execute("no-such-model", context))).toContain("not found");
    expect(await stored()).toEqual([
      { provider: "openrouter", id: "vendor/coder-demo" },
      { provider: "anthropic", id: "claude-3" },
    ]);
  });

  it("records the applied provider when an OpenRouter slug keeps the direct provider", async () => {
    stubCatalog([], ["anthropic/claude-x"]);
    const context = createContext({ provider: "anthropic" });

    expect(messageText(await modelCommand.execute("anthropic/claude-x", context)))
      .toBe("Model changed to: anthropic/claude-x");
    expect(context.setProvider).not.toHaveBeenCalled();
    expect(await stored()).toEqual([{ provider: "anthropic", id: "anthropic/claude-x" }]);
  });

  it("records /fast and /deep under the active provider", async () => {
    await fastCommand.execute("", createContext({ provider: "anthropic" }));
    await deepCommand.execute("", createContext({ provider: "openrouter" }));
    expect(await stored()).toEqual([
      { provider: "openrouter", id: "anthropic/claude-fable-5.1" },
      { provider: "anthropic", id: "claude-haiku-5-5" },
    ]);
  });

  it("does not record a shortcut model the session rejected", async () => {
    const context = createContext({ provider: "anthropic" });
    vi.mocked(context.setModel).mockReturnValue("Model is not allowed by your organization.");
    expect(messageText(await fastCommand.execute("", context))).toBe("Model is not allowed by your organization.");
    expect(await loadRecentModels()).toEqual([]);
  });

  it("switches with /fast when the list cannot be written", async () => {
    vi.mocked(fs.writeFile).mockRejectedValue(new Error("EROFS"));
    const context = createContext({ provider: "anthropic" });
    expect(messageText(await fastCommand.execute("", context))).toBe("Switched to fast model: claude-haiku-5-5 (built-in default)");
    expect(context.setModel).toHaveBeenCalledWith("claude-haiku-5-5");
  });
});
