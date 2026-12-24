import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import type { Plan, PlanStep } from "../agent/planner.js";
import PlanDetailPanel, { PlanSummary } from "../components/plan-detail-panel.js";
import { Box } from "../ink/index.js";
import render from "../ink/render.js";

async function renderProgress(statuses: PlanStep["status"][]) {
  const plan: Plan = {
    goal: "Check project",
    createdAt: "2026-01-01",
    currentStep: -1,
    steps: statuses.map((status, id) => ({ id, title: String(id), description: "", status })),
  };
  const chunks: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true, columns: 100, rows: 24,
    write: (text: string) => { chunks.push(text); return true; },
  }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null,
  }) as unknown as NodeJS.ReadStream;
  const view = h(Box, { flexDirection: "column" }, h(PlanSummary, { plan }), h(PlanDetailPanel, { plan, closeKey: "esc" }));
  const instance = render(view, {
    stdout, stdin, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await instance.waitUntilRenderFlush();
    return stripVTControlCharacters(chunks.join(""));
  } finally {
    instance.unmount();
  }
}

describe("plan progress", () => {
  it("counts failed steps as finished without counting them as successful", async () => {
    const frame = await renderProgress(["done", "failed"]);
    expect(frame).toContain("✗ Finished: 1 done, 1 failed");
    expect(frame).toContain("100% (1 done, 1 failed)");
  });

  it("shows the total alongside completed and failed counts while work remains", async () => {
    const frame = await renderProgress(["done", "failed", "pending", "in_progress"]);
    expect(frame).toContain("1/4 complete · 1 failed");
    expect(frame).toContain("50% (2/4: 1 done, 1 failed)");
  });

  it("keeps the original successful plan display", async () => {
    const frame = await renderProgress(["done", "done"]);
    expect(frame).toContain("✓ All 2 steps complete");
    expect(frame).toContain("100% (2/2)");
  });
});
