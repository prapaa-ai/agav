import { describe, it, expect } from "vitest";

describe("shouldAutoPlan", () => {
  it("triggers on strong keywords (score 2)", async () => {
    const { shouldAutoPlan } = await import("../agent/planner.js");
    expect(shouldAutoPlan("refactor this module")).toBe(true);
    expect(shouldAutoPlan("migrate the database")).toBe(true);
    expect(shouldAutoPlan("rewrite the auth system")).toBe(true);
  });

  it("does not trigger on medium keyword alone (score 1)", async () => {
    const { shouldAutoPlan } = await import("../agent/planner.js");
    expect(shouldAutoPlan("implement a feature")).toBe(false);
    expect(shouldAutoPlan("set up the project")).toBe(false);
  });

  it("triggers on medium keyword + multi-step language (score 2)", async () => {
    const { shouldAutoPlan } = await import("../agent/planner.js");
    expect(shouldAutoPlan("implement a feature, first do X then do Y")).toBe(true);
    expect(shouldAutoPlan("set up the project in phase 1")).toBe(true);
  });

  it("triggers on long prompt (>200 chars) + keyword (score 2)", async () => {
    const { shouldAutoPlan } = await import("../agent/planner.js");
    const longPrompt = "implement " + "a".repeat(200);
    expect(shouldAutoPlan(longPrompt)).toBe(true);
  });

  it("does not trigger on short simple prompts", async () => {
    const { shouldAutoPlan } = await import("../agent/planner.js");
    expect(shouldAutoPlan("hello world")).toBe(false);
    expect(shouldAutoPlan("fix the typo")).toBe(false);
    expect(shouldAutoPlan("add test cases")).toBe(false);
  });

  it("respects explicit opt-out", async () => {
    const { shouldAutoPlan } = await import("../agent/planner.js");
    expect(shouldAutoPlan("refactor the code, no plan")).toBe(false);
    expect(shouldAutoPlan("don't plan, just migrate it")).toBe(false);
    expect(shouldAutoPlan("skip plan and rewrite this")).toBe(false);
  });

  it("respects explicit opt-in with plan: prefix", async () => {
    const { shouldAutoPlan } = await import("../agent/planner.js");
    expect(shouldAutoPlan("plan: add a health check endpoint")).toBe(true);
    expect(shouldAutoPlan("plan - migrate to Go")).toBe(true);
  });
});

