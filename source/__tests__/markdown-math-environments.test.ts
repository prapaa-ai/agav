import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { renderMathInMarkdown } from "../components/markdown-math.js";
import { createStreamingMarkdown, renderMarkdown } from "../components/markdown-text.js";
import { stripAnsi } from "../utils/wrap-text.js";

const matrix = String.raw`\begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}`;

describe("LaTeX environments in replies", () => {
  it.each([
    ["matrix", "[1, 2; 3, 4]"],
    ["smallmatrix", "[1, 2; 3, 4]"],
    ["bmatrix", "[1, 2; 3, 4]"],
    ["pmatrix", "(1, 2; 3, 4)"],
    ["Bmatrix", "{1, 2; 3, 4}"],
    ["vmatrix", "|1, 2; 3, 4|"],
    ["Vmatrix", "‖1, 2; 3, 4‖"],
  ])("keeps the rows, columns and delimiters of %s", (name, expected) => {
    const tex = matrix.replaceAll("bmatrix", name);
    for (const span of [tex, `$${tex}$`, `\\(${tex}\\)`, `$$${tex}$$`, `\\[${tex}\\]`]) {
      expect(stripAnsi(renderMarkdown(`**A** = ${span}.`))).toBe(`A = ${expected}.`);
    }
  });

  it("renders multiline cells with the usual math parser and keeps scripts on the matrix", () => {
    const input = String.raw`\[
      A = \begin{pmatrix}
        \alpha & \frac{1}{2} \\
        x_i^2 & \sqrt{3} \\
      \end{pmatrix}^{-1}
    \]`;
    expect(renderMathInMarkdown(input)).toBe("A = (α, (1)/(2); xᵢ², √(3))⁻¹");
  });

  it("distinguishes alignment marks from escaped ampersands and nested environments", () => {
    const input = String.raw`$$\begin{aligned}
      A &= ${matrix} \\
      B &= \begin{pmatrix}a\&b \\ c\end{pmatrix}
    \end{aligned}$$`;
    expect(renderMathInMarkdown(input)).toBe("A = [1, 2; 3, 4]; B = (a&b; c)");
  });

  it("respects explicit delimiters and ignores optional row spacing", () => {
    const input = String.raw`\[\left(\begin{matrix}a & b \\[2pt] c & d\end{matrix}\right)\]`;
    expect(renderMathInMarkdown(input)).toBe("(a, b; c, d)");
  });

  it("keeps an unsupported environment literal, including nested matrices and row breaks", () => {
    const body = String.raw`\begin{aligned}A &= ${matrix} \\ B &= \unknown{x}\end{aligned}`;
    for (const input of [body, `\\[${body}\\]`]) {
      expect(renderMathInMarkdown(input)).toBe(input);
      expect(stripAnsi(renderMarkdown(input))).toBe(input);
    }
  });

  it("renders a matrix written as a simple array in an equation", () => {
    const input = String.raw`\begin{equation*}
      A = \left[\begin{array}{cc}1 & 2 \\ 3 & 4\end{array}\right]
    \end{equation*}`;
    expect(renderMathInMarkdown(input)).toBe("A = [1, 2; 3, 4]");
  });

  it("does not mask Markdown or math in non-math environments", () => {
    const input = String.raw`\begin{document} **Energy:** $E = mc^2$ \end{document}`;
    expect(stripAnsi(renderMarkdown(input))).toBe(String.raw`\begin{document} Energy: E = mc² \end{document}`);
  });

  it("renders piecewise definitions", () => {
    const input = String.raw`$f(x) = \begin{cases}x^2 & x \ge 0 \\ -x & x < 0\end{cases}$`;
    expect(renderMathInMarkdown(input)).toBe("f(x) = { x², x ≥ 0; -x, x < 0 }");
  });

  it("keeps determinant pipes inside a single Markdown table cell", () => {
    const table = `| Matrix | Value |\n| --- | --- |\n| $${matrix.replaceAll("bmatrix", "vmatrix")}$ | -2 |`;
    const rows = stripAnsi(renderMarkdown(table)).trim().split("\n");
    expect(rows).toContain("│ |1, 2; 3, 4| │ -2    │");
    expect(new Set(rows.map((row) => stringWidth(row))).size).toBe(1);
  });

  it.each([
    String.raw`$$\begin{matrix}a & \unknown{b}\end{matrix}$$`,
    String.raw`$\begin{pmatrix}a & b\end{matrix}$`,
    String.raw`\begin{matrix}1 & 2 \\ 3`,
    String.raw`\begin{constructor}a & b\end{constructor}`,
    String.raw`\begin{matrix}a & b \\ c\end{matrix}`,
    String.raw`\begin{matrix}a & \end{matrix}`,
    String.raw`\begin{matrix}x^& y\end{matrix}`,
    `\\${matrix}`,
    `\`${matrix}\``,
    `~~~tex\n${matrix}\n~~~`,
    `[link](https://example.com/${matrix})`,
    `\\begin{matrix}${"x".repeat(4096)}\\end{matrix}`,
  ])("leaves invalid, unsupported or protected input literal (case %#)", (input) => {
    expect(renderMathInMarkdown(input)).toBe(input);
  });

  it("does not settle the first row of a bare environment while streaming", () => {
    const preamble = "Paragraph.\n\n".repeat(200);
    const body = matrix.replace("3", "\n\n3") + "\n\nDone.\n";
    const stream = createStreamingMarkdown();
    for (let i = 1; i <= body.length; i++) {
      const text = preamble + body.slice(0, i);
      expect(stream(text)).toBe(renderMarkdown(text));
    }
    expect(stream(preamble + body)).toContain("[1, 2; 3, 4]");
  });
});
