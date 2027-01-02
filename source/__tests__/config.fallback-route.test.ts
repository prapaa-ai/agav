import { describe, expect, it } from "vitest";
import type { AgavConfig } from "../config/config.js";
import { fallbackConfigurationError, resolveFallbackRoute } from "../config/fallback.js";
import { providerConfigurationError } from "../config/startup.js";

const base: AgavConfig = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  effort: "high",
  maxTokens: 16384,
  maxIterations: 800,
  errorRetries: 5,
  permissionMode: "ask",
  anthropicApiKey: "sk-ant-test",
  openaiApiKey: "sk-test",
  nvidiaApiKey: "nvapi-test",
  vertexAICredentialsPath: "/tmp/sa.json",
};

describe("fallback route: vendor-prefixed model IDs", () => {
  it("preserves the full NVIDIA vendor ID, matching the fast alias", () => {
    const config = { ...base, provider: "nvidia" as const, model: "nvidia/nemotron-3.5-lightning-30b-a3b" };
    const full = resolveFallbackRoute(config, "nvidia/nemotron-3.5-bolt-e4b");
    expect(full).toEqual({ provider: "nvidia", model: "nvidia/nemotron-3.5-bolt-e4b" });
    expect(resolveFallbackRoute(config, "fast")).toEqual(full);
  });

  it("preserves the full NVIDIA vendor ID for the deep alias", () => {
    const config = { ...base, provider: "nvidia" as const, model: "nvidia/nemotron-3.5-lightning-30b-a3b" };
    expect(resolveFallbackRoute(config, "deep")).toEqual({
      provider: "nvidia",
      model: "nvidia/nemotron-3-ultra-550b-a55b",
    });
  });

  it("uses explicit provider:model for cross-provider switches involving NVIDIA", () => {
    expect(resolveFallbackRoute(base, "nvidia:nemotron-3.5-bolt-e4b")).toEqual({
      provider: "nvidia",
      model: "nemotron-3.5-bolt-e4b",
    });
    expect(resolveFallbackRoute(base, "nvidia:nvidia/nemotron-3.5-bolt-e4b")).toEqual({
      provider: "nvidia",
      model: "nvidia/nemotron-3.5-bolt-e4b",
    });
    expect(resolveFallbackRoute({ ...base, provider: "nvidia" }, "openai:gpt-5.4-mini")).toEqual({
      provider: "openai",
      model: "gpt-5.4-mini",
    });
  });

  it("keeps the OpenRouter vendor/model exception and the Vertex prefix", () => {
    expect(resolveFallbackRoute({ ...base, provider: "openrouter" }, "nvidia/nemotron-3.5-bolt-e4b")).toEqual({
      provider: "openrouter",
      model: "nvidia/nemotron-3.5-bolt-e4b",
    });
    expect(resolveFallbackRoute({ ...base, provider: "vertex-ai" }, "vertex/claude-opus-5-5")).toEqual({
      provider: "vertex-ai",
      model: "vertex/claude-opus-5-5",
    });
  });
});

describe("fallback route: Vertex AI location compatibility", () => {
  const vertexConfig = (spec: string, location?: string, deepModel?: string): AgavConfig => ({
    ...base,
    fallbackModel: spec,
    vertexAILocation: location,
    deepModel,
  });

  it("rejects the built-in deep model through the deep alias on a regional endpoint", () => {
    const config = vertexConfig("deep", "us-east5");
    config.provider = "vertex-ai";
    expect(fallbackConfigurationError(config)).toMatch(/vertexAILocation/);
    // Startup and provider construction share the check.
    expect(providerConfigurationError({ ...config, model: "vertex/claude-opus-5-5" })).toMatch(/vertexAILocation/);
  });

  it("rejects an explicit Vertex target naming the built-in deep model", () => {
    const config = vertexConfig("vertex:vertex/claude-opus-5-5", "us-east5");
    expect(fallbackConfigurationError(config)).toMatch(/vertexAILocation/);
    expect(fallbackConfigurationError({ ...config, vertexAILocation: "global" })).toBeNull();
  });

  it.each([undefined, "global", "us", "eu"])("accepts location %s for the built-in deep model", (location) => {
    expect(fallbackConfigurationError(vertexConfig("vertex:vertex/claude-opus-5-5", location))).toBeNull();
  });

  it("accepts a custom regional model on a regional endpoint", () => {
    expect(fallbackConfigurationError(
      vertexConfig("vertex:vertex/gemini-3.8-flash", "us-east5"),
    )).toBeNull();
    const aliasConfig = vertexConfig("deep", "us-east5", "vertex/gemini-3.8-flash");
    aliasConfig.provider = "vertex-ai";
    expect(fallbackConfigurationError(aliasConfig)).toBeNull();
    expect(providerConfigurationError({
      ...aliasConfig,
      model: "vertex/gemini-3.8-flash",
    })).toBeNull();
  });
});