describe("C05 explicit lookup planner bypass", () => {
  it("recognizes unambiguous single lookup prompts", async () => {
    const { isExplicitLookupPrompt } = await import("../agent/planner.js");
    expect(isExplicitLookupPrompt("Where is migrate defined?")).toBe(true);
    expect(isExplicitLookupPrompt("Which file defines shouldAutoPlan?")).toBe(true);
    expect(isExplicitLookupPrompt("Find callers of migrate")).toBe(true);
    expect(isExplicitLookupPrompt("Locate bootstrap config")).toBe(true);
    expect(isExplicitLookupPrompt("Show me where rewrite is called")).toBe(true);
    expect(isExplicitLookupPrompt("Read source/agent/planner.ts")).toBe(true);
    expect(isExplicitLookupPrompt("List files in source/agent")).toBe(true);
  });

  it("rejects mutating, multi-step, explicit plan, and continuation prompts", async () => {
    const { isExplicitLookupPrompt } = await import("../agent/planner.js");
    // Mutating
    expect(isExplicitLookupPrompt("migrate the database")).toBe(false);
    expect(isExplicitLookupPrompt("refactor this module")).toBe(false);
    expect(isExplicitLookupPrompt("Find where migrate is defined and refactor it")).toBe(false);
    expect(isExplicitLookupPrompt("Find and replace migrate with upgrade")).toBe(false);
    expect(isExplicitLookupPrompt("Read source/agent/planner.ts and add tests")).toBe(false);
    // Multi-step / compound / long
    expect(isExplicitLookupPrompt("Locate migrate, then rewrite it")).toBe(false);
    expect(isExplicitLookupPrompt("Where is migrate defined? Where is it called?")).toBe(false);
    expect(isExplicitLookupPrompt("Find where migrate is defined; also check callers")).toBe(false);
    expect(isExplicitLookupPrompt("Find where migrate is defined and list its callers")).toBe(false);
    expect(isExplicitLookupPrompt("Read source/agent/planner.ts and explain how it works")).toBe(false);
    expect(isExplicitLookupPrompt("Where is migrate defined?\nAnd how does it work?")).toBe(false);
    expect(isExplicitLookupPrompt("Where is migrate defined? " + "a".repeat(200))).toBe(false);
    // Explicit plan requests and references
    expect(isExplicitLookupPrompt("plan: where is migrate defined?")).toBe(false);
    expect(isExplicitLookupPrompt("plan - find where migrate is defined")).toBe(false);
    expect(isExplicitLookupPrompt("Find where migrate is defined and make a plan")).toBe(false);
    expect(isExplicitLookupPrompt("Show me the active plan")).toBe(false);
    expect(isExplicitLookupPrompt("Read the current plan")).toBe(false);
    expect(isExplicitLookupPrompt("Where is the plan file?")).toBe(false);
    // Continuations
    expect(isExplicitLookupPrompt("Do Step 1 only: Find where migrate is defined.")).toBe(false);
    expect(isExplicitLookupPrompt("Continue finding where migrate is defined")).toBe(false);
  });

  it("only bypasses in Lean mode and preserves unset behavior", async () => {
    const { shouldAutoPlan, shouldBypassPlannerForLookup } = await import("../agent/planner.js");
    const lookupWithKeyword = "Where is migrate defined?";

    // Unset behavior is unchanged
    expect(shouldAutoPlan(lookupWithKeyword)).toBe(true);
    expect(shouldBypassPlannerForLookup(lookupWithKeyword)).toBe(false);
    expect(shouldBypassPlannerForLookup(lookupWithKeyword, { optimizationMode: undefined })).toBe(false);

    // Lean mode bypasses standalone explicit lookups
    expect(shouldBypassPlannerForLookup(lookupWithKeyword, { optimizationMode: "lean" })).toBe(true);

    // Lean mode never bypasses continuations, explicit plans, or multi-step/mutating tasks
    expect(shouldBypassPlannerForLookup(lookupWithKeyword, { optimizationMode: "lean", isAutoContinuation: true })).toBe(false);
    expect(shouldBypassPlannerForLookup("plan: where is migrate defined?", { optimizationMode: "lean" })).toBe(false);
    expect(shouldBypassPlannerForLookup("migrate the database", { optimizationMode: "lean" })).toBe(false);
    expect(shouldBypassPlannerForLookup("Find where migrate is defined and refactor it", { optimizationMode: "lean" })).toBe(false);
  });
});

