import { describe, it, expect } from "vitest";

import { computeDiff, computeEditDiff, MAX_LCS_CELLS, replaceAllMatches } from "../utils/diff.js";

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
  it("edits the first line without a leading separator", () => {
    expect(computeEditDiff("first\nsecond", "first", "one")).toEqual([
      { type: "remove", lineNo: 1, text: "first" },
      { type: "add", lineNo: 1, text: "one" },
      { type: "context", lineNo: 2, text: "second" },
    ]);
  });

  it("reports a first-line computeDiff change without leading context", () => {
    expect(computeDiff("first\nsecond", "one\nsecond", 1)).toEqual([
      { type: "remove", lineNo: 1, text: "first" },
      { type: "add", lineNo: 1, text: "one" },
      { type: "context", lineNo: 2, text: "second" },
    ]);
  });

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
});

describe("large file diff optimization", () => {
  it("strips shared prefix and suffix on large files and preserves full-file line numbers", () => {
    const total = 10_000;
    const oldLines = Array.from({ length: total }, (_, i) => `line ${i + 1}`);
    const newLines = [...oldLines];
    newLines.splice(4_999, 1, "edited line A", "edited line B");

    const diff = computeDiff(oldLines.join("\n"), newLines.join("\n"));
    expect(diff).toEqual([
      { type: "context", lineNo: 4_997, text: "line 4997" },
      { type: "context", lineNo: 4_998, text: "line 4998" },
      { type: "context", lineNo: 4_999, text: "line 4999" },
      { type: "remove", lineNo: 5_000, text: "line 5000" },
      { type: "add", lineNo: 5_000, text: "edited line A" },
      { type: "add", lineNo: 5_001, text: "edited line B" },
      { type: "context", lineNo: 5_002, text: "line 5001" },
      { type: "context", lineNo: 5_003, text: "line 5002" },
      { type: "context", lineNo: 5_004, text: "line 5003" },
    ]);
  });

  it("handles multiple separated hunks inside a stripped middle with accurate line numbers", () => {
    const prefix = Array.from({ length: 5_000 }, (_, i) => `pre ${i + 1}`);
    const suffix = Array.from({ length: 5_000 }, (_, i) => `suf ${i + 1}`);
    const oldMid = Array.from({ length: 20 }, (_, i) => `mid ${i + 1}`);
    const newMid = [...oldMid];
    newMid[0] = "mid 1 changed";
    newMid[19] = "mid 20 changed";

    const diff = computeDiff(
      [...prefix, ...oldMid, ...suffix].join("\n"),
      [...prefix, ...newMid, ...suffix].join("\n"),
      1,
    );

    expect(diff).toEqual([
      { type: "context", lineNo: 5_000, text: "pre 5000" },
      { type: "remove", lineNo: 5_001, text: "mid 1" },
      { type: "add", lineNo: 5_001, text: "mid 1 changed" },
      { type: "context", lineNo: 5_002, text: "mid 2" },
      { type: "separator", text: "..." },
      { type: "context", lineNo: 5_019, text: "mid 19" },
      { type: "remove", lineNo: 5_020, text: "mid 20" },
      { type: "add", lineNo: 5_020, text: "mid 20 changed" },
      { type: "context", lineNo: 5_021, text: "suf 1" },
    ]);
  });

  it("numbers a pure insertion or deletion at either end of a large file", () => {
    // One side of the stripped middle is empty, so no LCS runs; zero context
    // leaves only the changed line, whose number must still be full-file.
    const lines = Array.from({ length: 10_000 }, (_, i) => `line ${i + 1}`);
    const text = lines.join("\n");
    expect(computeDiff(text, ["header", ...lines].join("\n"), 0)).toEqual([
      { type: "add", lineNo: 1, text: "header" },
    ]);
    expect(computeDiff(text, lines.slice(1).join("\n"), 0)).toEqual([
      { type: "remove", lineNo: 1, text: "line 1" },
    ]);
    expect(computeDiff(text, [...lines, "footer"].join("\n"), 0)).toEqual([
      { type: "add", lineNo: 10_001, text: "footer" },
    ]);
    expect(computeDiff(text, lines.slice(0, -1).join("\n"), 0)).toEqual([
      { type: "remove", lineNo: 10_000, text: "line 10000" },
    ]);
  });

  it("falls back to a single remove/add hunk with normal context when middle exceeds cell budget", () => {
    const midCount = Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 100;
    const prefix = ["p1", "p2", "p3", "p4", "p5"];
    const suffix = ["s1", "s2", "s3", "s4", "s5"];
    const oldMid = Array.from({ length: midCount }, (_, i) => (i === 100 ? "shared mid" : `old ${i + 1}`));
    const newMid = Array.from({ length: midCount }, (_, i) => (i === 100 ? "shared mid" : `new ${i + 1}`));

    const diff = computeDiff(
      [...prefix, ...oldMid, ...suffix].join("\n"),
      [...prefix, ...newMid, ...suffix].join("\n"),
      2,
    );

    expect(diff.slice(0, 2)).toEqual([
      { type: "context", lineNo: 4, text: "p4" },
      { type: "context", lineNo: 5, text: "p5" },
    ]);
    const removes = diff.filter((line) => line.type === "remove");
    const adds = diff.filter((line) => line.type === "add");
    expect(removes).toHaveLength(midCount);
    expect(adds).toHaveLength(midCount);
    expect(removes[0]).toEqual({ type: "remove", lineNo: 6, text: "old 1" });
    expect(adds[0]).toEqual({ type: "add", lineNo: 6, text: "new 1" });
    expect(diff.some((line) => line.type === "separator")).toBe(false);
    expect(diff.slice(-2)).toEqual([
      { type: "context", lineNo: prefix.length + midCount + 1, text: "s1" },
      { type: "context", lineNo: prefix.length + midCount + 2, text: "s2" },
    ]);
  });
});

