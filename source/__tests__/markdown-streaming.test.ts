import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import chalk from "chalk";
import { Lexer } from "marked";
import { createStreamingMarkdown, renderMarkdown } from "../components/markdown-text.js";

const paragraph = (n: number) =>
  `Paragraph ${n} explains the change with **bold**, *emphasis*, \`inline code\` and a [link](https://example.com/${n}). ` +
  "It keeps going for a while so that the reply is long enough to be rendered block by block while it streams.";

// Long enough that every construct below arrives after block-wise rendering has started.
const PREAMBLE = Array.from({ length: 10 }, (_, i) => paragraph(i)).join("\n\n") + "\n\n";

const FENCE = [
  "Here is the code:",
  "```ts",
  "export function add(a: number, b: number) {",
  "",
  "  return a + b;",
  "",
  "",
  "}",
  "```",
  "And a block in a language the highlighter does not know:",
  "",
  "```mermaid",
  "graph TD",
  "",
  "  A --> B",
  "```",
  "",
  "~~~",
  "```",
  "not a fence",
  "",
  "```",
  "~~~",
].join("\n");

const DOCUMENTS: Record<string, string> = {
  "lists": "- one\n- two\n- three\n\nText.\n\n1. first\n2. second\n\n* star\n* star two\n\n- [ ] open\n- [x] done\n",
  "nested lists": "- parent\n  - child one\n  - child two\n    1. deep\n    2. deeper\n- sibling\n\n  continued paragraph\n\n  - late child\n\nAfter.\n",
  "a list that turns loose": "1. alpha\n2. beta\n\n3. gamma\n\n   more gamma\n\n4. delta\n\nTail text.\n\n- a\n- b\n\n- c\n",
  "tables": "| Name | Value |\n| :--- | ---: |\n| a | 1 |\n| **b** | `2` |\n\n| not | a table |\n\nText\n| x | y |\n| - | - |\n| 1 | 2 |\n\nEnd.\n",
  "fenced code with blank lines": FENCE + "\n\nDone.\n",
  "block quotes": "> quoted line\n> second line\n\n> another quote\n>\n> with two paragraphs\n\n> - list in quote\n> - item\nlazy continuation\n\nPlain.\n",
  "ordered starts, nested continuations and quoted blocks": "3. three\n4. four\n\n   1. x\n\n      x continued\n\n   2. y\n\n   after nested\n5. five\n\n> 3. quoted\n> 4. quoted2\n\n> ```\n> line1\n> line2\n> ```\n\nDone.\n",
  "headings": "# Title\n\nIntro.\n\n## Section\nBody right below.\n\n### Sub\n\n#### Deep\n\nSetext\n======\n\nAnother\n---\n\n---\n\nEnd.\n",
  "long paragraphs": [paragraph(20), paragraph(21) + "\n" + paragraph(22), paragraph(23)].join("\n\n") + "\n",
  "indented code and html": "Text.\n\n    indented code\n\n    still the same block\n\nBack.\n\n<details>\n<summary>More</summary>\n\nHidden *text*.\n\n</details>\n\n<!-- a\n\ncomment -->\n\nEnd.\n",
  "a fence inside a list": "- item\n\n  ```js\n  const a = 1;\n\n  const b = 2;\n  ```\n\n- next\n\nAfter\n\n- open\n  ```\n  never closed\n\nParagraph.\n",
  "reference links": "See [the docs][docs] and [other].\n\nMore text.\n\n[docs]: https://example.com/docs\n\nAnd [docs] again.\n\n> [other]: https://example.com/other\n\nEnd.\n",
  "math": "Inline $x^2$ and a price of $5.\n\n$$\n\\alpha + \\beta\n\n$$\n\nUse `$HOME` here.\n\n\\[ a \\le b \\]\n\nEnd.\n",
  "inline math and prose dollars": "Inline $x^2$ and \\(a + b\\) stay inline.\n\nSet $HOME first; the plan costs $5.\n\nA dangling $ stays literal.\n\nNext block.\n",
  "inline math after an unclosed fence in a list": "- open\n  ```\n  never closed\n\nParagraph.\n\nInline $x^2$ and \\(a + b\\) here.\n",
  "entities and code dollars": "Prose uses &mdash; here, while `&copy;` and `$HOME` stay literal.\n\n```sh\necho $HOME\necho ${USER}\n```\n\nEnd.\n",
  "windows line endings": "One.\r\n\r\n- a\r\n- b\r\n\r\nTwo.\r\n",
  "escapes and stray markers": "A \\*literal\\* star and a stray ` backtick.\n\nSecond `one closes` here * and here *.\n\n2\n\n2. not the same list\n\n-\n\n- x\n",
};

/** Odd-sized steps: 1, 2, 3, ... 13 characters, repeating. */
const odd = (i: number) => 1 + (i % 13);
const STEPS: Array<[string, (i: number) => number]> = [
  ["3 characters", () => 3],
  ["odd sizes", odd],
  ["20 characters", () => 20],
];

/** Every prefix a stream of `text` shows when it arrives in the given step sizes. */
function prefixes(text: string, step: (i: number) => number): string[] {
  const out: string[] = [];
  for (let end = 0, i = 0; end < text.length; i++) {
    end = Math.min(text.length, end + step(i));
    out.push(text.slice(0, end));
  }
  return out;
}

