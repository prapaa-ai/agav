import type { AgavConfig } from "../config/config.js";

export const OPTIMIZATION_MODES = ["lean"] as const;
export type OptimizationMode = typeof OPTIMIZATION_MODES[number];
export type OptimizationSource = "session" | "--cost-efficient" | "-c" | "user" | "unset";
export type OptimizationChoice = { mode: OptimizationMode; save: boolean };

export function isOptimizationMode(value: unknown): value is OptimizationMode {
  return OPTIMIZATION_MODES.some(mode => mode === value);
}

// Version 1 carries intent only. Never infer a model, permission or budget from it.
export interface OptimizationPolicy {
  readonly version: 1;
  readonly mode?: OptimizationMode;
  readonly source: OptimizationSource;
  /** Host-only F11 rollback (AGAV_LEAN_DISABLE). Absent when nothing is disabled. */
  readonly disabledLeanFeatures?: readonly LeanFeature[];
}

export const LEAN_FEATURES = ["search", "reads", "tests", "planning", "context", "reserve", "recovery", "routing"] as const;
export type LeanFeature = typeof LEAN_FEATURES[number];
export const LEAN_DISABLE_ENV = "AGAV_LEAN_DISABLE";

export function isLeanFeature(value: unknown): value is LeanFeature {
  return LEAN_FEATURES.some(feature => feature === value);
}

/** Pure: a feature is enabled unless the policy explicitly disables it. */
export function leanFeatureEnabled(policy: OptimizationPolicy | undefined, feature: LeanFeature): boolean {
  return !policy?.disabledLeanFeatures?.includes(feature);
}

/** Parse comma-separated names or "all". Unknown names are ignored (they cannot disable anything). */
export function parseLeanDisable(raw: string | undefined): readonly LeanFeature[] {
  if (!raw) return [];
  const names = raw.split(",").map(name => name.trim().toLowerCase()).filter(Boolean);
  if (names.includes("all")) return Object.freeze([...LEAN_FEATURES]);
  return Object.freeze(LEAN_FEATURES.filter(feature => names.includes(feature)));
}

export function resolveOptimizationPolicy(
  config: Pick<AgavConfig, "optimizationMode" | "optimizationSource">,
  override?: OptimizationMode,
): OptimizationPolicy {
  const mode = override ?? config.optimizationMode;
  const source = override ? "session" : mode ? config.optimizationSource ?? "user" : "unset";
  const disabled = parseLeanDisable(process.env[LEAN_DISABLE_ENV]);
  return Object.freeze(disabled.length ? { version: 1, mode, source, disabledLeanFeatures: disabled } : { version: 1, mode, source });
}

export function optimizationLabel(mode?: OptimizationMode): string {
  return mode === "lean" ? "⚡ Lean" : "Unset";
}

export interface OptimizationState {
  active: OptimizationPolicy;
  pending?: OptimizationPolicy;
}

export function optimizationIndicator({ active, pending }: OptimizationState): string | undefined {
  if (pending) return `${optimizationLabel(active.mode)} → ${optimizationLabel(pending.mode)} (pending)`;
  return active.mode && optimizationLabel(active.mode);
}
