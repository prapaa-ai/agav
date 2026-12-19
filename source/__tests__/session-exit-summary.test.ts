import { describe, expect, it } from "vitest";
import { TurnActivity, formatSessionSummary } from "../utils/turn-summary.js";

describe("formatSessionSummary", () => {
  it("returns undefined when no turns completed", () => {
    expect(formatSessionSummary({
      sessionName: "Empty",
      durationMs: 12_000,
      turns: 0,
      filesEdited: 0,
      inputTokens: 0,
      outputTokens: 0,
    })).toBeUndefined();
  });

  it("formats named sessions with duration, turns, files edited, and token totals", () => {
    expect(formatSessionSummary({
      sessionName: "Fix login flow",
      durationMs: 42 * 60 * 1000,
      turns: 12,
      filesEdited: 5,
      inputTokens: 182_000,
      outputTokens: 21_000,
    })).toBe('Session "Fix login flow" · 42m 0s · 12 turns · 5 files edited · 182k ↑ 21k ↓');
  });

  it("handles unnamed sessions, singular counts, and 999.5k+ rounding boundary", () => {
    expect(formatSessionSummary({
      durationMs: 1500,
      turns: 1,
      filesEdited: 1,
      inputTokens: 999_500,
      outputTokens: 1_500_000,
    })).toBe("Session · 1.5s · 1 turn · 1 file edited · 1M ↑ 1.5M ↓");
  });

  it("exposes deduplicated edited file paths from TurnActivity", () => {
    const activity = new TurnActivity();
    activity.recordToolResult("write_file", { path: "a.ts" }, false);
    activity.recordToolResult("edit_file", { path: "a.ts" }, false);
    activity.recordToolResult("edit_file", { path: "b.ts" }, true);
    expect(activity.files.size).toBe(1);
  });
});
