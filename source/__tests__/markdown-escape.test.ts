import { afterAll, beforeAll, describe, it, expect } from "vitest";
import chalk from "chalk";

const { renderMarkdown } = await import("../components/markdown-text.js");

const ESC = String.fromCharCode(27);
const plain = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const ITALIC = `${ESC}[3m`;
const BOLD = `${ESC}[1m`;

describe("renderMarkdown backslash escapes", () => {
  const prev = chalk.level;
  beforeAll(() => {
    chalk.level = 1;
  });
  afterAll(() => {
    chalk.level = prev;
  });

  it("keeps escaped asterisks as literal text", () => {
    const out = renderMarkdown("a \\*not italic\\* b");
    expect(plain(out)).toBe("a *not italic* b");
    expect(out).not.toContain(ITALIC);
  });

  it("keeps escaped double asterisks as literal text", () => {
    const out = renderMarkdown("\\*\\*not bold\\*\\*");
    expect(plain(out)).toBe("**not bold**");
    expect(out).not.toContain(BOLD);
  });

  it("keeps escaped backticks as literal text", () => {
    expect(plain(renderMarkdown("use \\`ticks\\` here"))).toBe("use `ticks` here");
  });

  it("keeps escaped asterisks in list items and blockquotes", () => {
    expect(plain(renderMarkdown("- \\*item\\*")).trim()).toBe("• *item*");
    expect(plain(renderMarkdown("> \\*quoted\\*")).trim()).toBe("*quoted*");
  });

  it("still renders unescaped emphasis", () => {
    const out = renderMarkdown("*real italic*");
    expect(plain(out)).toBe("real italic");
    expect(out).toContain(ITALIC);
  });
});
