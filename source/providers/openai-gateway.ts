import { OpenAIProvider, type OpenAIApiMode, type OpenAIProviderOptions } from "./openai.js";
import { configuredContextWindow, customOpenAIEndpoint, fetchOpenAICatalog } from "./openai-catalog.js";
import { knownContextLimits } from "../utils/tokens.js";

const CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;

export interface OpenAIGatewayOptions extends OpenAIProviderOptions {
  baseURL: string;
  /** Context windows from the config, by model ID. They win over the gateway's catalog. */
  contextWindows?: Record<string, number>;
}

/** The `openai` provider on a custom base URL: context windows come from the config or the gateway's `/models`. */
export class OpenAIGatewayProvider extends OpenAIProvider {
  private catalog: { windows: Map<string, number | undefined>; expiresAt: number } | null = null;
  private inFlightCatalogLookup: Promise<void> | null = null;

  constructor(private readonly apiKey: string, apiMode: OpenAIApiMode, private readonly options: OpenAIGatewayOptions) {
    super(apiKey, apiMode, options);
  }

  async getContextWindow(model: string): Promise<number | undefined> {
    const configured = configuredContextWindow(this.options.contextWindows, model);
    if (configured !== undefined) return configured;
    // Azure's listing has base models without context windows, not the user's deployments.
    if (customOpenAIEndpoint(this.options.baseURL) === "azure") return undefined;

    if (!this.freshCatalog()) {
      this.inFlightCatalogLookup ??= this.fetchCatalog().finally(() => {
        this.inFlightCatalogLookup = null;
      });
      await this.inFlightCatalogLookup;
    }
    return this.freshCatalog()?.get(model);
  }

  /** False for models the name table covers: its value is better than asking, or than a generic default. */
  isContextWindowConfirmedMissing(model: string): boolean {
    const windows = this.freshCatalog();
    return windows !== undefined && windows.get(model) === undefined
      && configuredContextWindow(this.options.contextWindows, model) === undefined
      && knownContextLimits(model) === undefined;
  }

  private freshCatalog(): Map<string, number | undefined> | undefined {
    return this.catalog && this.catalog.expiresAt > Date.now() ? this.catalog.windows : undefined;
  }

  private async fetchCatalog(): Promise<void> {
    const models = await fetchOpenAICatalog(this.options.baseURL, this.apiKey, this.options.defaultHeaders);
    this.catalog = models
      ? { windows: new Map(models.map((m) => [m.id, m.contextWindow])), expiresAt: Date.now() + CONTEXT_CACHE_TTL_MS }
      : null;
  }
}
