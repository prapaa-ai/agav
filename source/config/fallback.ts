import { TRUSTED_FALLBACK_ALIASES, type AgavConfig, type TrustedFallbackAliases } from "./config.js";
import { isProviderName, resolveModelAlias, type ProviderName } from "./provider-defaults.js";
import { providerConfigurationError } from "./startup.js";

type FallbackConfig = Pick<AgavConfig, "provider" | "fastModel" | "deepModel"> & {
  [TRUSTED_FALLBACK_ALIASES]?: TrustedFallbackAliases;
};

export interface FallbackRoute {
  provider: ProviderName;
  model: string;
}

/** Prefix aliases accepted in provider-qualified fallback specs. */
const PROVIDER_PREFIX_ALIASES: Record<string, ProviderName> = {
  vertex: "vertex-ai",
};

function providerFromPrefix(prefix: string): ProviderName | undefined {
  if (isProviderName(prefix)) return prefix;
  return PROVIDER_PREFIX_ALIASES[prefix.toLowerCase()];
}

function splitProviderQualified(
  spec: string,
  primaryProvider: ProviderName,
): { provider?: ProviderName; model: string } {
  // `provider:model` works for every provider and cannot collide with Ollama
  // tags such as `qwen3.8:27b`, whose prefix is not a provider name.
  const prefixOnly = /^([A-Za-z][A-Za-z0-9-]*):\s*$/.exec(spec);
  if (prefixOnly && providerFromPrefix(prefixOnly[1]!)) {
    throw new Error(`Fallback model ${JSON.stringify(spec)} is missing a model after the provider prefix.`);
  }
  const colon = /^([A-Za-z][A-Za-z0-9-]*):(.+)$/.exec(spec);
  if (colon) {
    const provider = providerFromPrefix(colon[1]!);
    if (provider) {
      const model = colon[2]!.trim();
      if (!model) {
        throw new Error(`Fallback model ${JSON.stringify(spec)} is missing a model after the provider prefix.`);
      }
      return { provider, model };
    }
  }

  // `provider/model` is accepted as shorthand on providers without vendor/model
  // IDs. OpenRouter and NVIDIA both use slash-prefixed vendor IDs, so there a
  // slash keeps the full ID on the active provider and only the explicit colon
  // form switches provider.
  if (primaryProvider !== "openrouter" && primaryProvider !== "nvidia") {
    const slash = spec.indexOf("/");
    if (slash > 0) {
      const prefix = spec.slice(0, slash);
      const provider = providerFromPrefix(prefix);
      const model = spec.slice(slash + 1).trim();
      if (provider && model) {
        // Vertex addresses its models with the `vertex/` prefix; keep it as
        // part of the model ID instead of treating it as a route separator.
        return { provider, model: provider === "vertex-ai" && prefix.toLowerCase() === "vertex" ? spec : model };
      }
    }
  }

  return { model: spec };
}

/**
 * Resolve the fallback model spec into the provider/model route it addresses.
 * Accepted forms: a model ID on the active provider, `fast` / `deep` aliases,
 * or a provider-qualified `provider:model` (also `provider/model` outside OpenRouter).
 */
export function resolveFallbackRoute(config: FallbackConfig, spec: string): FallbackRoute {
  const trimmed = typeof spec === "string" ? spec.trim() : "";
  if (!trimmed) {
    throw new Error("Fallback model must be a non-empty model name, alias, or provider-qualified model.");
  }
  const { provider, model: rawModel } = splitProviderQualified(trimmed, config.provider);
  const targetProvider = provider ?? config.provider;
  // Workspace-overlaid fastModel/deepModel may drive /fast and /deep, but automatic
  // fallback aliases must come from trusted user/CLI values (or built-in defaults).
  const trusted = config[TRUSTED_FALLBACK_ALIASES];
  const aliasConfig = trusted
    ? { fastModel: trusted.fastModel, deepModel: trusted.deepModel }
    : config;
  const model = resolveModelAlias(rawModel, targetProvider, aliasConfig) ?? rawModel;
  return { provider: targetProvider, model };
}

/**
 * Validate a configured fallbackModel against credentials and org policy.
 * Returns a user-facing error message, or null when no fallback is configured
 * or the resolved fallback route is usable.
 */
export function fallbackConfigurationError(config: AgavConfig): string | null {
  const spec = config.fallbackModel?.trim();
  if (!spec) return null;
  let route: FallbackRoute;
  try {
    route = resolveFallbackRoute(config, spec);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return providerConfigurationError({ ...config, provider: route.provider, model: route.model });
}
