import { describe, expect, it } from "vitest";
import { createProvider } from "../providers/registry.js";
import { OpenRouterProvider } from "../providers/openrouter.js";
import { NvidiaProvider } from "../providers/nvidia.js";
import { DeepSeekProvider } from "../providers/deepseek.js";
import { OpenAIProvider } from "../providers/openai.js";
import { AnthropicProvider } from "../providers/anthropic.js";
import { GeminiProvider } from "../providers/gemini.js";
import { OllamaProvider } from "../providers/ollama.js";
import { VertexAIProvider } from "../providers/vertex-ai.js";
import { RetryProvider } from "../providers/retry.js";
import { FailoverProvider } from "../providers/failover.js";
import type { AgavConfig } from "../config/config.js";

const baseConfig: AgavConfig = {
  provider: "openrouter",
  model: "openrouter/auto",
  effort: "high",
  maxTokens: 1024,
  maxIterations: 10,
  errorRetries: 3,
  permissionMode: "ask",
};

describe("createProvider registry", () => {
  it("creates OpenRouterProvider wrapped in RetryProvider for openrouter", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "openrouter",
      openrouterApiKey: "sk-or-v1-test",
    };

    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("openrouter");
    expect(provider.getContextWindow).toBeTypeOf("function");
  });

  it("throws when OpenRouter credentials are missing", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "openrouter",
      openrouterApiKey: undefined,
    };

    expect(() => createProvider(config)).toThrow(/OpenRouter API key not found/);
  });

  it("creates NvidiaProvider wrapped in RetryProvider for nvidia", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "nvidia",
      nvidiaApiKey: "nvapi-test",
    };

    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("nvidia");
    expect(provider.getContextWindow).toBeTypeOf("function");
  });

  it("throws when NVIDIA credentials are missing", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "nvidia",
      nvidiaApiKey: undefined,
    };

    expect(() => createProvider(config)).toThrow(/NVIDIA API key not found/);
  });

  it("creates OpenAIProvider for openai", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "openai",
      openaiApiKey: "sk-test",
    };

    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("openai");
  });

  it("creates AnthropicProvider for anthropic", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "anthropic",
      anthropicApiKey: "sk-ant-test",
    };

    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("anthropic");
  });

  it("creates GeminiProvider for gemini", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "gemini",
      geminiApiKey: "gemini-test",
    };

    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("gemini");
  });

  it("creates OllamaProvider for ollama", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "ollama",
    };

    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("ollama");
  });

  it("creates VertexAIProvider for vertex-ai", () => {
    const config: AgavConfig = {
      ...baseConfig,
      provider: "vertex-ai",
      vertexAICredentialsPath: "/tmp/fake-sa.json",
    };

    const provider = createProvider(config);
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider.name).toBe("vertex-ai");
  });

  it("throws on unsupported provider", () => {
    const config: any = {
      ...baseConfig,
      provider: "unsupported-provider",
    };

    expect(() => createProvider(config)).toThrow();
  });

  it("does not install a fallback that resolves to the exact failed route", () => {
    const provider = createProvider({
      ...baseConfig,
      provider: "openai",
      model: "gpt-5.4-mini",
      openaiApiKey: "sk-test",
      fallbackModel: "openai:gpt-5.4-mini",
    });
    expect(provider).toBeInstanceOf(RetryProvider);
    expect(provider).not.toBeInstanceOf(FailoverProvider);
  });

  it("suppresses an alias that resolves to the primary provider and model", () => {
    const provider = createProvider({
      ...baseConfig,
      provider: "openai",
      model: "alias-fast",
      openaiApiKey: "sk-test",
      fastModel: { openai: "alias-fast" },
      fallbackModel: "fast",
    });
    expect(provider).not.toBeInstanceOf(FailoverProvider);
  });

  it("keeps a fallback with the same model id on a genuinely different provider", () => {
    const provider = createProvider({
      ...baseConfig,
      provider: "openai",
      model: "gpt-5.4-mini",
      openaiApiKey: "sk-test",
      anthropicApiKey: "sk-ant-test",
      fallbackModel: "anthropic:gpt-5.4-mini",
    });
    expect(provider).toBeInstanceOf(FailoverProvider);
  });
});
