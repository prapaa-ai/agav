import { describe, it, expect } from "vitest";
import chalk from "chalk";

const { renderMarkdown } = await import("../components/markdown-text.js");

const ESC = String.fromCharCode(27);
const plain = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const lines = (md: string) => plain(renderMarkdown(md)).split("\n").map((l) => l.trim()).filter(Boolean);

describe("renderMarkdown deep headings", () => {
  it("renders level 4-6 headings without their # markers", () => {
    expect(lines("#### Deep heading\n\n##### Notes\n\n###### Fine print")).toEqual(["Deep heading", "Notes", "Fine print"]);
  });

  it("still renders level 1-3 headings without markers", () => {
    expect(lines("# One\n\n## Two\n\n### Three")).toEqual(["One", "Two", "Three"]);
  });

  it("keeps inline styling inside a deep heading", () => {
    expect(lines("#### Using `npm test` here")).toEqual(["Using npm test here"]);
  });

  it("leaves # characters in code fences, inline code and prose alone", () => {
    expect(lines("```sh\n#### not a heading\n```")).toContain("#### not a heading");
    expect(lines("Use `####` for level four")).toEqual(["Use #### for level four"]);
    expect(lines("Issue #4 and C# are fine")).toEqual(["Issue #4 and C# are fine"]);
    expect(lines("####no space")).toEqual(["####no space"]);
  });

  it("styles deep headings in bold, apart from the cyan of level 1-3", () => {
    const prev = chalk.level;
    chalk.level = 1;
    try {
      const deep = renderMarkdown("#### Deep");
      const top = renderMarkdown("### Top");
      expect(deep).toContain(chalk.bold("Deep"));
      expect(deep).not.toContain(chalk.bold.cyan("Deep"));
      expect(top).toContain(chalk.bold.cyan("Top"));
    } finally {
      chalk.level = prev;
    }
  });
});
