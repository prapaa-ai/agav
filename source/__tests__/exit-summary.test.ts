import { describe, it, expect } from "vitest";
import { formatExitSessionSummary, isFileEditTool } from "../utils/exit-summary.js";

describe("formatExitSessionSummary", () => {
  it("formats a complete session summary", () => {
    expect(
      formatExitSessionSummary({
        sessionName: "Fix login flow",
        durationMs: 42 * 60 * 1000,
        turns: 12,
        filesEdited: 5,
        inputTokens: 182_000,
        outputTokens: 21_000,
      }),
    ).toBe('Session "Fix login flow" · 42m · 12 turns · 5 files edited · 182k ↑ 21k ↓');
  });

  it("returns null for sessions with no turns", () => {
    expect(
      formatExitSessionSummary({
        sessionName: "Empty",
        durationMs: 5_000,
        turns: 0,
        filesEdited: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    ).toBeNull();
  });

  it("handles unnamed sessions, singular counts, and zero edited files or tokens", () => {
    expect(
      formatExitSessionSummary({
        durationMs: 15_000,
        turns: 1,
        filesEdited: 1,
        inputTokens: 850,
        outputTokens: 120,
      }),
    ).toBe("Session · 15s · 1 turn · 1 file edited · 850 ↑ 120 ↓");

    expect(
      formatExitSessionSummary({
        sessionName: "  Quick question  ",
        durationMs: 500,
        turns: 2,
        filesEdited: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    ).toBe('Session "Quick question" · <1s · 2 turns');
  });

  it("formats hour-long durations and fractional k/m token counts", () => {
    expect(
      formatExitSessionSummary({
        sessionName: "Refactor",
        durationMs: (2 * 60 + 5) * 60 * 1000,
        turns: 8,
        filesEdited: 3,
        inputTokens: 1_500_000,
        outputTokens: 4_500,
      }),
    ).toBe('Session "Refactor" · 2h 5m · 8 turns · 3 files edited · 1.5m ↑ 4.5k ↓');

    expect(
      formatExitSessionSummary({
        durationMs: 60 * 60 * 1000,
        turns: 1,
        filesEdited: 0,
        inputTokens: 12_000,
        outputTokens: 0,
      }),
    ).toBe("Session · 1h · 1 turn · 12k ↑ 0 ↓");
  });
});

describe("isFileEditTool", () => {
  it("identifies file editing tools", () => {
    expect(isFileEditTool("write_file")).toBe(true);
    expect(isFileEditTool("edit_file")).toBe(true);
    expect(isFileEditTool("edit_notebook")).toBe(true);
    expect(isFileEditTool("read_file")).toBe(false);
    expect(isFileEditTool("run_command")).toBe(false);
  });
});
