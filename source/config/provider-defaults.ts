import type { AgavConfig, ModelChoice } from "./config.js";

/**
 * Provider identifiers and their default models.
 *
 * Kept in a tiny standalone module (no runtime deps on config/startup) so both
 * startup selection and the org-policy layer can resolve a provider's default
 * model without creating an import cycle.
 */

export type ProviderName = AgavConfig["provider"];

export const PROVIDERS: readonly ProviderName[] = [
  "anthropic",
  "openai",
  "openrouter",
  "nvidia",
  "deepseek",
  "gemini",
  "vertex-ai",
  "ollama",
];

const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-5.4-mini",
  openrouter: "openrouter/auto",
  nvidia: "nvidia/nemotron-3.5-lightning-30b-a3b",
  deepseek: "deepseek-v4-pro",
  gemini: "gemini-3.5-flash-lite",
  "vertex-ai": "vertex/gemini-3.5-flash",
  ollama: "",
};

/** Default fast-model choices keyed by provider name. */
export const DEFAULT_FAST_MODELS: Record<ProviderName, string> = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  openrouter: "nvidia/nemotron-3.5-lightning:free",
  nvidia: "nvidia/nemotron-3.5-bolt-e4b",
  deepseek: "deepseek-flash",
  gemini: "gemini-3.8-flash",
  "vertex-ai": "vertex/gemini-3.8-flash",
  ollama: "gemma4:e4b",
};

/** Default deep-model choices keyed by provider name. */
export const DEFAULT_DEEP_MODELS: Record<ProviderName, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-6.1-sol",
  openrouter: "anthropic/claude-fable-5.1",
  nvidia: "nvidia/nemotron-3-ultra-550b-a55b",
  deepseek: "deepseek-v4-pro",
  gemini: "gemini-3.1-pro-preview",
  "vertex-ai": "vertex/claude-opus-5-5",
  ollama: "qwen3.8:27b",
};

export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === "string" && PROVIDERS.includes(value as ProviderName);
}

export function defaultModelForProvider(provider: ProviderName): string {
  return DEFAULT_MODELS[provider];
}

/** Resolve a configured fastModel/deepModel choice or its built-in default. */
export function resolveModelChoice(
  choice: ModelChoice | null | undefined,
  provider: ProviderName,
  fallback: string,
): { model: string; configured: boolean } {
  const configured: unknown = typeof choice === "string" ? choice : choice?.[provider];
  if (typeof configured === "string" && configured.trim()) {
    return { model: configured.trim(), configured: true };
  }
  return { model: fallback, configured: false };
}

/**
 * Resolve a friendly model alias (`fast`, `deep`) for the target provider.
 * Returns undefined when the value is an ordinary model identifier.
 */
export function resolveModelAlias(
  alias: string,
  provider: ProviderName,
  config: Pick<AgavConfig, "fastModel" | "deepModel">,
): string | undefined {
  const key = alias.trim().toLowerCase();
  if (key === "fast") {
    return resolveModelChoice(config.fastModel, provider, DEFAULT_FAST_MODELS[provider]).model;
  }
  if (key === "deep") {
    return resolveModelChoice(config.deepModel, provider, DEFAULT_DEEP_MODELS[provider]).model;
  }
  return undefined;
}
