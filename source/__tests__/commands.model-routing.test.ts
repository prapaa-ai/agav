import { describe, expect, it, vi } from "vitest";

import { deepCommand, fastCommand } from "../commands/model-routing.js";
import type { CommandContext } from "../commands/types.js";
import type { AgavConfig } from "../config/config.js";
import { PROVIDERS } from "../config/startup.js";
import { ToolRegistry } from "../tools/registry.js";

vi.mock("../utils/system-prompt.js", () => ({ buildSystemPrompt: async () => "baseline" }));
vi.mock("../skills/loader.js", () => ({ getCachedSkills: () => [], buildSkillCatalog: () => "" }));
vi.mock("../config/recent-models.js", () => ({ recordRecentModel: async () => {} }));

const createContext = (provider: AgavConfig["provider"]): CommandContext => ({
  conversation: {} as any,
  config: { provider, model: provider === "bedrock" ? "us.anthropic.claude-sonnet-4-6" : undefined } as any,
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
});

const route = async (command: typeof fastCommand, provider: AgavConfig["provider"]) => {
  const context = createContext(provider);
  await command.execute("", context);
  return (context.setModel as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
};

const ROUTED_PROVIDERS = PROVIDERS;

describe("commands/model-routing", () => {
  it("/fast routes each provider to its own model", async () => {
    await expect(route(fastCommand, "anthropic")).resolves.toBe("claude-haiku-5-5");
    await expect(route(fastCommand, "openai")).resolves.toBe("gpt-6-luna");
    await expect(route(fastCommand, "openrouter")).resolves.toBe("nvidia/nemotron-3.5-lightning:free");
    await expect(route(fastCommand, "nvidia")).resolves.toBe("nvidia/nemotron-3.5-bolt-e4b");
    await expect(route(fastCommand, "deepseek")).resolves.toBe("deepseek-flash");
    await expect(route(fastCommand, "gemini")).resolves.toBe("gemini-3.8-flash");
    await expect(route(fastCommand, "vertex-ai")).resolves.toBe("vertex/gemini-3.8-flash");
    await expect(route(fastCommand, "bedrock")).resolves.toBe("us.anthropic.claude-haiku-4-5-20251001-v1:0");
    await expect(route(fastCommand, "ollama")).resolves.toBe("gemma4:e4b");
  });

  it("/deep routes each provider to its own model", async () => {
    await expect(route(deepCommand, "anthropic")).resolves.toBe("claude-opus-5-5");
    await expect(route(deepCommand, "openai")).resolves.toBe("gpt-6.1-sol");
    await expect(route(deepCommand, "openrouter")).resolves.toBe("anthropic/claude-fable-5.1");
    await expect(route(deepCommand, "nvidia")).resolves.toBe("nvidia/nemotron-3-ultra-550b-a55b");
    await expect(route(deepCommand, "deepseek")).resolves.toBe("deepseek-v4-pro");
    await expect(route(deepCommand, "gemini")).resolves.toBe("gemini-3.1-pro-preview");
    await expect(route(deepCommand, "vertex-ai")).resolves.toBe("vertex/claude-opus-5-5");
    await expect(route(deepCommand, "bedrock")).resolves.toBe("us.anthropic.claude-opus-4-6-v1");
    await expect(route(deepCommand, "ollama")).resolves.toBe("qwen3.8:27b");
  });

  it("never silently falls back to an OpenAI model for another provider", async () => {
    for (const provider of ROUTED_PROVIDERS) {
      if (provider === "openai" || provider === "ollama") continue;
      await expect(route(fastCommand, provider)).resolves.not.toMatch(/^gpt-/);
      await expect(route(deepCommand, provider)).resolves.not.toMatch(/^gpt-/);
    }
  });

  it("keeps the selected Bedrock geography and does not guess for custom IDs", async () => {
    const context = createContext("bedrock");
    context.config.model = "eu.anthropic.claude-sonnet-4-6";
    await deepCommand.execute("", context);
    expect(context.setModel).toHaveBeenCalledWith("eu.anthropic.claude-opus-4-6-v1");
    context.config.model = "my-profile";
    expect(await fastCommand.execute("", context)).toMatchObject({ text: expect.stringContaining("fastModel.bedrock") });
    expect(context.setModel).toHaveBeenCalledOnce();
  });

  it("keeps system profile ARN scope, but requires mappings for application profiles", async () => {
    const context = createContext("bedrock");
    const prefix = "arn:aws:bedrock:us-east-1:123456789012:";
    context.config.model = prefix + "inference-profile/us.anthropic.claude-sonnet-4-6";
    await fastCommand.execute("", context);
    await deepCommand.execute("", context);
    expect(context.setModel).toHaveBeenNthCalledWith(1, "us.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect(context.setModel).toHaveBeenNthCalledWith(2, "us.anthropic.claude-opus-4-6-v1");
    context.config.model = prefix + "application-inference-profile/us.anthropic.claude-sonnet-4-6";
    expect(await deepCommand.execute("", context)).toMatchObject({ text: expect.stringContaining("deepModel.bedrock") });
    expect(context.setModel).toHaveBeenCalledTimes(2);
    context.config.fastModel = { bedrock: "custom-fast" };
    await fastCommand.execute("", context);
    expect(context.setModel).toHaveBeenLastCalledWith("custom-fast");
  });

  it("addresses Vertex AI models with the vertex/ prefix the provider expects", async () => {
    await expect(route(fastCommand, "vertex-ai")).resolves.toMatch(/^vertex\//);
    await expect(route(deepCommand, "vertex-ai")).resolves.toMatch(/^vertex\//);
  });

  it("reports the policy error instead of a success message when the change is rejected", async () => {
    // A rejected model change (e.g. org allowlist) must not surface a misleading
    // "Switched to …" result.
    const context = createContext("openai");
    (context.setModel as ReturnType<typeof vi.fn>).mockReturnValue(
      'Model "gpt-6-luna" is not permitted by your organization\'s policy.',
    );
    const result = await fastCommand.execute("", context);
    expect(result).toMatchObject({ type: "message" });
    expect((result as { text: string }).text).toContain("not permitted by your organization");
    expect((result as { text: string }).text).not.toContain("Switched to fast model");
  });

  it("reports success when the change is accepted", async () => {
    const context = createContext("openai");
    (context.setModel as ReturnType<typeof vi.fn>).mockReturnValue(null);
    const result = await deepCommand.execute("", context);
    expect((result as { text: string }).text).toContain("Switched to deep model");
  });
});

describe("fastModel and deepModel", () => {
  const run = async (command: typeof fastCommand, provider: AgavConfig["provider"], settings: Record<string, unknown>) => {
    const context = createContext(provider);
    Object.assign(context.config, settings);
    const result = await command.execute("", context);
    return {
      model: (context.setModel as ReturnType<typeof vi.fn>).mock.calls[0]?.[0],
      text: (result as { text: string }).text,
    };
  };

  it.each([
    ["one model ID", "llama3.2:3b"],
    ["a map with the active provider", { ollama: "llama3.2:3b", openai: "gpt-5.4-mini" }],
  ])("uses %s and names the setting", async (_name, choice) => {
    expect(await run(fastCommand, "ollama", { fastModel: choice, deepModel: "other" })).toEqual({
      model: "llama3.2:3b",
      text: "Switched to fast model: llama3.2:3b (fastModel in your config)",
    });
    expect(await run(deepCommand, "ollama", { deepModel: choice, fastModel: "other" })).toEqual({
      model: "llama3.2:3b",
      text: "Switched to deep model: llama3.2:3b (deepModel in your config)",
    });
  });

  it.each([
    ["no value", undefined],
    ["a map without the active provider", { openai: "gpt-5.4-mini" }],
    ["an empty model ID", " "],
    ["values of another type", { ollama: 3 }],
    ["null", null],
  ])("falls back to the built-in default for %s", async (_name, choice) => {
    expect(await run(fastCommand, "ollama", { fastModel: choice })).toEqual({
      model: "gemma4:e4b",
      text: "Switched to fast model: gemma4:e4b (built-in default)",
    });
    expect((await run(deepCommand, "ollama", { deepModel: choice })).model).toBe("qwen3.8:27b");
  });

  it("asks for another Vertex location only for the default deep model", async () => {
    const settings = { vertexAILocation: "us-east5", deepModel: "vertex/gemini-3.8-flash" };
    expect((await run(deepCommand, "vertex-ai", settings)).model).toBe("vertex/gemini-3.8-flash");
  });
});

describe("Vertex deep location compatibility", () => {
  it("rejects a regional switch without changing model or location", async () => {
    const context = createContext("vertex-ai");
    context.config.vertexAILocation = "us-east5";
    const result = await deepCommand.execute("", context);
    expect(context.setModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: "message", text: expect.stringContaining("vertexAILocation") });
    expect((result as { text: string }).text).toContain("global");
    expect(context.config.vertexAILocation).toBe("us-east5");
  });
  it.each([undefined, "global", "us", "eu"])("accepts location %s", async (location) => {
    const context = createContext("vertex-ai");
    context.config.vertexAILocation = location;
    await deepCommand.execute("", context);
    expect(context.setModel).toHaveBeenCalledWith("vertex/claude-opus-5-5");
    expect(context.config.vertexAILocation).toBe(location);
  });
});

describe("context window warning after a switch", () => {
  const withConversation = (usedTokens: number, window: number | undefined) => {
    const context = createContext("anthropic");
    (context.setModel as ReturnType<typeof vi.fn>).mockReturnValue(null);
    context.conversation = {
      tokenCount: usedTokens,
      getSystemPrompt: () => "",
      getManualContextWindow: () => undefined,
    } as any;
    context.toolRegistry = new ToolRegistry();
    context.provider = { getContextWindow: vi.fn(async () => window) } as any;
    return context;
  };

  it("warns with both numbers and suggests /compact when the conversation exceeds the new window", async () => {
    const context = withConversation(180_000, 128_000);
    const result = await fastCommand.execute("", context);
    expect(context.setModel).toHaveBeenCalledWith("claude-haiku-5-5");
    expect((result as { text: string }).text).toBe(
      "Switched to fast model: claude-haiku-5-5 (built-in default)\n\nConversation uses ~180k tokens; claude-haiku-5-5 has 128k. Run /compact before continuing.",
    );
    expect(context.provider!.getContextWindow).toHaveBeenCalledWith("claude-haiku-5-5");
  });

  it("warns when the conversation uses most of the new window", async () => {
    const result = await deepCommand.execute("", withConversation(110_000, 128_000));
    expect((result as { text: string }).text).toContain("Conversation uses ~110k tokens; claude-opus-5-5 has 128k. Run /compact");
  });

  it("does not warn when the conversation fits comfortably", async () => {
    const result = await fastCommand.execute("", withConversation(50_000, 128_000));
    expect((result as { text: string }).text).toBe("Switched to fast model: claude-haiku-5-5 (built-in default)");
  });

  it("does not warn when the new model's window is unknown", async () => {
    const result = await fastCommand.execute("", withConversation(5_000_000, undefined));
    expect((result as { text: string }).text).toBe("Switched to fast model: claude-haiku-5-5 (built-in default)");
  });
});
