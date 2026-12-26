import { isEffortLevel, type AgavConfig, type EffortLevel } from "../config/config.js";
import { isProviderName } from "../config/provider-defaults.js";
import type { ModelPricing } from "./attempt-ledger.js";
import { isLeanFeature, leanFeatureEnabled, LEAN_DISABLE_ENV, type OptimizationPolicy } from "./optimization.js";

export const LEAN_ROUTES_ENV = "AGAV_LEAN_ROUTES";
export type LeanTaskClass = "extraction" | "search";

interface ClassEvidence {
  calibration: string;
  trials: number;
  lower95: number;
}

interface LeanRoute {
  provider: AgavConfig["provider"];
  model: string;
  effort: EffortLevel;
  expiresAt: number;
  available: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  tools: string[];
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  classes: Partial<Record<LeanTaskClass, ClassEvidence>>;
  cachePricing?: ModelPricing;
}

const taskClasses = ["extraction", "search"] as const;
const qualityFloor: Record<LeanTaskClass, number> = { extraction: 0.90, search: 0.85 };
const minimumTrials = 40;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function nonNegativeRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function positiveInteger(value: unknown): value is number {
  return positive(value) && Number.isSafeInteger(value);
}

function exactModel(value: unknown): value is string {
  // The host must attest that the actual deployment ID is immutable. Also
  // reject obvious rolling IDs and provider-routing selectors, not just prefixes.
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(value)
    && value.split("/").every(part => part && part !== "." && part !== "..")
    && !/(?:^|[\/._-])(?:auto|latest|preview|stable|default)(?:$|[\/._-])/i.test(value);
}

function parseRoute(row: unknown): LeanRoute | undefined {
  if (!record(row) || !isProviderName(row.provider) || !exactModel(row.model)
    || row.immutable !== true || !isEffortLevel(row.effort) || typeof row.available !== "boolean"
    || !positiveInteger(row.contextWindow) || !positiveInteger(row.maxOutputTokens)
    || !positive(row.inputUsdPerMillion) || !positive(row.outputUsdPerMillion)
    || !Array.isArray(row.tools) || !row.tools.every(tool => typeof tool === "string") || !record(row.classes)
    || typeof row.expiresAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(row.expiresAt)) return;
  const expiresAt = Date.parse(row.expiresAt);
  const iso = row.expiresAt.includes(".") ? row.expiresAt : row.expiresAt.replace("Z", ".000Z");
  if (!Number.isFinite(expiresAt) || new Date(expiresAt).toISOString() !== iso) return;
  const classes: LeanRoute["classes"] = {};
  for (const taskClass of taskClasses) {
    const item = row.classes[taskClass];
    if (item === undefined) continue;
    if (!record(item) || typeof item.calibration !== "string" || !item.calibration.trim()
      || !positiveInteger(item.trials) || !positive(item.lower95) || item.lower95 > 1) return;
    classes[taskClass] = { calibration: item.calibration, trials: item.trials, lower95: item.lower95 };
  }
  // Optional cache pricing is independent of the cold rates used for routing.
  const { priceVersion, cacheReadUsdPerMillion, cacheWriteUsdPerMillion } = row;
  const cachePricing: ModelPricing | undefined = typeof priceVersion === "string" && priceVersion.trim()
    && nonNegativeRate(cacheReadUsdPerMillion) && nonNegativeRate(cacheWriteUsdPerMillion)
    ? { priceVersion, tiers: [{
      inputPerMillionUsd: row.inputUsdPerMillion,
      outputPerMillionUsd: row.outputUsdPerMillion,
      cacheReadPerMillionUsd: cacheReadUsdPerMillion,
      cacheWritePerMillionUsd: cacheWriteUsdPerMillion,
    }] } : undefined;
  return {
    provider: row.provider, model: row.model, effort: row.effort, expiresAt, available: row.available,
    contextWindow: row.contextWindow, maxOutputTokens: row.maxOutputTokens, tools: row.tools,
    inputUsdPerMillion: row.inputUsdPerMillion, outputUsdPerMillion: row.outputUsdPerMillion, classes, cachePricing,
  };
}

/** An atomic host snapshot; reject malformed or ambiguous snapshots as a whole. */
function readRoutes(raw: string | undefined): LeanRoute[] | undefined {
  if (!raw || raw.length > 256_000) return;
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > 256) return;
    const routes: LeanRoute[] = [];
    const identities = new Set<string>();
    for (const row of rows) {
      const route = parseRoute(row);
      if (!route) return;
      const key = JSON.stringify([route.provider, route.model, route.effort]);
      if (identities.has(key)) return;
      identities.add(key);
      routes.push(route);
    }
    return routes;
  } catch {
    return undefined;
  }
}

/** Host-attested flat rates for the current loop, not a routing or ledger lookup. */
export function resolveLeanCachePricing(
  provider: string, model: string, effort: EffortLevel | undefined,
): ModelPricing | undefined {
  if (effort === undefined) return;
  const routes = readRoutes(process.env[LEAN_ROUTES_ENV]);
  const now = Date.now();
  return routes?.find(route => route.provider === provider && route.model === model && route.effort === effort
    && route.available && route.expiresAt > now)?.cachePricing;
}

