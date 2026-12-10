import { OpenAIProvider } from "./openai.js";

export const ATLASCLOUD_BASE_URL = "https://api.atlascloud.ai/v1";
const CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;

export interface AtlasCloudModel {
  id: string;
  input_modalities?: { supported_inputs?: { max_context_length?: { value?: number } } }[];
}

/**
 * Atlas Cloud's /models response nests the context limit per input modality
 * rather than exposing the top-level "context_length" OpenRouter/NVIDIA use.
 */
export function atlasCloudContextWindow(model: AtlasCloudModel): number | undefined {
  for (const modality of model.input_modalities ?? []) {
    const value = modality.supported_inputs?.max_context_length?.value;
    if (typeof value === "number" && value > 0) return value;
  }
  return undefined;
}

/** Atlas Cloud exposes an OpenAI-compatible Chat Completions API. */
export class AtlasCloudProvider extends OpenAIProvider {
  private readonly apiKey: string;
  private readonly contextWindows = new Map<string, { value: number | undefined; expiresAt: number }>();

  constructor(apiKey: string) {
    super(apiKey, "chat", {
      name: "atlascloud",
      baseURL: ATLASCLOUD_BASE_URL,
    });
    this.apiKey = apiKey;
  }

  protected override getMaxTokensParam(maxTokens?: number): Record<string, number> {
    return { max_tokens: maxTokens ?? 16384 };
  }

  async getContextWindow(model: string): Promise<number | undefined> {
    const cached = this.contextWindows.get(model);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    this.contextWindows.delete(model);

    try {
      const response = await fetch(`${ATLASCLOUD_BASE_URL}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return undefined;

      const body = await response.json() as { data?: AtlasCloudModel[] };
      const expiresAt = Date.now() + CONTEXT_CACHE_TTL_MS;
      for (const item of body.data ?? []) {
        this.contextWindows.set(item.id, { value: atlasCloudContextWindow(item), expiresAt });
      }
      if (!this.contextWindows.has(model)) {
        // Retry absent models after the TTL in case Atlas Cloud's catalog changes.
        this.contextWindows.set(model, { value: undefined, expiresAt });
      }
      return this.contextWindows.get(model)?.value;
    } catch {
      return undefined;
    }
  }
}
