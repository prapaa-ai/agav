import { describe, expect, it } from "vitest";

const { renderMarkdown } = await import("../components/markdown-text.js");

const ESC = String.fromCharCode(27);
const plain = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
/** Leading spaces of each non-blank rendered line. */
const indents = (md: string) =>
  plain(renderMarkdown(md))
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => l.length - l.trimStart().length);

describe("renderMarkdown blockquotes", () => {
  it("indents every item of a quoted list the same", () => {
    const [first, second] = indents("> 3. quoted\n> 4. quoted2");
    expect(second).toBe(first);
    expect(plain(renderMarkdown("> 3. quoted\n> 4. quoted2"))).toMatch(/3\. quoted[\s\S]*4\. quoted2/);
    const [a, b] = indents("> - a\n> - b");
    expect(b).toBe(a);
  });

  it("keeps every line of a quoted code block at the same indent", () => {
    const [line1, line2] = indents("> ```\n> line1\n> line2\n> ```");
    expect(line2).toBe(line1);
  });

  it("keeps a quoted list indented under a quoted paragraph, as outside a quote", () => {
    const quoted = indents("> intro\n>\n> - a\n> - b");
    const unquoted = indents("intro\n\n- a\n- b");
    expect(quoted[1]! - quoted[0]!).toBe(unquoted[1]! - unquoted[0]!);
    expect(quoted[2]).toBe(quoted[1]);
  });

  it("leaves a plain quote's lines aligned", () => {
    const [first, second] = indents("> just a quote\n> second line");
    expect(second).toBe(first);
  });
});
