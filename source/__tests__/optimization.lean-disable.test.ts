import { afterEach, describe, expect, it } from "vitest";
import { LEAN_FEATURES, leanFeatureEnabled, resolveOptimizationPolicy } from "../agent/optimization.js";
import { sessionOptimizationEnvironment, takeSessionOptimizationPolicy } from "../sessions/optimization.js";

const exec = { id: "s1", generation: 1 } as never;
const cfg = { optimizationMode: "lean" as const, optimizationSource: "user" as const };
afterEach(() => { delete process.env.AGAV_LEAN_DISABLE; delete process.env.AGAV_SESSION_OPTIMIZATION_POLICY; });

describe("F11 lean disable", () => {
  it("is unchanged when absent", () => {
    const p = resolveOptimizationPolicy(cfg);
    expect("disabledLeanFeatures" in p).toBe(false);
    expect(LEAN_FEATURES.every(f => leanFeatureEnabled(p, f))).toBe(true);
    expect(leanFeatureEnabled(undefined, "search")).toBe(true);
  });
  it("disables listed features independently and all", () => {
    process.env.AGAV_LEAN_DISABLE = " Reads, bogus,tests ";
    const p = resolveOptimizationPolicy(cfg);
    expect(leanFeatureEnabled(p, "reads")).toBe(false);
    expect(leanFeatureEnabled(p, "tests")).toBe(false);
    expect(leanFeatureEnabled(p, "search")).toBe(true);
    expect(Object.isFrozen(p.disabledLeanFeatures)).toBe(true);
    process.env.AGAV_LEAN_DISABLE = "all";
    expect(LEAN_FEATURES.some(f => leanFeatureEnabled(resolveOptimizationPolicy(cfg), f))).toBe(false);
  });
  it("survives handoff and rejects invalid payloads", () => {
    process.env.AGAV_LEAN_DISABLE = "planning";
    const p = resolveOptimizationPolicy(cfg);
    delete process.env.AGAV_LEAN_DISABLE;
    Object.assign(process.env, sessionOptimizationEnvironment(exec, p));
    const q = takeSessionOptimizationPolicy(exec)!;
    expect(q.disabledLeanFeatures).toEqual(["planning"]);
    expect(Object.isFrozen(q.disabledLeanFeatures)).toBe(true);
    const bad = { ...p, disabledLeanFeatures: ["nope"] };
    Object.assign(process.env, sessionOptimizationEnvironment(exec, bad as never));
    expect(() => takeSessionOptimizationPolicy(exec)).toThrow();
  });
});