// Compare the styled output, not just the text.
const chalkLevel = chalk.level;
beforeAll(() => { chalk.level = 3; });
afterAll(() => { chalk.level = chalkLevel; });
afterEach(() => vi.restoreAllMocks());

describe("streaming Markdown rendering", () => {
  for (const [name, body] of Object.entries(DOCUMENTS)) {
    it.each(STEPS)(`matches the one-shot render of ${name} at every step of %s`, (_label, step) => {
      const render = createStreamingMarkdown();
      for (const prefix of prefixes(PREAMBLE + body + "\n" + paragraph(99), step)) {
        expect(render(prefix)).toBe(renderMarkdown(prefix));
      }
    });
  }

  it("matches the one-shot render of all documents streamed as one reply", () => {
    const text = PREAMBLE + Object.entries(DOCUMENTS)
      .filter(([name]) => !["reference links", "math", "windows line endings"].includes(name))
      .map(([, body]) => body).join("\n");
    const render = createStreamingMarkdown();
    let last = "";
    for (const prefix of prefixes(text, odd)) last = render(prefix);
    expect(last).toBe(renderMarkdown(text));
  });

  it("renders a new reply from scratch", () => {
    const render = createStreamingMarkdown();
    const first = PREAMBLE + DOCUMENTS["lists"];
    const second = PREAMBLE.replace("Paragraph 0", "Paragraph zero") + DOCUMENTS["tables"];
    for (const prefix of prefixes(first, () => 50)) render(prefix);
    for (const prefix of prefixes(second, () => 50)) expect(render(prefix)).toBe(renderMarkdown(prefix));
  });

  it("never renders a piece that starts inside an open code fence", () => {
    const code = Array.from({ length: 40 }, (_, i) => (i % 4 === 3 ? "" : `const line${i} = ${i};`)).join("\n");
    const text = PREAMBLE + "```ts\n" + code + "\n```\n\nAfter the fence.\n";
    const lexed = vi.spyOn(Lexer, "lex");
    const render = createStreamingMarkdown();
    for (const prefix of prefixes(text, () => 9)) render(prefix);
    const inputs = lexed.mock.calls.map(([source]) => source).filter((source) => /const line\d+ = /.test(source));
    expect(inputs.length).toBeGreaterThan(50);
    for (const source of inputs) expect(source).toMatch(/^(Paragraph|```ts\n)/);
    for (const source of inputs) expect(source.indexOf("```ts\n")).toBeLessThan(source.indexOf("const line"));
  });

  it("does work that stays flat as the reply grows", () => {
    const section = (n: number) =>
      `## Step ${n}\n\n${paragraph(n)}\n\n- first point of ${n}\n- second point\n\n\`\`\`ts\nconst value${n} = ${n};\n\nconsole.log(value${n});\n\`\`\`\n\n`;
    const text = "Set $HOME first; the plan costs $5. Inline code uses `$PATH`.\n\n```sh\necho $HOME\n```\n\n" +
      Array.from({ length: 40 }, (_, i) => section(i)).join("");
    expect(text.length).toBeGreaterThan(12_500);
    const steps = prefixes(text, () => 20);

    // Characters handed to the Markdown lexer at each step.
    const lexed = vi.spyOn(Lexer, "lex");
    const work = (render: (text: string) => string, prefix: string) => {
      lexed.mockClear();
      render(prefix);
      return lexed.mock.calls.reduce((sum, [source]) => sum + source.length, 0);
    };
    const render = createStreamingMarkdown();
    const perStep = steps.map((prefix) => work(render, prefix));
    const mean = (from: number, to: number) => {
      const part = perStep.slice(Math.floor(steps.length * from), Math.floor(steps.length * to));
      return part.reduce((sum, n) => sum + n, 0) / part.length;
    };

    expect(mean(0.75, 1)).toBeLessThan(mean(0.25, 0.5) * 1.2);
    expect(mean(0.75, 1)).toBeLessThan(600);
    expect(Math.max(...perStep.slice(steps.length / 4))).toBeLessThan(2500);

    // Rendering the whole text lexes every prefix in full instead.
    const late = steps[steps.length - 2]!;
    expect(work(renderMarkdown, late)).toBe(late.length);
    const total = perStep.reduce((sum, n) => sum + n, 0);
    const wholeTotal = steps.reduce((sum, prefix) => sum + prefix.length, 0);
    expect(total).toBeLessThan(wholeTotal / 10);
  });

  it("renders short replies through the cached whole-text path", () => {
    const text = (paragraph(1) + "\n\n" + DOCUMENTS["lists"] + "\n" + DOCUMENTS["tables"]).slice(0, 1500);
    const lexed = vi.spyOn(Lexer, "lex");
    const render = createStreamingMarkdown();
    const steps = prefixes(text, () => 25);
    for (const prefix of steps) expect(render(prefix)).toBe(renderMarkdown(prefix));
    // One lex of the full prefix per step; the comparison above is a cache hit.
    expect(lexed.mock.calls.map(([source]) => source)).toEqual(steps);
  });
});
