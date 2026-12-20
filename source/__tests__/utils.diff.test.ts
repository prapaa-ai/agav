import { describe, it, expect } from "vitest";

import { computeDiff, computeEditDiff } from "../utils/diff.js";

describe("utils/diff", () => {
  it("returns no diff for identical text", () => {
    expect(computeDiff("same\ntext", "same\ntext")).toEqual([]);
  });

  it("computes add/remove hunks with separators", () => {
    const diff = computeDiff("a\nb\nc\nd", "a\nx\nc\ny", 0);
    expect(diff.some((line) => line.type === "add")).toBe(true);
    expect(diff.some((line) => line.type === "remove")).toBe(true);
    expect(diff.some((line) => line.type === "separator")).toBe(true);
  });

  it("returns edit diff around replaced content", () => {
    const diff = computeEditDiff("one\ntwo\nthree\nfour", "two", "2");
    expect(diff.map((line) => line.type)).toContain("remove");
    expect(diff.map((line) => line.type)).toContain("add");
    expect(diff.some((line) => line.text === "one")).toBe(true);
    expect(diff.some((line) => line.text === "four")).toBe(true);
  });

  it("returns empty when old string is missing", () => {
    expect(computeEditDiff("abc", "zzz", "yyy")).toEqual([]);
  });
});

describe("diff line numbers and boundaries", () => {
  it("numbers trailing context after expanding the first line", () => {
    expect(computeEditDiff("one\ntail", "one", "first\nsecond")).toEqual([
      { type: "remove", lineNo: 1, text: "one" },
      { type: "add", lineNo: 1, text: "first" },
      { type: "add", lineNo: 2, text: "second" },
      { type: "context", lineNo: 3, text: "tail" },
    ]);
  });

  it("numbers trailing context after contracting two lines", () => {
    expect(computeEditDiff("top\nfirst\nsecond\ntail", "first\nsecond", "one")).toEqual([
      { type: "context", lineNo: 1, text: "top" },
      { type: "remove", lineNo: 2, text: "first" },
      { type: "remove", lineNo: 3, text: "second" },
      { type: "add", lineNo: 2, text: "one" },
      { type: "context", lineNo: 3, text: "tail" },
    ]);
  });

  it("ends a last-line edit without a trailing separator", () => {
    expect(computeEditDiff("a\nb\nc", "c", "z", 1)).toEqual([
      { type: "separator", text: "..." },
      { type: "context", lineNo: 2, text: "b" },
      { type: "remove", lineNo: 3, text: "c" },
      { type: "add", lineNo: 3, text: "z" },
    ]);
  });

  it("separates zero-context hunks and joins them when context fills the gap", () => {
    const first = [
      { type: "remove", lineNo: 1, text: "a" },
      { type: "add", lineNo: 1, text: "x" },
    ];
    const last = [
      { type: "remove", lineNo: 3, text: "c" },
      { type: "add", lineNo: 3, text: "z" },
    ];
    expect(computeDiff("a\nb\nc", "x\nb\nz", 0)).toEqual([...first, { type: "separator", text: "..." }, ...last]);
    expect(computeDiff("a\nb\nc", "x\nb\nz", 1)).toEqual([...first, { type: "context", lineNo: 2, text: "b" }, ...last]);
  });

  it("strips shared prefix and suffix on large files while preserving line numbers", () => {
    const lines = Array.from({ length: 6_000 }, (_, i) => `line ${i + 1}`);
    const updated = [...lines];
    updated[3_000] = "changed line 3001";
    const diff = computeDiff(lines.join("\n"), updated.join("\n"), 2);
    expect(diff).toEqual([
      { type: "context", lineNo: 2999, text: "line 2999" },
      { type: "context", lineNo: 3000, text: "line 3000" },
      { type: "remove", lineNo: 3001, text: "line 3001" },
      { type: "add", lineNo: 3001, text: "changed line 3001" },
      { type: "context", lineNo: 3002, text: "line 3002" },
      { type: "context", lineNo: 3003, text: "line 3003" },
    ]);
  });

  it("falls back to a single remove/add hunk when the changed middle exceeds the cell budget", () => {
    const oldLines = ["head", ...Array.from({ length: 2_100 }, (_, i) => `old ${i}`), "tail"];
    const newLines = ["head", ...Array.from({ length: 2_100 }, (_, i) => `new ${i}`), "tail"];
    const diff = computeDiff(oldLines.join("\n"), newLines.join("\n"), 1);
    expect(diff[0]).toEqual({ type: "context", lineNo: 1, text: "head" });
    expect(diff[1]).toEqual({ type: "remove", lineNo: 2, text: "old 0" });
    expect(diff[2_100]).toEqual({ type: "remove", lineNo: 2_101, text: "old 2099" });
    expect(diff[2_101]).toEqual({ type: "add", lineNo: 2, text: "new 0" });
    expect(diff[4_200]).toEqual({ type: "add", lineNo: 2_101, text: "new 2099" });
    expect(diff[4_201]).toEqual({ type: "context", lineNo: 2_102, text: "tail" });
  });

  it("handles replacing a 130,000-line file without overflowing the call stack", () => {
    const oldContent = Array.from({ length: 130_000 }, (_, i) => `old ${i}`).join("\n");
    const diff = computeDiff(oldContent, "cleared", 1);
    expect(diff[0]).toEqual({ type: "remove", lineNo: 1, text: "old 0" });
    expect(diff[129_999]).toEqual({ type: "remove", lineNo: 130_000, text: "old 129999" });
    expect(diff[130_000]).toEqual({ type: "add", lineNo: 1, text: "cleared" });
  });
});
