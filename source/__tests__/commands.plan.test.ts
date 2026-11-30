import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planCommand } from "../commands/plan.js";
import type { CommandContext } from "../commands/types.js";
import { savePlan, loadPlan, setPlanScope, getPlanScope, type Plan, type PlanStep } from "../agent/planner.js";

const createContext = (): CommandContext => ({
  conversation: {} as any,
  config: {} as any,
  setModel: vi.fn(),
  setProvider: vi.fn(),
  setEffort: vi.fn(),
  clearMessages: vi.fn(),
  refreshPlan: vi.fn(),
  showStatus: vi.fn(),
  saveSession: vi.fn(),
  refreshDisplay: vi.fn(),
  loadSession: vi.fn(),
  activateSession: vi.fn(),
  renameSession: vi.fn(),
  exit: vi.fn(),
  getDebugState: vi.fn(),
  submit: vi.fn(),
  handleSubmit: vi.fn(),
  toolRegistry: {} as any,
  addTokenUsage: vi.fn(),
  setRunningSkill: vi.fn(),
  setPickerActive: vi.fn(),
  suspendTerminal: vi.fn(() => vi.fn()),
  showAgentsTUI: vi.fn(),
  showSkillsTUI: vi.fn(),
});

function makePlan(statuses: [PlanStep["status"], PlanStep["status"]] = ["pending", "pending"]): Plan {
  return {
    goal: "Ship the feature",
    createdAt: "2026-01-01T00:00:00.000Z",
    currentStep: 0,
    steps: [
      { id: 1, title: "Design", description: "Sketch it", status: statuses[0] },
      { id: 2, title: "Build", description: "Write it", status: statuses[1] },
    ],
  };
}

describe("commands/plan", () => {
  let originalCwd: string;
  let root: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    root = await realpath(await mkdtemp(join(tmpdir(), "agav-plan-cmd-")));
    process.chdir(root);
    setPlanScope(null);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  });

  // The plan panel renders from hook state, so deleting the file is only half
  // the job — without the refresh the cleared plan stays on screen.
  it("refreshes the panel after clearing the plan", async () => {
    await savePlan(makePlan());
    const context = createContext();

    const result = await planCommand.execute("clear", context);

    expect(result).toEqual({ type: "message", text: "Plan cleared." });
    expect(await loadPlan()).toBeNull();
    expect(context.refreshPlan).toHaveBeenCalledTimes(1);
  });

  it("refreshes the panel after a step status change", async () => {
    await savePlan(makePlan());
    const context = createContext();

    const result = await planCommand.execute("1 done", context);

    expect(result).toMatchObject({ text: expect.stringContaining("1/2 steps done") });
    expect((await loadPlan())?.steps[0]?.status).toBe("done");
    expect(context.refreshPlan).toHaveBeenCalledTimes(1);
  });

  it("leaves the panel alone for read-only actions", async () => {
    await savePlan(makePlan());
    const context = createContext();

    await planCommand.execute("", context);
    await planCommand.execute("list", context);

    expect(context.refreshPlan).not.toHaveBeenCalled();
  });

  it("shows this session's plan with each step's status", async () => {
    const plan = makePlan(["failed", "pending"]);
    plan.steps[1] = { ...plan.steps[1], verifyCommand: "pnpm test" } as PlanStep;
    await savePlan(plan);

    const result = await planCommand.execute("", createContext());

    expect((result as { text: string }).text.split("\n").slice(0, 9)).toEqual([
      "Plan: Ship the feature",
      "",
      "Progress: [░░░░░░░░░░░░░░░░░░░░] 0% (0/2)",
      "",
      "  ❌ Step 1: Design",
      "     Sketch it",
      "  ⬜ Step 2: Build",
      "     Write it",
      "     Verify: pnpm test",
    ]);
  });

  describe("show", () => {
    const active = "cccc4444-0000-0000-0000-000000000000";

    async function saveAs(scope: string, goal: string): Promise<void> {
      setPlanScope(scope);
      await savePlan({ ...makePlan(["done", "in_progress"]), goal });
    }

    beforeEach(async () => {
      await saveAs("aaaa1111-0000-0000-0000-000000000000", "Ship A");
      await saveAs("aaaa2222-0000-0000-0000-000000000000", "Ship B");
      await saveAs("bbbb", "Ship short");
      await saveAs("bbbb3333-0000-0000-0000-000000000000", "Ship C");
      setPlanScope(active);
    });

    async function show(args: string, context: CommandContext): Promise<string> {
      const result = await planCommand.execute(args, context);
      expect(getPlanScope()).toBe(active);
      expect(await loadPlan()).toBeNull();
      expect(context.refreshPlan).not.toHaveBeenCalled();
      return (result as { text: string }).text;
    }

    it("shows the goal and numbered steps of the plan an unambiguous prefix names", async () => {
      const text = await show("show aaaa2", createContext());

      expect(text).toContain("Plan aaaa2222: Ship B");
      expect(text).toContain("✅ Step 1: Design");
      expect(text).toContain("🔄 Step 2: Build");
      expect(text).toContain("(1/2)");
    });

    it("prefers an exact ID over longer IDs that start with it", async () => {
      const text = await show("show bbbb", createContext());

      expect(text).toContain("Ship short");
      expect(text).not.toContain("Ship C");
    });

    it("reports an ambiguous prefix with every matching ID", async () => {
      const text = await show("show aaaa", createContext());

      expect(text).toMatch(/^'aaaa' matches 2 saved plans: .+\. Use a longer ID\.$/);
      expect(text).toContain("aaaa1111-0000-0000-0000-000000000000");
      expect(text).toContain("aaaa2222-0000-0000-0000-000000000000");
    });

    it("keeps the case of the session ID", async () => {
      await saveAs("ReviewA", "Ship mixed case");
      setPlanScope(active);

      expect(await show("SHOW ReviewA", createContext())).toContain("Ship mixed case");
      expect(await show("show reviewa", createContext())).toBe("No saved plan matches 'reviewa'. See /plan list.");
    });

    it("reports an ID that matches no saved plan", async () => {
      const text = await show("show zzzz", createContext());

      expect(text).toBe("No saved plan matches 'zzzz'. See /plan list.");
    });

    it("asks for an ID when none is given", async () => {
      const text = await show("show", createContext());

      expect(text).toBe("Usage: /plan show <session-id-or-prefix>");
    });
  });

  it("does not refresh when the step update fails", async () => {
    await savePlan(makePlan());
    const context = createContext();

    const result = await planCommand.execute("9 done", context);

    expect(result).toEqual({ type: "message", text: "Step 9 not found. Plan has 2 steps." });
    expect(context.refreshPlan).not.toHaveBeenCalled();
  });
});
