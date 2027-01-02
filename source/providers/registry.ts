import type { LLMProvider } from "./types.js";
import type { AgavConfig } from "../config/config.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenAIProvider } from "./openai.js";
import { OpenRouterProvider } from "./openrouter.js";
import { NvidiaProvider } from "./nvidia.js";
import { DeepSeekProvider } from "./deepseek.js";
import { OllamaProvider } from "./ollama.js";
import { GeminiProvider } from "./gemini.js";
import { VertexAIProvider } from "./vertex-ai.js";
import { RetryProvider } from "./retry.js";
import { FailoverProvider } from "./failover.js";
import { providerConfigurationError } from "../config/startup.js";
import { resolveFallbackRoute } from "../config/fallback.js";

/**
 * `providerConfigurationError` has already rejected a config that is missing
 * the credential for its provider, so these should never fire — but a plain
 * check beats a non-null assertion that silently hands `undefined` to a
 * provider constructor if the two ever drift apart.
 */
function required(value: string | undefined, description: string): string {
  if (!value) throw new Error(`${description} is missing from the resolved configuration`);
  return value;
}

function createBaseProvider(config: AgavConfig): LLMProvider {
  let provider: LLMProvider;

  switch (config.provider) {
    case "anthropic": {
      const key = required(config.anthropicApiKey, "Anthropic API key");
      provider = new AnthropicProvider(key);
      break;
    }
    case "openai": {
      // With enrollment gateway auth, the Authorization header carries the
      // credential; the SDK still needs a non-empty apiKey string, so pass a
      // placeholder. Otherwise a personal key is required.
      const key = config.openaiGatewayAuth
        ? (config.openaiApiKey ?? "gateway")
        : required(config.openaiApiKey, "OpenAI API key");
      provider = new OpenAIProvider(key, config.openaiApi ?? "responses", {
        baseURL: config.openaiBaseURL,
        chatOutputLimitField: config.openaiChatOutputLimitField,
        defaultHeaders: config.openaiHeaders,
      });
      break;
    }
    case "openrouter": {
      const key = required(config.openrouterApiKey, "OpenRouter API key");
      provider = new OpenRouterProvider(key);
      break;
    }
    case "nvidia": {
      const key = required(config.nvidiaApiKey, "NVIDIA API key");
      provider = new NvidiaProvider(key);
      break;
    }
    case "deepseek": {
      const key = required(config.deepseekApiKey, "DeepSeek API key");
      provider = new DeepSeekProvider(key);
      break;
    }
    case "ollama": {
      const baseURL =
        config.ollamaEndpoint ??
        `http://${config.ollamaHost ?? "localhost"}:${config.ollamaPort ?? 11434}`;
      provider = new OllamaProvider(baseURL, config.ollamaApiKey);
      break;
    }
    case "gemini": {
      const key = required(config.geminiApiKey, "Gemini API key");
      provider = new GeminiProvider(key);
      break;
    }
    case "vertex-ai": {
      const credentialsPath = required(config.vertexAICredentialsPath, "Vertex AI credentials path");
      provider = new VertexAIProvider(credentialsPath, config.vertexAILocation);
      break;
    }
    default:
      throw new Error(`Unknown provider: ${config.provider}`);
  }

  return provider;
}

export function createProvider(config: AgavConfig): LLMProvider {
  const configurationError = providerConfigurationError(config);
  if (configurationError) throw new Error(configurationError);

  const primary = new RetryProvider(createBaseProvider(config), config.errorRetries);
  const fallbackSpec = config.fallbackModel?.trim();
  if (!fallbackSpec) return primary;

  const route = resolveFallbackRoute(config, fallbackSpec);
  // A retry budget has already been spent on this exact route. Repeating it
  // under a failover notice would emit a misleading switch and spend a second
  // budget on the same provider/model pair.
  if (route.provider === config.provider && route.model === config.model) return primary;
  const fallbackConfig = { ...config, provider: route.provider, model: route.model };
  const fallbackError = providerConfigurationError(fallbackConfig);
  if (fallbackError) throw new Error(fallbackError);

  // Same-provider failover only changes the model passed to `stream`; a
  // different provider gets its own client and retry wrapper.
  const fallback = route.provider === config.provider
    ? primary
    : new RetryProvider(createBaseProvider(fallbackConfig), config.errorRetries);
  return new FailoverProvider({ primary, fallback, fallbackModel: route.model });
}