describe("C05 Lean active plan relevance", () => {
  const activePlan = {
    goal: "Migrate the database",
    createdAt: "2026-01-01T00:00:00.000Z",
    currentStep: 0,
    steps: [
      { id: 1, title: "Schema", description: "Update schema", status: "pending" as const },
      { id: 2, title: "Queries", description: "Update queries", status: "pending" as const },
    ],
  };

  const completedPlan = {
    ...activePlan,
    currentStep: -1,
    steps: [
      { id: 1, title: "Schema", description: "Update schema", status: "done" as const },
      { id: 2, title: "Queries", description: "Update queries", status: "done" as const },
    ],
  };

  it("reuses an active plan on exact same goal (case/whitespace/punctuation/prefix normalized) without fuzzy matching", async () => {
    const { isExactPlanGoalMatch, resolveLeanPlanAction } = await import("../agent/planner.js");

    expect(isExactPlanGoalMatch("migrate the database", activePlan)).toBe(true);
    expect(isExactPlanGoalMatch("  Migrate   the database. ", activePlan)).toBe(true);
    expect(isExactPlanGoalMatch("plan: migrate the database", activePlan)).toBe(true);
    expect(isExactPlanGoalMatch("plan - Migrate the database!", activePlan)).toBe(true);
    expect(isExactPlanGoalMatch("create a plan to migrate the database", activePlan)).toBe(true);

    // Must not rely on fuzzy lexical matching or substring/token overlap
    expect(isExactPlanGoalMatch("migrate the database to postgres", activePlan)).toBe(false);
    expect(isExactPlanGoalMatch("migrate database", activePlan)).toBe(false);
    expect(isExactPlanGoalMatch("database migration", activePlan)).toBe(false);
    expect(isExactPlanGoalMatch("plan: migrate the database schema", activePlan)).toBe(false);

    expect(resolveLeanPlanAction("plan: migrate the database", activePlan, { optimizationMode: "lean" })).toEqual({
      kind: "reuse",
      plan: activePlan,
      reason: "exact_goal",
    });
    expect(resolveLeanPlanAction("migrate the database", activePlan, { optimizationMode: "lean" })).toEqual({
      kind: "reuse",
      plan: activePlan,
      reason: "exact_goal",
    });
  });

  it("reuses an active plan on explicit continuation or auto-continuation", async () => {
    const { isExplicitPlanContinuation, resolveLeanPlanAction } = await import("../agent/planner.js");

    for (const prompt of [
      "continue",
      "continue.",
      "please continue",
      "continue the plan",
      "continue with the active plan",
      "resume",
      "proceed",
      "carry on",
      "keep going",
      "next step",
      "do the next step",
      "do step 2",
      "Do Step 1 only: Schema. Mark it in_progress.",
      "step 2",
      "plan: continue",
      "plan: next step",
    ]) {
      expect(isExplicitPlanContinuation(prompt), prompt).toBe(true);
      expect(resolveLeanPlanAction(prompt, activePlan, { optimizationMode: "lean" })).toEqual({
        kind: "reuse",
        plan: activePlan,
        reason: "explicit_continuation",
      });
    }

    expect(
      resolveLeanPlanAction("Do Step 2 only: Queries.", activePlan, {
        optimizationMode: "lean",
        isAutoContinuation: true,
      }),
    ).toEqual({
      kind: "reuse",
      plan: activePlan,
      reason: "auto_continuation",
    });

    // Prompts that merely contain continuation words inside a new goal are NOT continuations
    expect(isExplicitPlanContinuation("plan: add a continue button")).toBe(false);
    expect(isExplicitPlanContinuation("plan: refactor the resume parser")).toBe(false);
    expect(isExplicitPlanContinuation("create a plan to add a continue button")).toBe(false);
    expect(isExplicitPlanContinuation("implement step 1 then step 2")).toBe(false);
  });

  it("creates a new plan instead of carrying an unrelated active plan on explicit plan requests for a new goal", async () => {
    const { resolveLeanPlanAction } = await import("../agent/planner.js");

    expect(
      resolveLeanPlanAction("plan: add a health check endpoint", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "create", reason: "explicit_plan_request" });

    expect(
      resolveLeanPlanAction("create a plan to add dark mode", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "create", reason: "explicit_plan_request" });

    expect(
      resolveLeanPlanAction("plan: add a continue button", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "create", reason: "explicit_plan_request" });

    // Similar but non-exact goal creates a new plan rather than fuzzy-reusing
    expect(
      resolveLeanPlanAction("plan: migrate the database to postgres", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "create", reason: "explicit_plan_request" });

    // Unrelated auto-plan goal also creates a new plan instead of carrying unrelated active plan
    expect(
      resolveLeanPlanAction("refactor the auth module", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "create", reason: "auto_plan" });
  });

  it("preserves explicit opt-outs, narrow lookup bypass, and does not carry unrelated plans on non-plan prompts", async () => {
    const { resolveLeanPlanAction } = await import("../agent/planner.js");

    expect(
      resolveLeanPlanAction("refactor the code, no plan", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "bypass", reason: "opt_out" });

    expect(
      resolveLeanPlanAction("skip plan and rewrite this", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "bypass", reason: "opt_out" });

    expect(
      resolveLeanPlanAction("don't make a plan, just migrate the database", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "bypass", reason: "opt_out" });

    expect(
      resolveLeanPlanAction("Where is migrate defined?", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "bypass", reason: "lookup" });

    expect(
      resolveLeanPlanAction("fix the typo in README.md", activePlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "none" });
  });

  it("does not reuse completed plans and does not activate outside Lean mode", async () => {
    const { resolveLeanPlanAction } = await import("../agent/planner.js");

    expect(
      resolveLeanPlanAction("plan: migrate the database", completedPlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "create", reason: "explicit_plan_request" });

    expect(
      resolveLeanPlanAction("continue", completedPlan, { optimizationMode: "lean" }),
    ).toEqual({ kind: "none" });

    expect(resolveLeanPlanAction("plan: add dark mode", activePlan, { optimizationMode: undefined })).toEqual({
      kind: "none",
    });
  });
});
