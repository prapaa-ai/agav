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
