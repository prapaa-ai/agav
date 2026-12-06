import { afterEach, describe, expect, it } from "vitest";
import stringWidth from "string-width";

const { renderMarkdown } = await import("../components/markdown-text.js");

const ESC = String.fromCharCode(27);
const plain = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const originalColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");

function setColumns(columns: number | undefined) {
  Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true, writable: true });
}

afterEach(() => {
  if (originalColumns) Object.defineProperty(process.stdout, "columns", originalColumns);
  else delete (process.stdout as { columns?: number }).columns;
});

describe("renderMarkdown horizontal rules", () => {
  it("draws one divider line that fits the width left after the message indent", () => {
    for (const columns of [30, 60, 120]) {
      setColumns(columns);
      const rule = plain(renderMarkdown(`above ${columns}\n\n---\n\nbelow`)).split("\n").filter((l) => l.includes("─"));
      expect(rule, `columns=${columns}`).toHaveLength(1);
      expect(stringWidth(rule[0]!)).toBeLessThanOrEqual(columns - 2);
      expect(rule[0]).toMatch(/^─+$/);
    }
  });

  it("keeps a rule inside a blockquote or list item within the message width", () => {
    setColumns(60);
    for (const md of ["> quote\n>\n> ---", "- item\n\n  ---", "> > nested\n> >\n> > ---"]) {
      const rule = plain(renderMarkdown(md)).split("\n").filter((l) => l.includes("─"));
      expect(rule, md).toHaveLength(1);
      expect(stringWidth(rule[0]!), md).toBeLessThanOrEqual(60 - 4);
    }
  });

  it("uses the 80-column fallback when the terminal width is unknown", () => {
    setColumns(undefined);
    const rule = plain(renderMarkdown("above unknown\n\n***\n\nbelow")).split("\n").filter((l) => l.includes("─"));
    expect(rule).toHaveLength(1);
    expect(stringWidth(rule[0]!)).toBe(80);
  });

  it("keeps the text around the rule", () => {
    setColumns(50);
    const text = plain(renderMarkdown("before rule\n\n___\n\nafter rule"));
    expect(text.indexOf("before rule")).toBeLessThan(text.indexOf("─"));
    expect(text.indexOf("─")).toBeLessThan(text.indexOf("after rule"));
  });

  it("leaves tables as they were", () => {
    setColumns(60);
    const text = plain(renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |"));
    expect(text).toContain("│");
    expect(text).not.toMatch(/^─+$/m);
  });
});
