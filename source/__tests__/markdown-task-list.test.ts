import { describe, it, expect } from "vitest";

const { renderMarkdown } = await import("../components/markdown-text.js");

const ESC = String.fromCharCode(27);
const plain = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const lines = (md: string) => plain(renderMarkdown(md)).split("\n").map((l) => l.trim()).filter(Boolean);

describe("renderMarkdown task lists", () => {
  it("draws one marker per bulleted task item", () => {
    expect(lines("- [x] done\n- [ ] todo")).toEqual(["• [✓] done", "• [ ] todo"]);
  });

  it("draws one marker per ordered task item", () => {
    expect(lines("1. [x] first\n2. [ ] second")).toEqual(["1. [✓] first", "2. [ ] second"]);
  });

  it("draws one marker per nested task item", () => {
    expect(lines("- [ ] parent\n  - [x] child")).toEqual(["• [ ] parent", "• [✓] child"]);
  });

  it("draws one marker per item of a loose task list", () => {
    expect(lines("- [x] one\n\n- [ ] two")).toEqual(["• [✓] one", "• [ ] two"]);
  });

  it("leaves ordinary list items unchanged", () => {
    expect(lines("- plain\n- **bold** item")).toEqual(["• plain", "• bold item"]);
  });
});
