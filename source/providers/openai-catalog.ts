/** Request the `/models` listing of an OpenAI-compatible endpoint and read context windows from it. */

export interface OpenAICatalogModel {
  id: string;
  contextWindow?: number;
}

/** The base URL the OpenAI SDK will use; undefined means the public API. */
export function resolveOpenAIBaseURL(configured: string | undefined): string | undefined {
  return (configured ?? process.env["OPENAI_BASE_URL"]?.trim()) || undefined;
}

/** Undefined for the public OpenAI API and for URLs that do not parse. */
export function customOpenAIEndpoint(baseURL: string | undefined): "azure" | "gateway" | undefined {
  if (!baseURL) return undefined;
  try {
    const { hostname, pathname } = new URL(baseURL);
    if (hostname === "api.openai.com") return undefined;
    const isAzureOpenAI = hostname.endsWith(".openai.azure.com");
    const isFoundryOpenAI = hostname.endsWith(".services.ai.azure.com") && /\/openai\/v1\/?$/.test(pathname);
    const isCognitiveOpenAI = hostname.endsWith(".cognitiveservices.azure.com") && /^\/openai(?:\/|$)/.test(pathname);
    return isAzureOpenAI || isFoundryOpenAI || isCognitiveOpenAI ? "azure" : "gateway";
  } catch {
    return undefined;
  }
}

/** A positive whole number, also when written as a string of digits. */
export function parseTokenCount(value: unknown): number | undefined {
  const count = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

/** Context window of one `/models` entry, from the field names gateways commonly use. */
export function parseContextWindow(entry: unknown): number | undefined {
  const model = record(entry);
  const modalities = model?.["input_modalities"];
  const candidates = [
    model?.["context_length"],
    model?.["context_window"],
    model?.["max_context_length"],
    model?.["max_model_len"],
    record(model?.["top_provider"])?.["context_length"],
    ...(Array.isArray(modalities) ? modalities : [])
      .map((modality) => record(record(modality)?.["supported_inputs"])?.["max_context_length"]),
  ];
  for (const candidate of candidates) {
    const tokens = parseTokenCount(candidate) ?? parseTokenCount(record(candidate)?.["value"]);
    if (tokens !== undefined) return tokens;
  }
  return undefined;
}

/** The `openaiContextWindows` entry for `model`. Config files are edited by hand, so invalid values are ignored. */
export function configuredContextWindow(overrides: unknown, model: string): number | undefined {
  const windows = record(overrides);
  return windows && Object.hasOwn(windows, model) ? parseTokenCount(windows[model]) : undefined;
}

/**
 * Append `/models` to an OpenAI-compatible base URL with path/query-aware
 * semantics, matching the OpenAI SDK: the segment joins the pathname and any
 * query string is preserved. Naive concatenation would place `/models` inside a
 * query (e.g. `/v1?tenant=a` → `/v1?tenant=a/models`); this yields
 * `/v1/models?tenant=a`.
 */
function openAIModelsURL(baseURL: string): string {
  const url = new URL(baseURL);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  return url.toString();
}

/** Undefined when the request failed or the answer is not a model list. */
export async function fetchOpenAICatalog(
  baseURL: string,
  apiKey: string | undefined,
  headers: Record<string, string> | undefined,
): Promise<OpenAICatalogModel[] | undefined> {
  try {
    const requestHeaders: Record<string, string> = { ...(headers ?? {}) };
    const hasAuth = Object.keys(requestHeaders).some((k) => k.toLowerCase() === "authorization");
    if (!hasAuth && apiKey) requestHeaders["Authorization"] = `Bearer ${apiKey}`;
    const res = await fetch(openAIModelsURL(baseURL), {
      headers: requestHeaders,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    const data = record(await res.json())?.["data"];
    if (!Array.isArray(data)) return undefined;
    return data.flatMap((entry) => {
      const id = record(entry)?.["id"];
      return typeof id === "string" ? [{ id, contextWindow: parseContextWindow(entry) }] : [];
    });
  } catch {
    return undefined;
  }
}
