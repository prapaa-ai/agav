import { describe, it, expect } from "vitest";
import { SUMMARY_SYSTEM_PROMPT, buildSummarySystemPrompt } from "../agent/loop.js";

describe("buildSummarySystemPrompt", () => {
  // Bare /compact and automatic compaction must keep the exact prompt they
  // always used, so blank guidance in any form returns it unchanged.
  it.each([
    ["undefined", undefined],
    ["the empty string", ""],
    ["whitespace only", "   "],
  ])("returns SUMMARY_SYSTEM_PROMPT unchanged for %s", (_label, input) => {
    expect(buildSummarySystemPrompt(input)).toBe(SUMMARY_SYSTEM_PROMPT);
  });

  it("appends trimmed guidance after the base prompt", () => {
    const prompt = buildSummarySystemPrompt("  keep the API design decisions  ");
    expect(prompt.startsWith(SUMMARY_SYSTEM_PROMPT)).toBe(true);
    expect(prompt).toContain("keep the API design decisions");
    expect(prompt).not.toContain("  keep the API design decisions  ");
  });
});
