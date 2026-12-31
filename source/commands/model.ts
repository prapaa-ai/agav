import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import sliceAnsi from "slice-ansi";
import { visualLen } from "../utils/wrap-text.js";
import type { SlashCommand, CommandResult, CommandContext } from "./types.js"
import { type AgavConfig } from "../config/config.js";
import { providerSetupHints, orgPolicyError } from "../config/startup.js";
import { fetchVertexAIModels } from "../providers/vertex-ai.js";
import { fetchBedrockModels } from "../providers/bedrock.js";
import { bedrockConnectionError, bedrockDiscoveryEnabled, defaultBedrockModel } from "../config/bedrock.js";
import { contextWindowSwitchWarning } from "./context-usage.js";
import { loadRecentModels, recordRecentModel } from "../config/recent-models.js";
import { parseMouseEvent, type ParsedMouse } from "../ink/parse-mouse.js";
import { extendSelection, getSelectedText, type SelectionRange } from "../ink/selection.js";
import { writeClipboard, type ClipboardResult } from "../ink/termio/clipboard.js";
import { CURSOR_HOME, decreset, decset, DISABLE_MOUSE_TRACKING, ENABLE_MOUSE_TRACKING, ERASE_DISPLAY } from "../ink/termio/dec.js";
import { formatKeyChoices, formatKeys, joinHints, keyHint } from "../utils/key-labels.js";

