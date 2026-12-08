import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptSegment } from "../utils/usage-attribution.js";

vi.mock("../skills/loader.js", () => ({
  getSkill: () => ({ name: "Spec checker", slug: "spec-checker", description: "Checks the spec", body: "Check it.", frontmatter: {} }),
}));
vi.mock("../skills/executor.js", () => ({
  executeSkill: vi.fn(async () => ({ output: "ok", tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } })),
}));

import { createSkillTool } from "../skills/tool.js";
import { executeSkill } from "../skills/executor.js";
import { ToolRegistry } from "../tools/registry.js";

const configSegments: PromptSegment[] = [{ component: "memory", start: 20, end: 40 }];
const contextSegments: PromptSegment[] = [{ component: "skillCatalog", start: 5, end: 9 }];

function tool() {
  return createSkillTool({
    provider: { name: "mock", stream: vi.fn() } as never,
    parentRegistry: new ToolRegistry(),
    getConfig: () => ({ model: "m", systemPrompt: "Worker prompt with memory", systemPromptSegments: configSegments,
      permissionMode: "auto-accept", effort: "low", iterationsBudget: { remaining: 2, total: 2 } }),
    getSignal: () => undefined,
  });
}

describe("activate_skill prompt spans", () => {
  beforeEach(() => vi.mocked(executeSkill).mockClear());

  it("uses the dispatch context's spans with the dispatch context's prompt", async () => {
    await tool().execute({ name: "spec-checker" }, { systemPrompt: "Parent prompt", systemPromptSegments: contextSegments });
    expect(vi.mocked(executeSkill).mock.calls[0]![2]).toMatchObject({ systemPrompt: "Parent prompt", systemPromptSegments: contextSegments });
  });

  it("uses the config's spans with the config's prompt, as a worker's skill does", async () => {
    await tool().execute({ name: "spec-checker" });
    expect(vi.mocked(executeSkill).mock.calls[0]![2]).toMatchObject({ systemPrompt: "Worker prompt with memory", systemPromptSegments: configSegments });
  });

  it("never pairs the config's spans with a dispatch prompt that has none", async () => {
    await tool().execute({ name: "spec-checker" }, { systemPrompt: "Parent prompt" });
    const deps = vi.mocked(executeSkill).mock.calls[0]![2];
    expect(deps.systemPrompt).toBe("Parent prompt");
    expect(deps.systemPromptSegments).toBeUndefined();
  });
});
