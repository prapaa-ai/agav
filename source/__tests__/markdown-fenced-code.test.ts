import chalk from "chalk";
import { expect, it } from "vitest";
import { renderMarkdown } from "../components/markdown-text.js";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

it.each([0, 1] as const)("preserves literal punctuation in fenced code at color level %i", (level) => {
  const original = chalk.level;
  try {
    chalk.level = level;
    const result = plain(
      renderMarkdown(`Case ${level}:\n\n\`\`\`text\n**bold** *em* \`tick\`\n* item\n    indented\n\`\`\`\n`),
    );
    expect(result).toContain("**bold** *em* `tick`");
    expect(result).toContain("* item");
    expect(result).not.toContain("• item");
    expect(result).toContain("    indented");
  } finally {
    chalk.level = original;
  }
});

it("still formats prose around a fenced block", () => {
  const result = renderMarkdown("*hi*\n\n```text\n*x*\n```\n\n**b**");
  expect(result).toContain(chalk.italic("hi"));
  expect(result).toContain(chalk.bold("b"));
});