/** Format an on-disk model size in bytes using compact IEC units (e.g. "4.7 GiB"). */
function formatModelSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  return unitIdx === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[unitIdx]}`;
}

export interface FetchedModel {
  id: string;
  provider: string;
  /** Real context window reported by the provider's model listing, when available. */
  contextWindow?: number;
  /** On-disk size in bytes reported by local model catalogs (e.g. Ollama), when available. */
  sizeBytes?: number;
}

/** Set by a listing that stopped before its last page, so the partial result is not reused. */
interface ListingState {
  incomplete?: boolean;
}

async function fetchAnthropicModels(apiKey: string, state: ListingState): Promise<FetchedModel[]> {
  const models = new Map<string, FetchedModel>();
  try {
    // One deadline for the whole listing, not one per page.
    const signal = AbortSignal.timeout(5000);
    const cursors = new Set<string>();
    let url = "https://api.anthropic.com/v1/models";
    while (true) {
      const res = await fetch(url, {
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal,
      });
      if (!res.ok) {
        state.incomplete = true;
        break;
      }
      const data = (await res.json()) as {
        data?: { id: string; max_input_tokens?: number }[];
        has_more?: boolean;
        last_id?: string | null;
      };
      for (const m of data.data ?? []) {
        models.set(m.id, { id: m.id, provider: "anthropic", contextWindow: m.max_input_tokens ?? undefined });
      }
      const cursor = data.has_more ? data.last_id : undefined;
      if (!cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
      url = `https://api.anthropic.com/v1/models?after_id=${encodeURIComponent(cursor)}`;
    }
  } catch {
    // Keep whatever earlier pages returned.
    state.incomplete = true;
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * List OpenAI-compatible models. When the org pins a gateway (`baseURL`) and
 * supplies auth via `headers` (an enrollment gateway token), query the gateway
 * instead of the public endpoint and with no personal key, so a gateway-only
 * enrolled developer still gets correct discovery. Falls back to the public
 * endpoint + bearer key otherwise.
 */
const PUBLIC_OPENAI_BASE_URL = "https://api.openai.com/v1";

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

async function fetchOpenAIModels(
  apiKey: string | undefined,
  baseURL?: string,
  headers?: Record<string, string>,
): Promise<FetchedModel[]> {
  try {
    const base = baseURL ?? PUBLIC_OPENAI_BASE_URL;
    const isPublicEndpoint = base === PUBLIC_OPENAI_BASE_URL;
    const requestHeaders: Record<string, string> = { ...(headers ?? {}) };
    const hasAuth = Object.keys(requestHeaders).some((k) => k.toLowerCase() === "authorization");
    if (!hasAuth && apiKey) requestHeaders["Authorization"] = `Bearer ${apiKey}`;
    const res = await fetch(openAIModelsURL(base), {
      headers: requestHeaders,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: { id: string }[] };
    return (data.data ?? [])
      // The public OpenAI /models list includes non-chat models (tts, embeddings,
      // legacy, …); filter to chat models by name there. A gateway returns the
      // org's own curated catalog (e.g. `corp-coder`, `anthropic/claude-sonnet-4`),
      // so its identifiers are preserved verbatim.
      .filter((m) =>
        !isPublicEndpoint ||
        (/^(gpt-|o[0-9]|chatgpt)/.test(m.id) &&
          !/transcribe|tts|realtime|image|search|embed|whisper|moderation|davinci|babbage|curie|instruct|ft:|audio/.test(m.id)),
      )
      .map((m) => ({ id: m.id, provider: "openai" }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

async function fetchOpenRouterModels(apiKey: string): Promise<FetchedModel[]> {
  try {
    const res = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: { id: string; context_length?: number }[] };
    return (data.data ?? [])
      .map((m) => ({ id: m.id, provider: "openrouter", contextWindow: m.context_length ?? undefined }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

async function fetchNvidiaModels(apiKey: string): Promise<FetchedModel[]> {
  try {
    const res = await fetch("https://integrate.api.nvidia.com/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: { id: string; context_length?: number; max_model_len?: number }[] };
    return (data.data ?? [])
      .map((m) => ({ id: m.id, provider: "nvidia", contextWindow: m.context_length ?? m.max_model_len ?? undefined }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

async function fetchDeepSeekModels(apiKey: string): Promise<FetchedModel[]> {
  try {
    const res = await fetch("https://api.deepseek.com/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    // DeepSeek's /models response names this field "context_window", not the
    // "context_length" OpenRouter/NVIDIA use.
    const data = (await res.json()) as { data?: { id: string; context_window?: number }[] };
    return (data.data ?? [])
      .map((m) => ({ id: m.id, provider: "deepseek", contextWindow: m.context_window ?? undefined }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

async function fetchOllamaModels(baseUrl: string): Promise<FetchedModel[]> {
  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: { name: string; size?: unknown }[] };
    return (data.models ?? [])
      .map((m) => ({
        id: m.name,
        provider: "ollama",
        sizeBytes: typeof m.size === "number" && Number.isFinite(m.size) && m.size > 0 ? m.size : undefined,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

async function fetchGeminiModels(apiKey: string, state: ListingState): Promise<FetchedModel[]> {
  const models = new Map<string, FetchedModel>();
  try {
    // One deadline for the whole listing, not one per page.
    const signal = AbortSignal.timeout(5000);
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    while (true) {
      const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
      url.searchParams.set("key", apiKey);
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const res = await fetch(url.toString(), { signal });
      if (!res.ok) {
        state.incomplete = true;
        break;
      }
      const data = (await res.json()) as {
        models?: { name: string; supportedGenerationMethods?: string[]; inputTokenLimit?: number }[];
        nextPageToken?: string;
      };
      for (const m of data.models ?? []) {
        if (!m.supportedGenerationMethods?.includes("generateContent")) continue;
        const id = m.name.replace("models/", "");
        models.set(id, { id, provider: "gemini", contextWindow: m.inputTokenLimit ?? undefined });
      }
      const next = data.nextPageToken;
      if (!next || tokens.has(next)) break;
      tokens.add(next);
      pageToken = next;
    }
  } catch {
    // Keep whatever earlier pages returned.
    state.incomplete = true;
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function fetchVertexModels(
  credentialsPath: string,
  location: string | undefined,
  warnings: string[],
): Promise<FetchedModel[]> {
  try {
    return (await fetchVertexAIModels(credentialsPath, location)).map((id) => ({ id, provider: "vertex-ai" }));
  } catch (error) {
    // Unlike the API-key providers, Vertex fails for reasons the user can act
    // on — an unreadable key file, a wrong region, a project without model
    // access. Swallowing that just shows a picker with no Vertex entries, which
    // reads as "this provider has no models" rather than "it is misconfigured".
    warnings.push(`Vertex AI models unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

interface FetchAllResult extends ListingState {
  models: FetchedModel[];
  /** Actionable problems to append to whatever the command reports back. */
  warnings: string[];
  /** True when at least one provider's catalog was reused instead of fetched. */
  cached?: boolean;
}

const CATALOG_TTL_MS = 10 * 60 * 1000;
const OLLAMA_CATALOG_TTL_MS = 30 * 1000;

/** One catalog per provider. `key` digests the settings it was fetched with, so new credentials never match. */
const catalogCache = new Map<string, { key: string; fetchedAt: number; models: FetchedModel[] }>();

export function clearModelCatalogCache(): void {
  catalogCache.clear();
}

/** Match a requested model against catalog identifiers, including Vertex's prefix. */
export function findMatchingModels(models: FetchedModel[], model: string): FetchedModel[] {
  return models.filter((candidate) => candidate.id === model
    || (candidate.provider === "vertex-ai" && candidate.id === `vertex/${model}`)
    // OpenRouter persists routed model names as `vendor/model`; compare the
    // bare CLI name too, so `--model model` retains every eligible provider.
    || (candidate.provider === "openrouter" && candidate.id.endsWith(`/${model}`)));
}

/**
 * Query every configured provider at once, in the order they appear in the picker.
 * A catalog fetched in the last ten minutes with the same settings is reused unless `refresh` is set.
 */
export async function fetchAvailableModels(
  config: AgavConfig,
  { refresh = false }: { refresh?: boolean } = {},
): Promise<FetchAllResult> {
  const warnings: string[] = [];
  const fetches: Promise<FetchedModel[]>[] = [];
  let cached = false;
  let incomplete = false;

  // `settings`: everything the provider's listing depends on.
  const list = (
    provider: string,
    settings: unknown[],
    fetchModels: (state: ListingState) => Promise<FetchedModel[]>,
    ttlMs = CATALOG_TTL_MS,
  ) => {
    const key = createHash("sha256").update(JSON.stringify(settings)).digest("hex");
    const hit = catalogCache.get(provider);
    if (!refresh && hit?.key === key && Date.now() - hit.fetchedAt < ttlMs) {
      cached = true;
      fetches.push(Promise.resolve(hit.models));
      return;
    }
    const state: ListingState = {};
    fetches.push(fetchModels(state).then((models) => {
      // A provider that failed or returned nothing is asked again next time.
      if (state.incomplete) incomplete = true;
      if (models.length > 0 && !state.incomplete) catalogCache.set(provider, { key, fetchedAt: Date.now(), models });
      else catalogCache.delete(provider);
      return models;
    }));
  };

  const {
    anthropicApiKey, openaiApiKey, openaiBaseURL, openaiHeaders, openrouterApiKey, nvidiaApiKey,
    deepseekApiKey, geminiApiKey, vertexAICredentialsPath, vertexAILocation,
  } = config;
  if (anthropicApiKey) list("anthropic", [anthropicApiKey], (state) => fetchAnthropicModels(anthropicApiKey, state));
  // OpenAI discovery runs when a personal key exists OR the org provides gateway
  // auth; the latter queries the configured gateway with its injected headers.
  if (openaiApiKey || config.openaiGatewayAuth) {
    list("openai", [openaiApiKey, openaiBaseURL, openaiHeaders], () => fetchOpenAIModels(openaiApiKey, openaiBaseURL, openaiHeaders));
  }
  if (openrouterApiKey) list("openrouter", [openrouterApiKey], () => fetchOpenRouterModels(openrouterApiKey));
  if (nvidiaApiKey) list("nvidia", [nvidiaApiKey], () => fetchNvidiaModels(nvidiaApiKey));
  if (deepseekApiKey) list("deepseek", [deepseekApiKey], () => fetchDeepSeekModels(deepseekApiKey));
  if (geminiApiKey) list("gemini", [geminiApiKey], (state) => fetchGeminiModels(geminiApiKey, state));
  // Ambient credentials may rotate between commands. Open a fresh catalog
  // only for opted-in sessions and keep other providers independent of IAM.
  const allowed = (model: string) => !orgPolicyError({ ...config, provider: "bedrock", model });
  // Listing needs no default model (some regions have none). Check the
  // proposed provider before contacting AWS and each returned ID afterwards.
  const candidate = config.orgManagedModel ?? config.orgAllowedModels?.[0] ?? defaultBedrockModel();
  if (bedrockDiscoveryEnabled(config) && allowed(candidate) && !bedrockConnectionError(config.bedrockProfile)) {
    fetches.push(fetchBedrockModels(config.bedrockProfile)
      .then(models => models.filter(model => allowed(model.id)).map(model => ({ ...model, provider: "bedrock" })))
      .catch(() => {
        incomplete = true;
        warnings.push("Bedrock discovery failed. Check AWS credentials and list permissions, or specify --provider bedrock --model <id>.");
        return [];
      }));
  }
  if (vertexAICredentialsPath) {
    let credentialsMtime = 0;
    try { credentialsMtime = statSync(vertexAICredentialsPath).mtimeMs; } catch { /* Listing reports file errors. */ }
    list("vertex-ai", [vertexAICredentialsPath, vertexAILocation, credentialsMtime],
      () => fetchVertexModels(vertexAICredentialsPath, vertexAILocation, warnings));
  }

  const ollamaBase = config.ollamaEndpoint ??
    `http://${config.ollamaHost ?? "localhost"}:${config.ollamaPort ?? 11434}`;
  list("ollama", [ollamaBase], () => fetchOllamaModels(ollamaBase), OLLAMA_CATALOG_TTL_MS);

  const results = await Promise.all(fetches);
  return { models: results.flat(), warnings, cached, incomplete };
}

/** Render warnings as a trailing block, or nothing at all when there are none. */
function warningSuffix(warnings: string[]): string {
  return warnings.length > 0 ? `\n\n${warnings.join("\n")}` : "";
}

/** Whether a routed model slug belongs to the provider already in use. */
function matchesProviderPrefix(model: string, provider: string): boolean {
  const prefix = model.split("/", 1)[0]?.toLowerCase();
  if (provider === "anthropic" || provider === "openai") return prefix === provider;
  if (provider === "gemini" || provider === "vertex-ai") return prefix === "google";
  return false;
}

/** Compact "200k" / "1m" label for a context window token count. */
function formatContextWindow(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}k`;
  return String(n);
}

const PICKER_INPUT = new RegExp([
  // Mouse reports and their prefixes take precedence over general escape sequences.
  String.raw`\x1b\[<[\d;]*[Mm]?`,
  String.raw`\x1b\[M[\x20-\xff]{0,3}`,
  String.raw`\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|O[\x40-\x7e]|\x7f)`,
  String.raw`\x1b\[$`,
  String.raw`[\x00-\x1f\x7f]`,
  String.raw`[^\x00-\x1f\x7f]+`,
].join("|"), "g");
const MAX_PICKER_INPUT_TAIL = 32;
const PICKER_INPUT_TIMEOUT_MS = 50;
const MOUSE_ANY_MOTION = 1003;

function pickModel(
  models: FetchedModel[],
  currentModel: string,
  currentProvider: string,
  title = "Select Model",
  // Row to highlight first, when it differs from the active one: `/model <name>`
  // starts on the requested model, which is not active until the user picks it.
  initial: { id: string; provider: string } = { id: currentModel, provider: currentProvider },
  // Catalog rows to list first, most recent first.
  recent: FetchedModel[] = [],
  // Refetches the catalog for Ctrl+R; without it the key does nothing.
  refresh?: () => Promise<{ models: FetchedModel[]; recent: FetchedModel[] }>,
): Promise<FetchedModel | null> {
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();

  // Two providers can offer the same model ID, so the active row is the
  // provider and model together; without that exact pair, start on the first row.
  const isActive = (m: FetchedModel) => m.id === currentModel && m.provider === currentProvider;
  // Unfiltered order: the recent group, then every other model once.
  let ordered = [...recent, ...models.filter((m) => !recent.includes(m))];
  let groupLabels = recent.length === 0 ? 0 : recent.length < ordered.length ? 2 : 1;
  let selected = Math.max(0, ordered.findIndex((m) => m.id === initial.id && m.provider === initial.provider));
  let filter = "";
  let visibleLines: string[] = [];
  let visibleStart = 0;
  let firstModelRow = 0;
  let listedModels: FetchedModel[] = [];
  // One entry per list line: an index into listedModels, or a group label.
  let visibleRows: (number | string)[] = [];
  let pressedModel: FetchedModel | undefined;
  let anchor: { x: number; y: number } | undefined;
  let selection: SelectionRange | undefined;
  let copyNotice: ClipboardResult | "No model to copy" | "No providers reachable" | undefined;
  let refreshing = false;

  function getFiltered(): FetchedModel[] {
    if (!filter) return ordered;
    const lower = filter.toLowerCase();
    const words = lower.split(/\s+/).filter(Boolean);
    // Single-word (or whitespace-only) filters keep the original literal substring match.
    if (words.length <= 1) {
      return models.filter((m) => m.id.toLowerCase().includes(lower) || m.provider.toLowerCase().includes(lower));
    }
    return models.filter((m) => {
      const id = m.id.toLowerCase();
      const provider = m.provider.toLowerCase();
      return words.every((word) => id.includes(word) || provider.includes(word));
    });
  }

  function render(keepWindow = false) {
    const filtered = getFiltered();
    if (selected >= filtered.length) selected = Math.max(0, filtered.length - 1);

    const rows: (number | string)[] = filtered.map((_, i) => i);
    if (!filter && recent.length > 0) {
      if (recent.length < rows.length) rows.splice(recent.length, 0, "Other models");
      rows.unshift("Recent");
    }
    const selectedRow = Math.max(0, rows.indexOf(selected));

    const pageSize = Math.min(models.length + groupLabels, Math.max(1, (process.stdout.rows || 23) - 8));
    const notice = refreshing ? "\x1b[2m  Refreshing models...\x1b[0m"
      : copyNotice === "Copied to clipboard" ? "\x1b[32m  ✓ Copied to clipboard\x1b[0m"
      : copyNotice === "Copy sent to terminal" ? "\x1b[36m  Copy sent to terminal\x1b[0m"
      : copyNotice ? `\x1b[33m  ${copyNotice}\x1b[0m` : "";
    const lines = [
      `\x1b[1;36m  ${title}\x1b[0m\x1b[2m  (${filtered.length} of ${models.length})\x1b[0m${notice}`,
      `\x1b[2m  ${joinHints([formatKeyChoices(["up", "down", "scroll"]), keyHint(["enter", "click"], "select"), keyHint("ctrl+y", "copy"), "Drag to copy", ...(refresh ? [keyHint("ctrl+r", "refresh")] : []), "Type filter", keyHint("escape", "cancel")])}\x1b[0m`,
      filter ? `\x1b[33m  Filter: ${filter}\x1b[0m` : "",
    ];

    // Keep the model under the pointer stationary when mouse input moves the highlight.
    const start = keepWindow
      ? Math.max(selectedRow - pageSize + 1, Math.min(visibleStart, selectedRow))
      : selectedRow - Math.floor(pageSize / 2);
    const scrollStart = Math.max(0, Math.min(start, rows.length - pageSize));
    const scrollEnd = Math.min(scrollStart + pageSize, rows.length);
    visibleStart = scrollStart;
    firstModelRow = lines.length;
    listedModels = filtered;
    visibleRows = rows.slice(scrollStart, scrollEnd);

    const width = Math.max(1, (process.stdout.columns || 80) - 1);

    for (const row of visibleRows) {
      if (typeof row === "string") {
        lines.push(`\x1b[1m  ${row}\x1b[0m`);
        continue;
      }
      const m = filtered[row]!;
      const isSel = row === selected;
      const active = isActive(m) ? " ◀" : "";
      const providerTag = m.provider !== currentProvider ? ` [${m.provider}]` : "";
      const contextTag = m.contextWindow ? ` (${formatContextWindow(m.contextWindow)} ctx)` : "";
      const sizeTag = m.sizeBytes ? ` (${formatModelSize(m.sizeBytes)})` : "";
      const prefix = isSel ? "  ❯ " : "    ";
      const suffix = isSel ? " " : "";
      // Measure in terminal columns, as the row is clipped below: wide characters take two.
      const showSize = Boolean(sizeTag)
        && visualLen(`${prefix}${m.id}${contextTag}${sizeTag}${providerTag}${active}${suffix}`) <= width;
      const rowText = `${prefix}${m.id}${contextTag}${showSize ? sizeTag : ""}${providerTag}${active}${suffix}`;

      lines.push(isSel ? `\x1b[46;30m${rowText}\x1b[0m` : `\x1b[2m${rowText}\x1b[0m`);
    }

    // A filter that excludes every model would otherwise leave only blank rows.
    // The message takes list rows, so the frame keeps its height.
    const emptyState: string[] = [];
    if (filter && filtered.length === 0) {
      const message = `No models match "${filter}"`;
      const hint = joinHints([`${formatKeys("backspace")} to edit`, refresh && `${formatKeys("ctrl+r")} to refresh`, `${formatKeys("escape")} to cancel`]);
      const text = pageSize > 1 ? [message, hint] : [joinHints([message, hint])];
      emptyState.push(...text.map((line) => `\x1b[2m  ${line}\x1b[0m`));
    }
    lines.push(...emptyState);

    for (let i = scrollEnd - scrollStart + emptyState.length; i < pageSize; i++) {
      lines.push("");
    }

    if (rows.length > pageSize) {
      const shown = visibleRows.filter((row) => typeof row === "number");
      lines.push(`\x1b[2m  ${shown[0]! + 1}-${shown.at(-1)! + 1} of ${filtered.length}\x1b[0m`);
    }

    // Keep terminal coordinates aligned with the picker rows, including on narrow screens.
    const frame = lines.map(line => sliceAnsi(line, 0, width));
    visibleLines = frame.map(stripVTControlCharacters);
    const painted = frame.map((line, y) => {
      if (!selection || y < selection.startY || y > selection.endY) return line;
      const start = y === selection.startY ? selection.startX : 0;
      const end = y === selection.endY ? selection.endX : width;
      const text = getSelectedText(visibleLines, { startX: start, endX: end, startY: y, endY: y });
      if (!text) return line;
      return sliceAnsi(line, 0, start) + "\x1b[7m" + text + "\x1b[0m" + sliceAnsi(line, end);
    });
    process.stdout.write(CURSOR_HOME + painted.map(line => "\x1b[2K" + line).join("\r\n") + "\x1b[J");
  }

  // Ink remains suspended and already owns the alternate screen.
  process.stdout.write(ERASE_DISPLAY + ENABLE_MOUSE_TRACKING + decset(MOUSE_ANY_MOTION));
  render();

  return new Promise((resolve) => {
    let closed = false;
    let inputTail = "";
    let inputTimer: ReturnType<typeof setTimeout> | undefined;
    let copyRequest = 0;
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;

    function showCopyNotice(notice: NonNullable<typeof copyNotice>) {
      clearTimeout(noticeTimer);
      copyNotice = notice;
      render(true);
      noticeTimer = setTimeout(() => {
        copyNotice = undefined;
        render(true);
      }, 2000);
    }

    function copyText(text: string) {
      const request = ++copyRequest;
      writeClipboard(process.stdout, text, result => {
        if (!closed && request === copyRequest) showCopyNotice(result);
      });
    }

    function refreshCatalog() {
      if (!refresh || refreshing) return;
      refreshing = true;
      render(true);
      refresh().catch(() => ({ models: [], recent: [] })).then((next) => {
        if (closed) return;
        refreshing = false;
        if (next.models.length === 0) {
          showCopyNotice("No providers reachable");
          return;
        }
        const highlighted = getFiltered()[selected];
        models = next.models;
        recent = next.recent;
        ordered = [...recent, ...models.filter((m) => !recent.includes(m))];
        groupLabels = recent.length === 0 ? 0 : recent.length < ordered.length ? 2 : 1;
        selected = Math.max(0, getFiltered().findIndex((m) => m.id === highlighted?.id && m.provider === highlighted.provider));
        pressedModel = undefined;
        anchor = undefined;
        selection = undefined;
        render(true);
      });
    }

    function cleanup() {
      closed = true;
      clearTimeout(inputTimer);
      clearTimeout(noticeTimer);
      stdin.setRawMode(wasRaw ?? false);
      stdin.removeListener("data", onData);
      stdin.pause();
      process.stdout.write(decreset(MOUSE_ANY_MOTION) + DISABLE_MOUSE_TRACKING + ERASE_DISPLAY + CURSOR_HOME);
    }

    function onData(data: Buffer) {
      clearTimeout(inputTimer);
      // X10 coordinates are raw bytes. Keep their one-byte boundaries.
      const input = inputTail + data.toString("latin1");
      inputTail = "";

      for (const match of input.matchAll(PICKER_INPUT)) {
        if (closed) return;
        const sequence = match[0];
        const mouseSequence = sequence.startsWith("\x1b[<") || sequence.startsWith("\x1b[M");
        const mouse = mouseSequence ? parseMouseEvent(sequence) : null;
        if (mouse) {
          handleMouse(mouse);
          continue;
        }

        const trailing = match.index + sequence.length === input.length;
        // Wait briefly for an unambiguous mouse prefix or a split escape
        // sequence. A lone Escape becomes Cancel when no bytes follow.
        if (trailing && (mouseSequence || sequence === "\x1b" || sequence === "\x1b[")) {
          if (sequence.length <= MAX_PICKER_INPUT_TAIL) {
            inputTail = sequence;
            inputTimer = setTimeout(() => {
              inputTail = "";
              if (sequence === "\x1b") handleKey(sequence);
            }, PICKER_INPUT_TIMEOUT_MS);
          }
          return;
        }
        if (!mouseSequence) handleKey(sequence);
      }
    }

    function choose(model: FetchedModel) {
      cleanup();
      resolve(model);
    }

    function handleMouse(mouse: ParsedMouse) {
      if (mouse.x < 0 || mouse.y < 0) return;
      if (mouse.wheel) {
        pressedModel = undefined;
        const delta = mouse.wheel === "up" ? -1 : 1;
        const next = Math.max(0, Math.min(selected + delta, getFiltered().length - 1));
        if (next !== selected) {
          anchor = undefined;
          selection = undefined;
          selected = next;
          render();
        }
        return;
      }
      const row = visibleRows[mouse.y - firstModelRow];
      const index = typeof row === "number" ? row : -1;
      const model = listedModels[index];
      if (mouse.action === "move") {
        if (!anchor && model && selected !== index) {
          selected = index;
          render(true);
        }
        return;
      }
      if (mouse.button !== 0) return;

      const point = { x: mouse.x, y: Math.min(mouse.y, visibleLines.length - 1) };
      if (mouse.action === "press") {
        anchor = mouse.y < visibleLines.length ? point : undefined;
        pressedModel = model;
        selection = undefined;
        if (model) selected = index;
      } else if (anchor && (mouse.action === "drag" || mouse.action === "release")) {
        const samePoint = anchor.x === mouse.x && anchor.y === mouse.y;
        selection = anchor.x === point.x && anchor.y === point.y ? undefined : extendSelection(anchor, point);
        if (mouse.action === "drag") {
          pressedModel = undefined;
        } else {
          const clicked = samePoint && model === pressedModel ? pressedModel : undefined;
          anchor = undefined;
          pressedModel = undefined;
          if (clicked) {
            choose(clicked);
            return;
          }
          const text = selection ? getSelectedText(visibleLines, selection) : "";
          if (text.trim()) {
            render(true);
            copyText(text);
            return;
          }
        }
      } else {
        return;
      }
      render(true);
    }

    function handleKey(key: string) {
      const filtered = getFiltered();
      pressedModel = undefined;

      if (key === "\x1b" || key === "\x03") {
        cleanup();
        resolve(null);
        return;
      }

      if (key === "\r" || key === "\n") {
        const highlighted = filtered[selected];
        if (highlighted) choose(highlighted);
        return;
      }

      if (key === "\x19") {
        const highlighted = filtered[selected];
        if (highlighted) copyText(highlighted.id);
        else {
          copyRequest++;
          showCopyNotice("No model to copy");
        }
        return;
      }

      if (key === "\x12") {
        refreshCatalog();
        return;
      }

      anchor = undefined;
      selection = undefined;
      if (key === "\x1b[A") {
        selected = Math.max(0, selected - 1);
        render();
        return;
      }

      if (key === "\x1b[B") {
        selected = Math.min(filtered.length - 1, selected + 1);
        render();
        return;
      }

      if (key === "\x7f" || key === "\b") {
        if (filter.length > 0) {
          filter = filter.slice(0, -1);
          selected = 0;
          render();
        }
        return;
      }

      // One read can carry several printable characters; escape sequences are never text.
      const text = key.startsWith("\x1b") ? "" : key.replace(/[^ -~]/g, "");
      if (text) {
        filter += text;
        selected = 0;
        render();
      }
    }

    stdin.on("data", onData);
  });
}

export const modelCommand: SlashCommand = {
  name: "model",
  description: "View all available models or change current model",
  argumentHint: "[name]",
  usage: `Usage: /model [name]\n\n  /model                Open interactive model picker\n  /model gpt-5.4-mini   Switch to a specific model\n  /model gemini-3.5-pro  Auto-switches provider if needed\n\nIn the picker, press ${formatKeys("ctrl+y")} to copy the highlighted model ID, or drag across text and release to copy the selection. Model lists are reused for 10 minutes; press ${formatKeys("ctrl+r")} to refetch them. Click a model or press ${formatKeys("enter")} to select it.`,
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const model = args.trim();

    if (model) {
      context.showStatus(`Validating model: ${model}...`);
      let fetched = await fetchAvailableModels(context.config);
      // A reused catalog cannot rule a model out: it may have been added since.
      if (fetched.cached && findMatchingModels(fetched.models, model).length === 0) {
        fetched = await fetchAvailableModels(context.config, { refresh: true });
      }
      const { models: allModels, warnings } = fetched;
      const matches = findMatchingModels(allModels, model);
      let match: FetchedModel | undefined = matches[0];
      let selectedFromAmbiguousMatches = false;

      if (matches.length > 1) {
        context.setPickerActive(true);
        const resumeTerminal = context.suspendTerminal();
        try {
          // `◀` marks the configured pair; the highlight starts on the requested model.
          match = await pickModel(matches, context.config.model, context.config.provider, `Select provider for ${model}`,
            { id: model, provider: context.config.provider }) ?? undefined;
          selectedFromAmbiguousMatches = Boolean(match);
        } finally {
          resumeTerminal();
          context.setPickerActive(false);
        }
        context.refreshDisplay();
        if (!match) return { type: "message", text: `Kept model as ${context.config.model}${warningSuffix(warnings)}` };
      }

      if (!match && allModels.length > 0) {
        const close = allModels.filter((m) => m.id.includes(model) || model.includes(m.id)).slice(0, 3);
        const hint = close.length > 0 ? `\nDid you mean: ${close.map((m) => m.id).join(", ")}?` : "";
        // The warnings matter most here: a Vertex model looks "not found" when
        // the listing that would have contained it never came back.
        return {
          type: "message",
          text: `Model '${model}' not found.${hint}\nUse /model to browse available models.${warningSuffix(warnings)}`,
        };
      }

      const selectedModel = selectedFromAmbiguousMatches ? match!.id : model;
      const switchProvider = match && match.provider !== context.config.provider
        && (selectedFromAmbiguousMatches || !matchesProviderPrefix(selectedModel, context.config.provider));
      const nextProvider = switchProvider
        ? (match!.provider as AgavConfig["provider"])
        : context.config.provider;
      // Validate the full proposed pair before committing either setter: a
      // rejected model must not leave a changed provider paired with the old
      // model (a broken mismatch). The org-policy check is the only rejection
      // reason, so pre-checking the pair keeps the update atomic.
      const pairError = orgPolicyError({ ...context.config, provider: nextProvider, model: selectedModel });
      if (pairError) return { type: "message", text: `${pairError}${warningSuffix(warnings)}` };
      if (switchProvider) context.setProvider(nextProvider);
      context.setModel(selectedModel);
      await recordRecentModel(nextProvider, match?.provider === nextProvider ? match.id : selectedModel);
      const contextWarning = warningSuffix([await contextWindowSwitchWarning(context, selectedModel, {
        knownWindow: match?.contextWindow, providerChanged: Boolean(switchProvider),
      })].filter(Boolean));
      if (switchProvider) {
        return { type: "message", text: `Model changed to: ${selectedModel} (switched to ${match!.provider})${contextWarning}` };
      }
      return { type: "message", text: `Model changed to: ${selectedModel}${contextWarning}` };
    }

    context.showStatus("Fetching available models...");

    const currentModel = context.config.model;
    const currentProvider = context.config.provider;

    const { models: allModels, warnings: fetchWarnings } = await fetchAvailableModels(context.config);
    let warnings = fetchWarnings;

    if (allModels.length === 0) {
      return {
        type: "message",
        text: `Current: ${currentModel} (${currentProvider})\n\nNo providers reachable.\n${providerSetupHints()}${warningSuffix(warnings)}`,
      };
    }

    // Remembered models the catalog no longer offers are left out.
    const recentIn = async (catalog: FetchedModel[]) => [...new Set((await loadRecentModels())
      .map((r) => catalog.find((m) => m.id === r.id && m.provider === r.provider))
      .filter((m) => m !== undefined))];
    const recent = await recentIn(allModels);

    context.setPickerActive(true);
    // Take the terminal before pickModel() writes its first line: it draws to
    // stdout directly, and an Ink frame committed on top would erase it.
    const resumeTerminal = context.suspendTerminal();
    let picked: FetchedModel | null;
    try {
      let shown = allModels;
      picked = await pickModel(allModels, currentModel, currentProvider, undefined, undefined, recent, async () => {
        const fresh = await fetchAvailableModels(context.config, { refresh: true });
        // Let the picker keep its current list and show the all-provider failure notice.
        if (fresh.models.length === 0) return { models: [], recent: [] };
        warnings = fresh.warnings;
        // A provider whose refresh failed keeps its previous rows; providers
        // that answered replace their rows, preserving the provider order.
        const refreshed = new Set(fresh.models.map((model) => model.provider));
        const providers = [...new Set([...shown, ...fresh.models].map((model) => model.provider))];
        shown = providers.flatMap((provider) =>
          (refreshed.has(provider) ? fresh.models : shown).filter((model) => model.provider === provider));
        return { models: shown, recent: await recentIn(shown) };
      });
    } finally {
      resumeTerminal();
      context.setPickerActive(false);
    }
    context.refreshDisplay();

    if (!picked) {
      return { type: "message", text: `Kept model as ${currentModel}${warningSuffix(warnings)}` };
    }

    const switchProvider = picked.provider !== currentProvider && !matchesProviderPrefix(picked.id, currentProvider);
    const nextProvider = switchProvider ? (picked.provider as AgavConfig["provider"]) : currentProvider;
    // Validate the pair up front so a rejected model never leaves a changed
    // provider paired with the old model.
    const pairError = orgPolicyError({ ...context.config, provider: nextProvider, model: picked.id });
    if (pairError) return { type: "message", text: `${pairError}${warningSuffix(warnings)}` };
    if (switchProvider) context.setProvider(nextProvider);
    context.setModel(picked.id);
    await recordRecentModel(picked.provider, picked.id);
    const contextWarning = await contextWindowSwitchWarning(context, picked.id, {
      knownWindow: picked.contextWindow, providerChanged: switchProvider,
    });
    const allWarnings = contextWarning ? [contextWarning, ...warnings] : warnings;
    if (switchProvider) {
      return { type: "message", text: `Model changed to: ${picked.id} (switched to ${picked.provider})${warningSuffix(allWarnings)}` };
    }
    return { type: "message", text: `Model changed to: ${picked.id}${warningSuffix(allWarnings)}` };
  },
};