export function leanRoutingDisabled(policy?: OptimizationPolicy): boolean {
  const feature = "routing";
  // Honor the turn snapshot and independently allow a live host kill switch,
  // including when approval is already pending or a worker inherited a snapshot.
  return (isLeanFeature(feature) && !leanFeatureEnabled(policy, feature))
    || (process.env[LEAN_DISABLE_ENV]?.split(",").some(name => {
      const normalized = name.trim().toLowerCase();
      return normalized === feature || normalized === "all";
    }) ?? false);
}

interface RoutePrimary {
  provider: string;
  model: string;
  effort: EffortLevel;
}

export interface LeanRoutingSnapshot extends Readonly<RoutePrimary> {
  readonly raw: string;
}

/** Capture local readiness for this loop's exact primary, not an approval or a task-level decision. */
export function captureLeanRoutingSnapshot(
  provider: string, model: string, effort: EffortLevel | undefined, policy: OptimizationPolicy,
): LeanRoutingSnapshot | undefined {
  if (policy.mode !== "lean" || leanRoutingDisabled(policy) || effort === undefined) return;
  const raw = process.env[LEAN_ROUTES_ENV];
  if (!raw) return;
  const now = Date.now();
  const pool = readRoutes(raw)?.filter(route => route.provider === provider && route.effort === effort
    && route.available && route.expiresAt > now);
  if (pool && pool.length > 1 && pool.some(route => route.model === model)) {
    return Object.freeze({ provider, model, effort, raw });
  }
}

interface RouteRequest extends RoutePrimary {
  taskClass: LeanTaskClass;
  tools: readonly string[];
  inputTokens: number;
  outputTokens: number;
  permitted: (model: string) => boolean;
}

interface RouteChoice {
  model: string;
  contextWindow: number;
  snapshot: string;
}

/** Cold, like-for-like prices; lookup reserves an additional bounded tool-result allowance. */
export function selectLeanRoute(
  request: RouteRequest, policy: OptimizationPolicy | undefined, captured?: LeanRoutingSnapshot,
): RouteChoice | undefined {
  if (policy?.mode !== "lean" || leanRoutingDisabled(policy)) return;
  const snapshot = process.env[LEAN_ROUTES_ENV];
  if (captured && (snapshot !== captured.raw || request.provider !== captured.provider
    || request.model !== captured.model || request.effort !== captured.effort)) return;
  const routes = readRoutes(snapshot);
  if (!snapshot || !routes || !positiveInteger(request.outputTokens)) return;
  const now = Date.now();
  const lookup = request.tools.length > 0;
  // Compare a cold first request plus one lookup round (including replay of
  // its tool-call output). This is a scoring workload, not a dollar budget.
  const input = request.inputTokens + (lookup ? 4096 + request.outputTokens : 0);
  const totalInput = input + (lookup ? request.inputTokens : 0);
  const totalOutput = request.outputTokens * (lookup ? 2 : 1);
  const eligible = (route: LeanRoute) => {
    const evidence = route.classes[request.taskClass];
    return route.provider === request.provider && route.effort === request.effort && route.available
      && route.expiresAt > now && route.contextWindow >= input + request.outputTokens
      && route.maxOutputTokens >= request.outputTokens && request.tools.every(tool => route.tools.includes(tool))
      && evidence !== undefined && evidence.trials >= minimumTrials && request.permitted(route.model);
  };
  const baseline = routes.find(route => route.model === request.model && eligible(route));
  if (!baseline) return;
  const attempt = (route: LeanRoute) => (totalInput * route.inputUsdPerMillion
    + totalOutput * route.outputUsdPerMillion) / 1_000_000;
  const baselineCost = attempt(baseline);
  const recoveryCost = baselineCost / baseline.classes[request.taskClass]!.lower95;
  let best: { route: LeanRoute; score: number } | undefined;
  for (const route of routes) {
    if (route.model === baseline.model || !eligible(route)) continue;
    const evidence = route.classes[request.taskClass]!;
    if (evidence.calibration !== baseline.classes[request.taskClass]!.calibration
      || evidence.lower95 < qualityFloor[request.taskClass]) continue;
    // Charge the failure tail for baseline recovery and compare against even
    // the optimistic baseline (one successful attempt, without recovery).
    const score = (attempt(route) + (1 - evidence.lower95) * recoveryCost) / evidence.lower95;
    if (!Number.isFinite(score) || !(score < baselineCost)) continue;
    if (!best || score < best.score || (score === best.score && route.model < best.route.model)) best = { route, score };
  }
  return best && { model: best.route.model, contextWindow: best.route.contextWindow, snapshot };
}

/** Local readiness only: no catalog IDs, inference, credentials or network requests. */
export function leanRoutingStatus(provider: string, model: string, effort?: string): string {
  if (leanRoutingDisabled()) return "Routing: off · disabled by host";
  const raw = process.env[LEAN_ROUTES_ENV];
  if (!raw) return "Routing: off · no host route snapshot";
  const routes = readRoutes(raw);
  if (!routes) return "Routing: off · invalid host route snapshot";
  const now = Date.now();
  const pool = routes.filter(route => route.provider === provider && route.available && route.expiresAt > now
    && (effort === undefined || route.effort === effort));
  if (!pool.some(route => route.model === model)) return "Routing: off · no fresh configured route";
  const size = new Set(pool.map(route => route.model)).size;
  return `Routing: ${size > 1 ? "host pool configured (Lean, task eligibility and approval required)" : "configured model only"} · pool size: ${size}`;
}
