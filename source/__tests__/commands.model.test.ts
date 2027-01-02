import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../providers/vertex-ai.js", () => ({
  fetchVertexAIModels: vi.fn(),
}));
vi.mock("../providers/bedrock.js", () => ({ fetchBedrockModels: vi.fn() }));
const { fetchBedrockModels } = await import("../providers/bedrock.js");
vi.mock("../ink/termio/clipboard.js", () => ({ writeClipboard: vi.fn() }));
// Keep these tests away from the home directory; commands.model-recent.test.ts covers the list.
vi.mock("../config/recent-models.js", () => ({ loadRecentModels: async () => [], recordRecentModel: async () => {} }));

const { fetchVertexAIModels } = await import("../providers/vertex-ai.js");
const { writeClipboard } = await import("../ink/termio/clipboard.js");
const fetchVertexAIModelsMock = vi.mocked(fetchVertexAIModels);
const { clearModelCatalogCache, fetchAvailableModels, findMatchingModels, modelCommand } = await import("../commands/model.js");

import type { CommandContext } from "../commands/types.js";
import type { AgavConfig } from "../config/config.js";
import { ToolRegistry } from "../tools/registry.js";
import { formatKeys } from "../utils/key-labels.js";

const originalFetch = globalThis.fetch;

/**
 * Answer Anthropic and OpenRouter listings; every other endpoint (Ollama in
 * particular) is treated as unreachable so the tests never touch the network.
 */
function stubFetch(anthropicModels: string[] = [], openrouterModels: string[] = []): void {
  globalThis.fetch = vi.fn(async (input: any) => {
    const url = String(input);
    if (url.includes("api.anthropic.com")) {
      return {
        ok: true,
        json: async () => ({ data: anthropicModels.map((id) => ({ id })) }),
      } as any;
    }
    if (url.includes("openrouter.ai/api/v1/models")) {
      return {
        ok: true,
        json: async () => ({ data: openrouterModels.map((id) => ({ id })) }),
      } as any;
    }
    throw new Error("unreachable");
  }) as any;
}

/** Narrow a CommandResult to the message text these tests assert on. */
function messageText(result: Awaited<ReturnType<typeof modelCommand.execute>>): string {
  expect(result.type).toBe("message");
  return result.type === "message" ? result.text : "";
}

function createContext(config: Partial<AgavConfig>): CommandContext {
  return {
    conversation: {} as any,
    config: { provider: "vertex-ai", model: "vertex/gemini-3.5-flash", ...config } as any,
    setModel: vi.fn(),
    setProvider: vi.fn(),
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

async function openPicker(anthropicModels = ["claude-demo"], rows = 24) {
  stubFetch(anthropicModels, ["vendor/coder-demo"]);
  const context = createContext({
    provider: "anthropic", model: "claude-demo",
    anthropicApiKey: "test-anthropic", openrouterApiKey: "test-openrouter",
  });
  return openContextPicker(context, rows);
}

async function openContextPicker(context: CommandContext, rows = 24) {
  const stdin = Object.assign(new EventEmitter(), {
    isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
  });
  const stdout = { rows, columns: 100, write: vi.fn() };
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  const result = modelCommand.execute("", context);
  await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1));
  return {
    context, stdin, stdout, result,
    send: (input: string | Buffer) => stdin.emit("data", typeof input === "string" ? Buffer.from(input) : input),
  };
}

