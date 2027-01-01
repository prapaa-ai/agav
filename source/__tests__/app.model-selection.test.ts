import { describe, expect, it } from "vitest";
import { modelSelectionError } from "../app.js";
import { createProvider } from "../providers/registry.js";
import { FailoverProvider } from "../providers/failover.js";
import type { AgavConfig } from "../config/config.js";

const config: AgavConfig = {
  provider: "anthropic",
  model: "allowed-main",
  anthropicApiKey: "sk-ant-test",
  openaiApiKey: "sk-test",
  fastModel: { anthropic: "allowed-fast", openai: "blocked-fast" },
  fallbackModel: "fast",
  orgAllowedModels: ["allowed-main", "allowed-fast", "blocked-main"],
  effort: "low",
  maxTokens: 1000,
  maxIterations: 4,
  errorRetries: 0,
  permissionMode: "ask",
};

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
});
