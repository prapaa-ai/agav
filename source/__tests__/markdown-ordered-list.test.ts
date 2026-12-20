import { describe, it, expect } from "vitest";

const { renderMarkdown } = await import("../components/markdown-text.js");

const ESC = String.fromCharCode(27);
const plain = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const lines = (md: string) => plain(renderMarkdown(md)).split("\n").map((l) => l.trim()).filter(Boolean);

describe("renderMarkdown ordered lists", () => {
  it("numbers from the list's start number", () => {
    expect(lines("3. three\n4. four")).toEqual(["3. three", "4. four"]);
    expect(lines("0. zero\n1. one")).toEqual(["0. zero", "1. one"]);
    expect(lines("9. nine\n10. ten")).toEqual(["9. nine", "10. ten"]);
  });

  it("does not count a nested list's items in the parent's numbering", () => {
    expect(lines("1. one\n   1. nested\n   2. nested2\n2. two")).toEqual([
      "1. one",
      "1. nested",
      "2. nested2",
      "2. two",
    ]);
    expect(lines("1. a\n   - sub\n   - sub2\n2. b")).toEqual(["1. a", "• sub", "• sub2", "2. b"]);
  });

  it("keeps numbering lists that start at 1", () => {
    expect(lines("1. a\n2. b\n3. c")).toEqual(["1. a", "2. b", "3. c"]);
  });

  it("indents an item's continuation under its text", () => {
    const out = plain(renderMarkdown("1. item\n\n   continued para\n2. next")).split("\n");
    const item = out.find((l) => l.includes("1. item"))!;
    const cont = out.find((l) => l.includes("continued para"))!;
    expect(cont.indexOf("continued")).toBe(item.indexOf("item"));
  });

  it("realigns an item's paragraph that follows its nested list", () => {
    const column = (md: string, text: string) => {
      const line = plain(renderMarkdown(md)).split("\n").find((l) => l.includes(text))!;
      return line.indexOf(text);
    };
    const afterBullets = "9. nine\n10. ten\n\n    - sub\n\n    after sub para\n11. eleven";
    expect(column(afterBullets, "after sub para")).toBe(column(afterBullets, "ten"));
    const afterNumbered = "1. one\n\n   1. x\n   2. y\n\n   after nested para\n2. two";
    expect(column(afterNumbered, "after nested para")).toBe(column(afterNumbered, "one"));
    // The nested list itself keeps its own indent.
    expect(column(afterNumbered, "1. x")).toBeGreaterThan(column(afterNumbered, "one"));
  });

  it("keeps a nested item's continuation under its text", () => {
    const column = (md: string, text: string) => {
      const line = plain(renderMarkdown(md)).split("\n").find((l) => l.includes(text))!;
      return line.indexOf(text);
    };
    const ordered = "1. one\n\n   1. x\n\n      x continued\n\n   2. y\n2. two";
    expect(column(ordered, "x continued")).toBe(column(ordered, "1. x") + 3);
    const twoDigits = "1. one\n\n   9. nine\n   10. ten\n\n       ten continued\n2. two";
    expect(column(twoDigits, "ten continued")).toBe(column(twoDigits, "10. ten") + 4);
    const bulleted = "- a\n\n  - x\n\n    x continued\n\n  - y\n- b";
    expect(column(bulleted, "x continued")).toBe(column(bulleted, "• x") + 2);
    // Three levels: each continuation sits under its own item, and text after
    // the innermost list returns to its parent's column.
    const deep = "- a\n  - b\n\n    b cont\n\n    - c\n\n      c cont\n\n    b cont2\n- d";
    expect(column(deep, "b cont")).toBe(column(deep, "• b") + 2);
    expect(column(deep, "c cont")).toBe(column(deep, "• c") + 2);
    expect(column(deep, "b cont2")).toBe(column(deep, "• b") + 2);
  });

  it("keeps a code block after a nested list at the item's code indent", () => {
    const codeColumn = (md: string) => plain(renderMarkdown(md)).split("\n").find((l) => l.includes("code"))!.indexOf("code");
    expect(codeColumn("1. a\n\n   - x\n\n   ```\n   code\n   ```\n2. b")).toBe(
      codeColumn("1. a\n\n   ```\n   code\n   ```\n2. b"),
    );
  });

  it("leaves bulleted lists with nested ordered lists numbered from 1", () => {
    expect(lines("- bullet\n  1. inner\n  2. inner2\n- b2")).toEqual(["• bullet", "1. inner", "2. inner2", "• b2"]);
  });

  it("indents nested ordered lists like nested bulleted lists", () => {
    const indents = (md: string) =>
      plain(renderMarkdown(md))
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => l.length - l.trimStart().length);
    expect(indents("1. a\n   1. x\n      1. deep\n      2. deep2\n   2. y\n2. b")).toEqual(
      indents("- a\n  - x\n    - deep\n    - deep2\n  - y\n- b"),
    );
  });
});