beforeEach(() => {
  fetchVertexAIModelsMock.mockReset();
  vi.mocked(writeClipboard).mockReset().mockImplementation((_stdout, _text, onResult) => {
    onResult?.("Copied to clipboard");
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  clearModelCatalogCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function openSharedIdPicker(provider: AgavConfig["provider"], model: string, args = "") {
  stubFetch(["claude-demo", "shared-model"], ["shared-model"]);
  const context = createContext({
    provider, model, anthropicApiKey: "test-anthropic", openrouterApiKey: "test-openrouter",
  });
  const stdin = Object.assign(new EventEmitter(), {
    isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
  });
  const stdout = { rows: 24, columns: 100, write: vi.fn() };
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  const result = modelCommand.execute(args, context);
  await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1));
  const output = () => stdout.write.mock.lastCall?.[0] as string;
  const rows = () => output().split("\r\n")
    .filter((line) => !line.includes("Select provider") && (line.includes("-model") || line.includes("claude-demo")));
  return {
    rows, output, context, result,
    send: (input: string) => stdin.emit("data", Buffer.from(input)),
    finish: () => stdin.emit("data", Buffer.from("\x1b")),
  };
}

describe("Bedrock picker opt-in", () => {
  it("switches away and back using a configured profile and checks the proposed pair", async () => {
    vi.stubEnv("AWS_REGION", "us-east-1");
    stubFetch(["claude-demo"]);
    const id = "us.anthropic.claude-sonnet-4-6";
    vi.mocked(fetchBedrockModels).mockResolvedValue([{ id, contextWindow: 1000000 }]);
    const context = createContext({ provider: "bedrock", model: id, bedrockProfile: "work", anthropicApiKey: "test" });
    context.setProvider = provider => { context.config.provider = provider; return null; };
    context.setModel = model => { context.config.model = model; return null; };
    await modelCommand.execute("claude-demo", context);
    expect(context.config.provider).toBe("anthropic");
    const allowed = await fetchAvailableModels({ ...context.config, orgAllowedModels: [id] });
    expect(allowed.models).toContainEqual(expect.objectContaining({ provider: "bedrock", id }));
    const picker = await openContextPicker(context);
    picker.send(id);
    expect(picker.stdout.write.mock.lastCall?.[0]).toContain(`❯ ${id}`);
    picker.send("\r");
    expect(messageText(await picker.result)).toContain("switched to bedrock");
    expect(context.config).toMatchObject({ provider: "bedrock", model: id });
    expect(fetchBedrockModels).toHaveBeenLastCalledWith("work");
    vi.mocked(fetchBedrockModels).mockClear();
    await fetchAvailableModels({ ...context.config, provider: "anthropic", orgAllowedProviders: ["anthropic"] });
    expect(fetchBedrockModels).not.toHaveBeenCalled();
  });

  it("remembers a CLI opt-in without a named profile but ignores ambient AWS settings alone", async () => {
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_PROFILE", "ambient");
    stubFetch();
    const { resolveStartupSelection } = await import("../config/startup.js");
    const base = createContext({ provider: "anthropic", model: "claude-demo" }).config;
    vi.mocked(fetchBedrockModels).mockReset().mockResolvedValue([]);
    await fetchAvailableModels(base);
    expect(fetchBedrockModels).not.toHaveBeenCalled();
    const selected = await resolveStartupSelection(base, { cliProvider: "bedrock" });
    await fetchAvailableModels({ ...selected, provider: "anthropic", model: "claude-demo" });
    expect(fetchBedrockModels).toHaveBeenCalledOnce();
  });
});

describe("model picker active row", () => {
  it("marks and highlights only the current provider's row when two providers share a model ID", async () => {
    const { rows, result, finish } = await openSharedIdPicker("openrouter", "shared-model");
    try {
      const active = rows().filter((line) => line.includes("◀"));
      expect(active).toHaveLength(1);
      expect(active[0]).toContain("❯ shared-model ◀");
      expect(rows().find((line) => line.includes("[anthropic]") && line.includes("shared-model"))).not.toContain("◀");
    } finally {
      finish();
      await result;
    }
  });

  it("highlights the first row without marking it when the exact pair is absent", async () => {
    const { rows, result, finish } = await openSharedIdPicker("ollama", "shared-model");
    try {
      expect(rows().some((line) => line.includes("◀"))).toBe(false);
      expect(rows()[0]).toContain("❯ claude-demo");
    } finally {
      finish();
      await result;
    }
  });

  it("marks no row active when /model <name> asks which provider to use for a different model", async () => {
    // Configured on anthropic/claude-demo; both providers list the requested shared-model.
    const { rows, output, context, result, finish } = await openSharedIdPicker("anthropic", "claude-demo", "shared-model");
    try {
      expect(output()).toContain("Select provider for shared-model");
      expect(rows()).toHaveLength(2);
      expect(rows().some((line) => line.includes("◀"))).toBe(false);
      // The default selection is unchanged: the current provider's row for the requested model.
      expect(rows().find((line) => line.includes("❯"))).toMatch(/❯ shared-model(?! \[)/);
    } finally {
      finish();
      expect(messageText(await result)).toContain("Kept model as claude-demo");
      expect(context.setModel).not.toHaveBeenCalled();
    }
  });

  it("still marks the configured pair when it is one of the /model <name> choices", async () => {
    // Already on openrouter/shared-model: that row is genuinely active.
    const { rows, result, finish } = await openSharedIdPicker("openrouter", "shared-model", "shared-model");
    try {
      const active = rows().filter((line) => line.includes("◀"));
      expect(active).toHaveLength(1);
      expect(active[0]).toContain("❯ shared-model ◀");
      expect(active[0]).not.toContain("[anthropic]");
    } finally {
      finish();
      await result;
    }
  });
});

describe("model picker with no matching models", () => {
  it("says that no models match the filter and how to recover", async () => {
    const { context, stdout, stdin, result, send } = await openPicker();
    const frame = () => (stdout.write.mock.lastCall?.[0] as string).split("\r\n");
    try {
      const height = frame().length;
      send("coder");
      expect(frame()).toHaveLength(height);
      expect(frame()[3]).toContain("❯ vendor/coder-demo");
      expect(frame().join("\n")).not.toContain("No models match");

      send("zz");
      expect(frame()).toHaveLength(height);
      expect(frame()[0]).toContain("(0 of 2)");
      expect(frame()[2]).toContain("Filter: coderzz");
      expect(frame()[3]).toContain('No models match "coderzz"');
      expect(frame()[4]).toContain(
        `${formatKeys("backspace")} to edit · ${formatKeys("ctrl+r")} to refresh · ${formatKeys("escape")} to cancel`,
      );

      send("\r");
      send("\x1b[<0;8;4M\x1b[<0;8;4m");
      expect(stdin.listenerCount("data")).toBe(1);
      expect(context.setModel).not.toHaveBeenCalled();

      send("\x7f\x7f");
      expect(frame()).toHaveLength(height);
      expect(frame()[3]).toContain("❯ vendor/coder-demo");
      expect(frame().join("\n")).not.toContain("No models match");
      send("\r");
      expect(messageText(await result)).toContain("Model changed to: vendor/coder-demo");
    } finally {
      send("\x03");
      await result;
    }
  });

  it("leaves the refresh key out of the hint when the picker cannot refresh", async () => {
    const { output, result, send, finish } = await openSharedIdPicker("anthropic", "claude-demo", "shared-model");
    try {
      send("zz");
      expect(output()).toContain('No models match "zz"');
      expect(output()).toContain(`${formatKeys("backspace")} to edit · ${formatKeys("escape")} to cancel`);
      expect(output()).not.toContain("refresh");
    } finally {
      finish();
      await result;
    }
  });

  it("puts the message and the hint on one line when the list is one row tall", async () => {
    const { stdout, result, send } = await openPicker(["claude-demo"], 9);
    const frame = () => (stdout.write.mock.lastCall?.[0] as string).split("\r\n");
    try {
      send("coder");
      const height = frame().length;
      expect(frame()[3]).toContain("❯ vendor/coder-demo");
      send("zz");
      expect(frame()).toHaveLength(height);
      expect(frame()[3]).toContain(`No models match "coderzz" · ${formatKeys("backspace")} to edit`);
      expect(frame()[3]).toContain(`${formatKeys("escape")} to cancel`);
    } finally {
      send("\x03");
      await result;
    }
  });
});

describe("commands/model", () => {
  it("copies the highlighted filtered ID without switching until Enter", async () => {
    const { context, stdout, result, send } = await openPicker();
    try {
      for (const key of "coder") send(key);
      expect(stdout.write.mock.calls.flat().join("")).toContain("Filter: coder");
      send("\x19");
      expect(writeClipboard).toHaveBeenCalledWith(stdout, "vendor/coder-demo", expect.any(Function));
      expect(stdout.write.mock.lastCall?.[0]).toContain("(1 of 2)\x1b[0m\x1b[32m  ✓ Copied to clipboard");
      expect(context.setModel).not.toHaveBeenCalled();
      expect(context.setProvider).not.toHaveBeenCalled();

      send("\r");
      expect(messageText(await result)).toContain("Model changed to: vendor/coder-demo");
      expect(context.setModel).toHaveBeenCalledWith("vendor/coder-demo");
      expect(context.setProvider).toHaveBeenCalledWith("openrouter");
    } finally {
      send("\x1b");
    }
  });

  it.each(["jamba", "kimi"])("types j and k into the filter for %s", async (query) => {
    const { context, stdout, result, send } = await openPicker(["claude-demo", "jamba-demo", "kimi-demo"]);
    try {
      for (const key of query) send(key);
      expect(stdout.write.mock.lastCall?.[0]).toContain(`Filter: ${query}`);
      expect(stdout.write.mock.lastCall?.[0]).toContain(`❯ ${query}-demo`);
      send("\r");
      expect(messageText(await result)).toContain(`Model changed to: ${query}-demo`);
      expect(context.setModel).toHaveBeenCalledWith(`${query}-demo`);
    } finally {
      send("\x1b");
      await result;
    }
  });

  it.each(["jamba", "kimi"])("filters by %s delivered in one read", async (query) => {
    const { context, stdout, result, send } = await openPicker(["claude-demo", "jamba-demo", "kimi-demo"]);
    try {
      send(query);
      expect(stdout.write.mock.lastCall?.[0]).toContain(`Filter: ${query}\x1b[0m`);
      expect(stdout.write.mock.lastCall?.[0]).toContain(`❯ ${query}-demo`);
      send("\r");
      expect(messageText(await result)).toContain(`Model changed to: ${query}-demo`);
      expect(context.setModel).toHaveBeenCalledWith(`${query}-demo`);
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("handles keys that share a read with filter text", async () => {
    const { result, stdout, send } = await openPicker(["jk-a", "jk-b", "claude-demo"]);
    try {
      send("jkx\x7f\x1b[B");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: jk\x1b[0m");
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ jk-b");
      send("\x7f\x7fjk-a\r");
      expect(messageText(await result)).toContain("Model changed to: jk-a");
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("keeps control sequences and non-ASCII bytes out of a batched filter", async () => {
    const { result, stdout, send } = await openPicker(["claude-demo", "kimi-demo"]);
    try {
      send("\x1b[200~kimi\x1b[201~");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: kimi\x1b[0m");
      send("\x1b[1;5C");
      send("\x1bOP");
      send("\t");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: kimi\x1b[0m");
      send("-dé");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: kimi-d\x1b[0m");
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ kimi-demo");
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("keeps Up and Down as navigation after typing j or k", async () => {
    const { result, stdout, send } = await openPicker(["jk-a", "jk-b"]);
    try {
      send("j");
      send("k");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: jk");
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ jk-a");
      send("\x1b[B");
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ jk-b");
      send("\x1b[A");
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ jk-a");
      send("\x1b[B");
      send("\r");
      expect(messageText(await result)).toContain("Model changed to: jk-b");
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("matches each whitespace-separated filter word in any order", async () => {
    const { result, stdout, send } = await openPicker(["claude-sonnet-4-5", "claude-haiku-4-5"]);
    try {
      for (const key of "sonnet claude") send(key);
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: sonnet claude");
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ claude-sonnet-4-5");
      expect(stdout.write.mock.lastCall?.[0]).not.toContain("claude-haiku-4-5");
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("keeps single-word filters with trailing whitespace as literal substrings", async () => {
    const { result, stdout, send } = await openPicker(["claude-sonnet-4-5", "claude-haiku-4-5"]);
    try {
      for (const key of "claude ") send(key);
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: claude ");
      expect(stdout.write.mock.lastCall?.[0]).not.toContain("❯ claude-sonnet-4-5");
    } finally {
      send("\x1b");
      await result;
    }
  });

  it("preserves filter input delivered with mouse reports", async () => {
    const { stdout, result, send } = await openPicker();
    try {
      send("\x1b[<0;12;4Mc");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: c");

      send("o\x1b[<0;12;4mr");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: cor");
    } finally {
      send("\x1b");
      await result;
    }
  });

  it.each([
    ["Ctrl+C", "\x1b[<0;12;", "\x03"],
    ["Escape", "\x1b[<0;12;", "\x1b"],
    ["Ctrl+C during X10", "\x1b[M ", "\x03"],
    ["Escape during X10", "\x1b[M ", "\x1b"],
    ["coalesced Ctrl+C", "\x1b[<0;12;", "c\x03"],
  ])("cancels with %s after an incomplete mouse report", async (_name, prefix, key) => {
    const { stdin, result, send } = await openPicker();
    vi.useFakeTimers();
    try {
      send(prefix);
      send(key);
      vi.runAllTimers();
      expect(stdin.listenerCount("data")).toBe(0);
      expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
      expect(messageText(await result)).toContain("Kept model as claude-demo");
    } finally {
      send("\x03");
      send("\x03");
      await result;
    }
  });

  it("keeps split X10 payloads out of the filter and processes the next key", async () => {
    const { stdout, result, send } = await openPicker();
    try {
      const report = "\x1b[M ca";
      for (let split = 1; split < report.length; split++) {
        send(report.slice(0, split));
        send(report.slice(split) + "c");
        expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: c\x1b");
        send("\x7f");
      }
      send("\x1b[M ");
      send("c");
      send("a");
      expect(stdout.write.mock.lastCall?.[0]).not.toContain("Filter:");

      send(Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x83]));
      send("ac");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: c\x1b");
    } finally {
      send("\x03");
      await result;
    }
  });

  it("drops stale and oversized mouse prefixes before handling real keys", async () => {
    const { stdout, result, send } = await openPicker();
    vi.useFakeTimers();
    try {
      send("\x1b[M ");
      vi.runOnlyPendingTimers();
      send("a");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: a\x1b");
      send("\x7f");

      send("\x1b[<" + "9".repeat(64));
      send("c");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: c\x1b");
    } finally {
      send("\x03");
      await result;
    }
  });

  it("keeps navigation escape sequences intact after an interrupted mouse report", async () => {
    const { stdout, result, send } = await openPicker();
    try {
      send("\x1b[<0;12;");
      send("\x1b[B\x19");
      expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(stdout, "vendor/coder-demo", expect.any(Function));
    } finally {
      send("\x03");
      await result;
    }
  });

  it("highlights the hovered model without moving the viewport or choosing it", async () => {
    const models = Array.from({ length: 8 }, (_, i) => `claude-${i}`);
    const { context, stdout, result, send } = await openPicker(models, 12);
    try {
      send("\x1b[<35;8;7M");
      const frame = stdout.write.mock.lastCall?.[0].split("\r\n");
      expect(frame?.[6]).toContain("❯ claude-3");
      expect(frame?.[3]).toContain("claude-0");
      expect(context.setModel).not.toHaveBeenCalled();
      send("\r");
      expect(messageText(await result)).toContain("Model changed to: claude-3");
    } finally {
      send("\x03");
      await result;
    }
  });

  it("scrolls the filtered model list in both directions without choosing a model", async () => {
    const models = Array.from({ length: 8 }, (_, i) => `claude-${i}`);
    const { context, stdout, result, send } = await openPicker(models, 12);
    const down = "\x1b[<65;8;5M";
    const up = "\x1b[<64;8;5M";
    try {
      send("l");
      send(down.repeat(12));
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ claude-7");
      expect(stdout.write.mock.lastCall?.[0]).toContain("5-8 of 8");
      send(up.repeat(4));
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ claude-3");
      expect(stdout.write.mock.lastCall?.[0]).toContain("2-5 of 8");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: l");
      expect(context.setModel).not.toHaveBeenCalled();
      send("\r");
      expect(messageText(await result)).toContain("Model changed to: claude-3");
    } finally {
      send("\x03");
      await result;
    }
  });

  it("chooses a model only on a matching click release", async () => {
    const { context, stdout, stdin, result, send } = await openPicker();
    try {
      expect(stdout.write.mock.calls.flat().join("")).toContain("\x1b[?1003h");
      send("\x1b[<0;8;5m"); // release without a press
      send("\x1b[<0;8;2M\x1b[<0;8;2m"); // header, not a model
      send("\x1b[<0;8;5M");
      expect(stdout.write.mock.lastCall?.[0]).toContain("❯ vendor/coder-demo");
      expect(stdin.listenerCount("data")).toBe(1);
      send("\x1b[<0;8;5m");
      expect(stdin.listenerCount("data")).toBe(0);
      expect(messageText(await result)).toContain("Model changed to: vendor/coder-demo");
      expect(context.setProvider).toHaveBeenCalledWith("openrouter");
      expect(writeClipboard).not.toHaveBeenCalled();
      expect(stdout.write.mock.lastCall?.[0]).toContain("\x1b[?1003l");
    } finally {
      send("\x03");
      await result;
    }
  });

  it("does not choose a model when a drag ends back at its starting point", async () => {
    const { result, send } = await openPicker();
    send("\x1b[<0;8;5M\x1b[<32;9;5M\x1b[<0;8;5m\x03");
    expect(messageText(await result)).toContain("Kept model as claude-demo");
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it("copies dragged text on release and restores mouse input on exit", async () => {
    const { context, stdout, stdin, result, send } = await openPicker();
    try {
      expect(stdout.write.mock.calls.flat().join("")).toContain("\x1b[?1002h");
      send("\x1b[<0;12;4M\x1b[<32;");
      send("16;4M");
      expect(stdout.write.mock.lastCall?.[0]).toContain("\x1b[7mdemo\x1b[0m");
      expect(writeClipboard).not.toHaveBeenCalled();
      send("\x1b[<0;16;4m");
      expect(writeClipboard).toHaveBeenCalledOnce();
      expect(writeClipboard).toHaveBeenCalledWith(stdout, "demo", expect.any(Function));
      expect(stdout.write.mock.lastCall?.[0]).toContain("(2 of 2)\x1b[0m\x1b[32m  ✓ Copied to clipboard");
      expect(context.setProvider).not.toHaveBeenCalled();
      expect(context.setModel).not.toHaveBeenCalled();

      send("\x1b");
      expect(messageText(await result)).toContain("Kept model as claude-demo");
      expect(stdin.listenerCount("data")).toBe(0);
      expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
      expect(stdout.write.mock.lastCall?.[0]).toContain("\x1b[?1002l");
    } finally {
      send("\x1b");
    }
  });

  it("clears clipboard feedback without losing the filter and ignores late results on close", async () => {
    const { context, stdout, result, send } = await openPicker();
    vi.useFakeTimers();
    try {
      vi.mocked(writeClipboard).mockImplementationOnce((_stdout, _text, onResult) => {
        onResult?.("Clipboard unavailable");
      });
      for (const key of "coder") send(key);
      send("\x19");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Clipboard unavailable");
      vi.advanceTimersByTime(2000);
      expect(stdout.write.mock.lastCall?.[0]).not.toContain("Clipboard unavailable");
      expect(stdout.write.mock.lastCall?.[0]).toContain("Filter: coder");

      send("z");
      send("\x19");
      expect(stdout.write.mock.lastCall?.[0]).toContain("No model to copy");
      expect(writeClipboard).toHaveBeenCalledOnce();
      send("\x7f");
      vi.mocked(writeClipboard).mockImplementationOnce(() => {});
      send("\x19");
      const lateResult = vi.mocked(writeClipboard).mock.lastCall?.[2];
      expect(lateResult).toBeDefined();
      send("\x1b");
      vi.runAllTimers();
      await result;
      const writesBeforeCallback = stdout.write.mock.calls.length;
      lateResult?.("Copied to clipboard");
      vi.runAllTimers();
      expect(stdout.write).toHaveBeenCalledTimes(writesBeforeCallback);
      expect(context.setProvider).not.toHaveBeenCalled();
      expect(context.setModel).not.toHaveBeenCalled();
    } finally {
      send("\x1b");
    }
  });

  it("matches a bare model against OpenRouter's provider-prefixed catalog name", async () => {
    stubFetch([], ["openai/gpt-5.6-sol"]);

    const { models } = await fetchAvailableModels({
      ...createContext({ provider: "openai", openaiApiKey: "openai-key", openrouterApiKey: "openrouter-key" }).config,
    });

    expect(findMatchingModels(models, "gpt-5.6-sol")).toEqual([
      { id: "openai/gpt-5.6-sol", provider: "openrouter" },
    ]);
  });

  it("returns every provider for a bare model that OpenAI and OpenRouter both offer", async () => {
    stubFetch([], ["openai/gpt-5.6-sol"]);
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes("api.openai.com")) {
        return { ok: true, json: async () => ({ data: [{ id: "gpt-5.6-sol" }] }) } as any;
      }
      if (url.includes("openrouter.ai/api/v1/models")) {
        return { ok: true, json: async () => ({ data: [{ id: "openai/gpt-5.6-sol" }] }) } as any;
      }
      throw new Error("unreachable");
    }) as any;

    const { models } = await fetchAvailableModels({
      ...createContext({ openaiApiKey: "openai-key", openrouterApiKey: "openrouter-key" }).config,
    });

    expect(findMatchingModels(models, "gpt-5.6-sol")).toEqual([
      { id: "gpt-5.6-sol", provider: "openai" },
      { id: "openai/gpt-5.6-sol", provider: "openrouter" },
    ]);
  });

  it("discovers OpenAI models via the org gateway when gateway auth is present (no personal key)", async () => {
    // Reviewer scenario: enrolled developer has gateway auth + an OpenRouter key.
    // Discovery must query the gateway (not api.openai.com) and surface the OpenAI
    // model so --model routing does not switch away to OpenRouter.
    const seen: { url: string; auth?: string }[] = [];
    globalThis.fetch = vi.fn(async (input: any, init: any) => {
      const url = String(input);
      const auth = init?.headers?.Authorization ?? init?.headers?.authorization;
      seen.push({ url, auth });
      if (url.includes("gateway.corp")) {
        return { ok: true, json: async () => ({ data: [{ id: "gpt-4o" }] }) } as any;
      }
      if (url.includes("openrouter.ai/api/v1/models")) {
        return { ok: true, json: async () => ({ data: [{ id: "openai/gpt-4o" }] }) } as any;
      }
      // Ollama fallback and anything else: empty.
      return { ok: true, json: async () => ({ data: [] }) } as any;
    }) as any;

    const { models } = await fetchAvailableModels({
      ...createContext({
        openrouterApiKey: "openrouter-key",
        openaiApiKey: undefined,
        openaiGatewayAuth: true,
        openaiBaseURL: "https://gateway.corp/v1",
        openaiHeaders: { Authorization: "Bearer gw-secret" },
      }).config,
    });

    // The OpenAI gateway was queried (not the public endpoint) with the gw token.
    expect(seen.some((r) => r.url.startsWith("https://gateway.corp/v1/models"))).toBe(true);
    expect(seen.some((r) => r.url.includes("api.openai.com"))).toBe(false);
    expect(seen.find((r) => r.url.includes("gateway.corp"))?.auth).toBe("Bearer gw-secret");
    // Both the gateway OpenAI model and the OpenRouter variant are discovered.
    expect(findMatchingModels(models, "gpt-4o")).toEqual([
      { id: "gpt-4o", provider: "openai" },
      { id: "openai/gpt-4o", provider: "openrouter" },
    ]);
  });

  it("preserves gateway model aliases that the public OpenAI filter would discard", async () => {
    // A gateway returns the org's own catalog; non-public IDs must survive.
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes("gateway.corp")) {
        return {
          ok: true,
          json: async () => ({ data: [{ id: "gpt-4o" }, { id: "corp-coder" }, { id: "anthropic/claude-sonnet-4" }] }),
        } as any;
      }
      return { ok: true, json: async () => ({ data: [] }) } as any;
    }) as any;

    const { models } = await fetchAvailableModels({
      ...createContext({
        openaiApiKey: undefined,
        openaiGatewayAuth: true,
        openaiBaseURL: "https://gateway.corp/v1",
        openaiHeaders: { Authorization: "Bearer gw-secret" },
      }).config,
    });

    const ids = models.filter((m) => m.provider === "openai").map((m) => m.id).sort();
    expect(ids).toEqual(["anthropic/claude-sonnet-4", "corp-coder", "gpt-4o"]);
    expect(findMatchingModels(models, "corp-coder")).toEqual([{ id: "corp-coder", provider: "openai" }]);
  });

  it("still filters the PUBLIC OpenAI endpoint to chat models by name", async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes("api.openai.com")) {
        return { ok: true, json: async () => ({ data: [{ id: "gpt-4o" }, { id: "whisper-1" }, { id: "text-embedding-3-small" }] }) } as any;
      }
      return { ok: true, json: async () => ({ data: [] }) } as any;
    }) as any;

    const { models } = await fetchAvailableModels({
      ...createContext({ openaiApiKey: "openai-key" }).config,
    });
    const ids = models.filter((m) => m.provider === "openai").map((m) => m.id);
    expect(ids).toEqual(["gpt-4o"]); // whisper + embeddings filtered out
  });

  it("builds the gateway /models URL preserving the query string", async () => {
    let requestedUrl = "";
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes("gateway.corp")) {
        requestedUrl = url;
        return { ok: true, json: async () => ({ data: [{ id: "corp-coder" }] }) } as any;
      }
      return { ok: true, json: async () => ({ data: [] }) } as any;
    }) as any;

    await fetchAvailableModels({
      ...createContext({
        openaiApiKey: undefined,
        openaiGatewayAuth: true,
        openaiBaseURL: "https://gateway.corp/v1?tenant=team-a",
        openaiHeaders: { Authorization: "Bearer gw-secret" },
      }).config,
    });

    // /models goes in the path, query is preserved — not `/v1?tenant=team-a/models`.
    expect(requestedUrl).toBe("https://gateway.corp/v1/models?tenant=team-a");
  });

  it("returns every provider for an ambiguous model so startup can prompt for a choice", async () => {
    stubFetch(["shared-model"], ["shared-model"]);

    const { models } = await fetchAvailableModels({
      ...createContext({ anthropicApiKey: "anthropic-key", openrouterApiKey: "openrouter-key" }).config,
    });

    expect(models.filter((candidate) => candidate.id === "shared-model").map((candidate) => candidate.provider))
      .toEqual(["anthropic", "openrouter"]);
  });

  it("returns no candidates for an unavailable model", async () => {
    stubFetch(["claude-sonnet"], ["anthropic/claude-sonnet"]);

    const { models } = await fetchAvailableModels({
      ...createContext({ anthropicApiKey: "anthropic-key", openrouterApiKey: "openrouter-key" }).config,
    });

    expect(models.filter((candidate) => candidate.id === "missing-model")).toEqual([]);
  });

  it("follows Gemini nextPageToken and merges compatible models across pages", async () => {
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      urls.push(url);
      if (!url.includes("generativelanguage.googleapis.com")) throw new Error("unreachable");
      const token = new URL(url).searchParams.get("pageToken");
      const body = token
        ? {
            models: [
              { name: "models/gemini-a", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 10 },
              { name: "models/embed-x", supportedGenerationMethods: ["embedContent"] },
              { name: "models/gemini-c", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 30 },
            ],
            nextPageToken: "p2",
          }
        : {
            models: [{ name: "models/gemini-a", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 10 }],
            nextPageToken: "p2",
          };
      return { ok: true, json: async () => body } as any;
    }) as any;

    const { models } = await fetchAvailableModels({ ...createContext({ geminiApiKey: "g-key" }).config });

    expect(models.filter((m) => m.provider === "gemini")).toEqual([
      { id: "gemini-a", provider: "gemini", contextWindow: 10 },
      { id: "gemini-c", provider: "gemini", contextWindow: 30 },
    ]);
    expect(urls.filter((u) => u.includes("generativelanguage"))).toHaveLength(2);
  });

  it("lists Vertex AI models alongside the other providers", async () => {
    stubFetch([]);
    fetchVertexAIModelsMock.mockResolvedValue(["vertex/gemini-3.5-pro"]);

    const context = createContext({ vertexAICredentialsPath: "/tmp/sa.json", vertexAILocation: "us-east5" });
    const result = await modelCommand.execute("vertex/gemini-3.5-pro", context);

    expect(fetchVertexAIModelsMock).toHaveBeenCalledWith("/tmp/sa.json", "us-east5");
    expect(context.setModel).toHaveBeenCalledWith("vertex/gemini-3.5-pro");
    expect(messageText(result)).toContain("Model changed to: vertex/gemini-3.5-pro");
  });

  it("matches a bare Vertex Gemini model to its canonical catalog identifier", async () => {
    stubFetch([]);
    fetchVertexAIModelsMock.mockResolvedValue(["vertex/gemini-3.6-flash"]);

    const context = createContext({ provider: "openai", vertexAICredentialsPath: "/tmp/sa.json" });
    const result = await modelCommand.execute("gemini-3.6-flash", context);

    expect(context.setModel).toHaveBeenCalledWith("gemini-3.6-flash");
    expect(context.setProvider).toHaveBeenCalledWith("vertex-ai");
    expect(messageText(result)).toContain("switched to vertex-ai");
  });

  // A misread key file used to be swallowed, so /model just showed no Vertex
  // entries — indistinguishable from a provider that has nothing to offer.
  it("reports why Vertex AI produced no models instead of hiding the failure", async () => {
    stubFetch(["claude-sonnet-4-20250514"]);
    fetchVertexAIModelsMock.mockRejectedValue(
      new Error("Unable to read Vertex AI credentials from /tmp/sa.json: ENOENT"),
    );

    const context = createContext({
      anthropicApiKey: "test-key",
      vertexAICredentialsPath: "/tmp/sa.json",
    });
    const result = await modelCommand.execute("vertex/gemini-3.5-pro", context);

    expect(context.setModel).not.toHaveBeenCalled();
    expect(messageText(result)).toContain("not found");
    expect(messageText(result)).toContain("Vertex AI models unavailable");
    expect(messageText(result)).toContain("ENOENT");
  });

  it("surfaces the Vertex AI failure when it is the only configured provider", async () => {
    stubFetch([]);
    fetchVertexAIModelsMock.mockRejectedValue(new Error("missing required key: project_id"));

    const context = createContext({ vertexAICredentialsPath: "/tmp/sa.json" });
    const result = await modelCommand.execute("", context);

    expect(context.setPickerActive).not.toHaveBeenCalled();
    expect(messageText(result)).toContain("No providers reachable");
    expect(messageText(result)).toContain("missing required key: project_id");
  });

  it("does not query Vertex AI when no credentials path is configured", async () => {
    stubFetch(["claude-sonnet-4-20250514"]);

    const context = createContext({ anthropicApiKey: "test-key", vertexAICredentialsPath: undefined });
    const result = await modelCommand.execute("claude-sonnet-4-20250514", context);

    expect(fetchVertexAIModelsMock).not.toHaveBeenCalled();
    expect(messageText(result)).not.toContain("Vertex AI models unavailable");
  });

  it("lists OpenRouter models and auto-switches provider when an OpenRouter model is selected", async () => {
    stubFetch([], ["anthropic/claude-sonnet-4.5", "deepseek/deepseek-chat-v3.1"]);

    const context = createContext({
      provider: "anthropic",
      openrouterApiKey: "sk-or-v1-test",
    });
    const result = await modelCommand.execute("deepseek/deepseek-chat-v3.1", context);

    expect(context.setModel).toHaveBeenCalledWith("deepseek/deepseek-chat-v3.1");
    expect(context.setProvider).toHaveBeenCalledWith("openrouter");
    expect(messageText(result)).toContain("Model changed to: deepseek/deepseek-chat-v3.1 (switched to openrouter)");
  });

  it("rejects an out-of-policy pair atomically — neither provider nor model is changed", async () => {
    stubFetch([], ["anthropic/claude-sonnet-4.5"]);

    const context = createContext({
      provider: "openai",
      model: "gpt-5.4",
      openaiApiKey: "k",
      openrouterApiKey: "sk-or-v1-test",
      orgAllowedModels: ["gpt-5.4"],
    });
    const result = await modelCommand.execute("anthropic/claude-sonnet-4.5", context);

    expect(messageText(result)).toContain("not permitted by your organization");
    // Atomic: a rejected model must not leave a changed provider behind.
    expect(context.setProvider).not.toHaveBeenCalled();
    expect(context.setModel).not.toHaveBeenCalled();
  });

  it("keeps the direct provider for an OpenRouter slug with the same provider prefix", async () => {
    stubFetch([], ["anthropic/claude-sonnet-4.5"]);

    const context = createContext({
      provider: "anthropic",
      openrouterApiKey: "sk-or-v1-test",
    });
    const result = await modelCommand.execute("anthropic/claude-sonnet-4.5", context);

    expect(context.setModel).toHaveBeenCalledWith("anthropic/claude-sonnet-4.5");
    expect(context.setProvider).not.toHaveBeenCalled();
    expect(messageText(result)).toBe("Model changed to: anthropic/claude-sonnet-4.5");
  });

  it("warns with the catalog context window when the conversation no longer fits the new model", async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      if (String(input).includes("openrouter.ai/api/v1/models")) {
        return { ok: true, json: async () => ({ data: [{ id: "vendor/small-demo", context_length: 128_000 }] }) } as any;
      }
      throw new Error("unreachable");
    }) as any;

    const context = createContext({ provider: "anthropic", openrouterApiKey: "sk-or-v1-test" });
    context.conversation = {
      tokenCount: 180_000,
      getSystemPrompt: () => "",
      getManualContextWindow: () => undefined,
    } as any;
    context.toolRegistry = new ToolRegistry();
    const result = await modelCommand.execute("vendor/small-demo", context);

    expect(context.setModel).toHaveBeenCalledWith("vendor/small-demo");
    expect(messageText(result)).toBe(
      "Model changed to: vendor/small-demo (switched to openrouter)\n\n"
      + "Conversation uses ~180k tokens; vendor/small-demo has 128k. Run /compact before continuing.",
    );
  });

  it("swallows OpenRouter API errors gracefully when fetching models", async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      if (String(input).includes("openrouter.ai")) {
        return { ok: false, status: 500 } as any;
      }
      throw new Error("unreachable");
    }) as any;

    const context = createContext({ openrouterApiKey: "sk-or-v1-test" });
    const result = await modelCommand.execute("", context);

    expect(messageText(result)).toContain("No providers reachable");
  });

  it("shows on-disk size for Ollama models with valid size and preserves selection and copy IDs", async () => {
    const fetchMock = vi.fn(async (input: any) => {
      if (String(input).includes("/api/tags")) {
        return {
          ok: true,
          json: async () => ({
            models: [
              { name: "qwen2.5:7b", size: 5046586573 },
              { name: "llama3.2:latest" },
              { name: "bad-zero:1b", size: 0 },
              { name: "bad-str:1b", size: "4.7GB" },
            ],
          }),
        } as any;
      }
      throw new Error("unreachable");
    });
    globalThis.fetch = fetchMock as any;

    const context = createContext({ provider: "ollama", model: "llama3.2:latest" });
    const stdin = Object.assign(new EventEmitter(), {
      isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
    });
    const writes: string[] = [];
    const stdout = { rows: 24, columns: 100, write: vi.fn((chunk: string) => { writes.push(chunk); }) };
    vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);

    const pending = modelCommand.execute("", context);
    await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1));

    const rendered = writes.join("");
    expect(rendered).toContain("qwen2.5:7b (4.7 GiB)");
    expect(rendered).toContain("llama3.2:latest");
    expect(rendered).not.toContain("bad-zero:1b (");
    expect(rendered).not.toContain("bad-str:1b (");
    // Single /api/tags request reused
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Filter to qwen2.5, copy its ID with Ctrl+Y, then select it with Enter.
    for (const ch of "qwen") stdin.emit("data", Buffer.from(ch));
    stdin.emit("data", Buffer.from("\x19"));
    expect(writeClipboard).toHaveBeenCalledWith(expect.anything(), "qwen2.5:7b", expect.any(Function));

    stdin.emit("data", Buffer.from("\r"));
    const result = await pending;
    expect(context.setModel).toHaveBeenCalledWith("qwen2.5:7b");
    expect(messageText(result)).toBe("Model changed to: qwen2.5:7b");
  });

  it("omits Ollama size on narrow terminals so provider tag and active marker stay visible", async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes("/api/tags")) {
        return {
          ok: true,
          json: async () => ({
            models: [{ name: "llama3.2", size: 5046586573 }],
          }),
        } as any;
      }
      if (url.includes("api.anthropic.com")) {
        return { ok: true, json: async () => ({ data: [{ id: "claude-demo" }] }) } as any;
      }
      throw new Error("unreachable");
    }) as any;

    const context = createContext({
      provider: "anthropic",
      model: "claude-demo",
      anthropicApiKey: "test-anthropic",
    });
    const stdin = Object.assign(new EventEmitter(), {
      isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
    });
    const writes: string[] = [];
    // width = columns - 1 = 23: "    llama3.2 [ollama]" (21) fits, but "    llama3.2 (4.7 GiB) [ollama]" (31) does not.
    const stdout = { rows: 24, columns: 24, write: vi.fn((chunk: string) => { writes.push(chunk); }) };
    vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);

    const pending = modelCommand.execute("", context);
    await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1));

    const rendered = writes.join("");
    expect(rendered).toContain("llama3.2 [ollama]");
    expect(rendered).not.toContain("(4.7 GiB)");

    stdin.emit("data", Buffer.from("\x1b"));
    await pending;
  });

  it("measures the Ollama size fit in terminal columns for wide-character model IDs", async () => {
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes("/api/tags")) {
        return { ok: true, json: async () => ({ models: [{ name: "界界界界界界界", size: 5046586573 }] }) } as any;
      }
      if (url.includes("api.anthropic.com")) {
        return { ok: true, json: async () => ({ data: [{ id: "claude-demo" }] }) } as any;
      }
      throw new Error("unreachable");
    }) as any;

    const context = createContext({ provider: "anthropic", model: "claude-demo", anthropicApiKey: "test-anthropic" });
    const stdin = Object.assign(new EventEmitter(), {
      isRaw: false, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(),
    });
    const writes: string[] = [];
    // width = columns - 1 = 30. "    界界界界界界界 (4.7 GiB) [ollama]" is 30 UTF-16 code units but 37
    // columns, so the size would clip [ollama]; "    界界界界界界界 [ollama]" is 27 columns and fits.
    const stdout = { rows: 24, columns: 31, write: vi.fn((chunk: string) => { writes.push(chunk); }) };
    vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);

    const pending = modelCommand.execute("", context);
    await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1));

    const rendered = writes.join("");
    expect(rendered).toContain("界界界界界界界 [ollama]");
    expect(rendered).not.toContain("(4.7 GiB)");

    stdin.emit("data", Buffer.from("\x1b"));
    await pending;
  });

  describe("Anthropic model pagination", () => {
    type Page = { data: { id: string; max_input_tokens?: number }[]; has_more?: boolean; last_id?: string | null };

    /** Serve the given Anthropic pages in order; an Error or a number fails that request. */
    function stubPages(...pages: (Page | Error | number)[]) {
      const requests: { url: URL; signal: AbortSignal }[] = [];
      globalThis.fetch = vi.fn(async (input: any, init: any) => {
        const url = new URL(String(input));
        if (url.hostname !== "api.anthropic.com") throw new Error("unreachable");
        const page = pages[requests.length];
        requests.push({ url, signal: init.signal });
        if (page === undefined || page instanceof Error) throw page ?? new Error("unexpected request");
        if (typeof page === "number") return { ok: false, status: page } as any;
        return { ok: true, json: async () => page } as any;
      }) as any;
      return requests;
    }

    const listIds = async () => (await fetchAvailableModels({
      ...createContext({ anthropicApiKey: "anthropic-key" }).config,
    })).models.map((model) => model.id);

    it("follows last_id as after_id under one shared deadline", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const requests = stubPages(
        { data: [{ id: "claude-c" }], has_more: true, last_id: "claude-c" },
        { data: [{ id: "claude-b" }], has_more: true, last_id: "claude/b" },
        { data: [{ id: "claude-a", max_input_tokens: 1000 }], has_more: false, last_id: "claude-a" },
      );

      const { models } = await fetchAvailableModels({
        ...createContext({ anthropicApiKey: "anthropic-key" }).config,
      });

      expect(models.map((model) => model.id)).toEqual(["claude-a", "claude-b", "claude-c"]);
      expect(models[0]?.contextWindow).toBe(1000);
      expect(requests.map((request) => request.url.searchParams.get("after_id")))
        .toEqual([null, "claude-c", "claude/b"]);
      expect(new Set(requests.map((request) => request.signal)).size).toBe(1);
      // The other call is the Ollama probe.
      expect(timeout.mock.calls.filter(([ms]) => ms === 5000)).toHaveLength(1);
    });

    it("keeps the single-page request unchanged", async () => {
      const requests = stubPages({ data: [{ id: "claude-a" }], has_more: false, last_id: "claude-a" });

      expect(await listIds()).toEqual(["claude-a"]);
      expect(requests.map((request) => request.url.href)).toEqual(["https://api.anthropic.com/v1/models"]);
    });

    it.each([undefined, null, ""])("stops when the cursor is %j", async (cursor) => {
      const requests = stubPages({ data: [{ id: "claude-a" }], has_more: true, last_id: cursor });

      expect(await listIds()).toEqual(["claude-a"]);
      expect(requests).toHaveLength(1);
    });

    it("stops when a cursor repeats, even non-consecutively", async () => {
      const requests = stubPages(
        { data: [{ id: "claude-a" }], has_more: true, last_id: "one" },
        { data: [{ id: "claude-b" }], has_more: true, last_id: "two" },
        { data: [{ id: "claude-c" }], has_more: true, last_id: "one" },
      );

      expect(await listIds()).toEqual(["claude-a", "claude-b", "claude-c"]);
      expect(requests).toHaveLength(3);
    });

    it("deduplicates model IDs across pages", async () => {
      stubPages(
        { data: [{ id: "claude-a" }, { id: "claude-b" }], has_more: true, last_id: "claude-b" },
        { data: [{ id: "claude-b" }, { id: "claude-c" }], has_more: false },
      );

      expect(await listIds()).toEqual(["claude-a", "claude-b", "claude-c"]);
    });

    it.each([
      ["an HTTP error", 500],
      ["a timeout", new DOMException("timed out", "TimeoutError")],
    ])("keeps already fetched models when a later page fails with %s", async (_name, failure) => {
      const requests = stubPages({ data: [{ id: "claude-a" }], has_more: true, last_id: "claude-a" }, failure);

      expect(await listIds()).toEqual(["claude-a"]);
      expect(requests).toHaveLength(2);
    });
  });
});
