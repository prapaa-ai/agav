import { isLeanFeature, isOptimizationMode, LEAN_FEATURES, type OptimizationPolicy } from "../agent/optimization.js";
import type { SessionRuntimeRecord } from "./store.js";

type Execution = Pick<SessionRuntimeRecord, "id" | "generation">;
const POLICY_ENV = "AGAV_SESSION_OPTIMIZATION_POLICY";

/** Transfer an already captured snapshot privately, never through history or worker argv. */
export function sessionOptimizationEnvironment(execution: Execution, optimizationPolicy?: OptimizationPolicy): Record<string, string> {
  if (optimizationPolicy === undefined) return {};
  return { [POLICY_ENV]: JSON.stringify({ id: execution.id, generation: execution.generation, optimizationPolicy }) };
}

/** Consume the host-only launch payload before tools or subprocesses can inherit it. */
export function takeSessionOptimizationPolicy(execution: Execution): OptimizationPolicy | undefined {
  const raw = process.env[POLICY_ENV];
  delete process.env[POLICY_ENV];
  if (raw === undefined) return undefined;
  try {
    const payload = JSON.parse(raw);
    const policy = payload?.optimizationPolicy;
    if (payload?.id === execution.id && payload.generation === execution.generation &&
        policy?.version === 1 && (policy.mode === undefined ? policy.source === "unset" :
          isOptimizationMode(policy.mode) && ["session", "--optimize", "--cost-efficient", "-c", "user"].includes(policy.source))) {
      const extra = policy.disabledLeanFeatures;
      if (extra === undefined) return Object.freeze({ version: 1, mode: policy.mode, source: policy.source });
      if (Array.isArray(extra) && extra.length > 0 && extra.length <= LEAN_FEATURES.length &&
          extra.every(isLeanFeature) && new Set(extra).size === extra.length) {
        return Object.freeze({ version: 1, mode: policy.mode, source: policy.source,
          disabledLeanFeatures: Object.freeze(LEAN_FEATURES.filter(f => extra.includes(f))) });
      }
    }
  } catch {
    // Don't include private launch data in diagnostics.
  }
  throw new Error("Invalid session optimization policy; refusing to start worker.");
}
