import chalk from "chalk";
import { expect, it } from "vitest";
import { renderMarkdown } from "../components/markdown-text.js";

it.each([0, 1] as const)("preserves code span punctuation at color level %i", (level) => {
  const original = chalk.level;
  try {
    chalk.level = level;
    // Different inputs keep the two cases independent of the rendering cache.
    const result = renderMarkdown(`Case ${level}: *evaluate* \`a*b*c\` and \`\`x\`y\`z\`\`.`);
    expect(result).toContain(chalk.italic("evaluate"));
    expect(result.replace(/\x1b\[[0-9;]*m/g, "")).toBe(`Case ${level}: evaluate a*b*c and x\`y\`z.`);
  } finally {
    chalk.level = original;
  }
});

it.each([
  ["tight list item", "- run `a*b*c`\n- next", "• run a*b*c"],
  ["ordered list item", "1. run `a*b*c`\n2. next", "1. run a*b*c"],
  ["nested list item", "- nested\n  - inner `a*b*c`", "• inner a*b*c"],
  ["loose list item", "- loose `a*b*c`\n\n- next", "• loose a*b*c"],
  ["blockquote", "> quote `a*b*c`", "quote a*b*c"],
  ["table cell", "| col |\n| --- |\n| `a*b*c` |", "│ a*b*c │"],
])("preserves code span punctuation in %s", (_context, markdown, expected) => {
  expect(renderMarkdown(markdown).replace(/\x1b\[[0-9;]*m/g, "")).toContain(expected);
});