describe("repeated lines in a small edit", () => {
  // Shared `}` and blank lines can be matched in more than one way. The diff marks
  // the block that was actually added or removed, not a copy shifted by one line.
  const file = [
    'import { readFile } from "node:fs/promises";', "",
    "export function parse(text: string) {", "  return JSON.parse(text);", "}", "",
    "export function validate(value: unknown) {", "  return value !== null;", "}", "",
    "export function format(value: unknown) {", "  return JSON.stringify(value);", "}", "",
  ];
  const show = (lines: ReturnType<typeof computeDiff>) => lines.map((line) => line.type === "separator"
    ? "..."
    : `${line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}${line.lineNo} ${line.text}`);

  it("removes a whole function between two others", () => {
    const edited = [...file.slice(0, 6), ...file.slice(10)];
    expect(show(computeDiff(file.join("\n"), edited.join("\n")))).toEqual([
      " 4   return JSON.parse(text);",
      " 5 }",
      " 6 ",
      "-7 export function validate(value: unknown) {",
      "-8   return value !== null;",
      "-9 }",
      "-10 ",
      " 7 export function format(value: unknown) {",
      " 8   return JSON.stringify(value);",
      " 9 }",
    ]);
  });

  it("adds a whole function between two others", () => {
    const added = ["export function clone(value: unknown) {", "  return structuredClone(value);", "}", ""];
    const edited = [...file.slice(0, 10), ...added, ...file.slice(10)];
    expect(show(computeDiff(file.join("\n"), edited.join("\n")))).toEqual([
      " 8   return value !== null;",
      " 9 }",
      " 10 ",
      "+11 export function clone(value: unknown) {",
      "+12   return structuredClone(value);",
      "+13 }",
      "+14 ",
      " 15 export function format(value: unknown) {",
      " 16   return JSON.stringify(value);",
      " 17 }",
    ]);
  });

  it("removes the last function", () => {
    expect(show(computeDiff(file.join("\n"), file.slice(0, 10).join("\n")))).toEqual([
      " 8   return value !== null;",
      " 9 }",
      " 10 ",
      "-11 export function format(value: unknown) {",
      "-12   return JSON.stringify(value);",
      "-13 }",
      "-14 ",
    ]);
  });
});

describe("replaceAllMatches", () => {
  it("replaces every match and leaves the text alone when there is nothing to search for", () => {
    expect(replaceAllMatches("a-b-a", "a", "$&")).toBe("$&-b-$&");
    expect(replaceAllMatches("a-b-a", "", "x")).toBe("a-b-a");
  });
});
