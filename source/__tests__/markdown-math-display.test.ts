import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { renderMathInMarkdown } from "../components/markdown-math.js";
import { createStreamingMarkdown, renderMarkdown } from "../components/markdown-text.js";
import { stripAnsi } from "../utils/wrap-text.js";

const plain = (text: string) => stripAnsi(renderMarkdown(text));
const attention = String.raw`\[
\boxed{
\text{Attention}(Q,K,V)=
\text{Softmax}\left(\frac{QK^T}{\sqrt{d_k}}+M\right)V
}
\]`;
const keys = String.raw`\begin{bmatrix}
2 & 0 & 0 \\
0 & 2 & 0 \\
0 & 0 & 2 \\
0 & 0 & 0
\end{bmatrix}`;

describe("display math in attention examples", () => {
  it("renders the multiline boxed formula without exposing TeX or source line breaks", () => {
    const lines = plain(attention).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^┌─+┐$/);
    expect(lines[1]).toContain("Attention(Q,K,V)= Softmax((QKᵀ)/(√(dₖ))+M)V");
    expect(lines[2]).toMatch(/^└─+┘$/);
    expect(new Set(lines.map(line => stringWidth(line))).size).toBe(1);
  });

  it("supports transpose notation without changing a standalone top symbol", () => {
    expect(plain(String.raw`$K^T, K^{T}, QK^{\mathsf{T}}, K^\top, \top$`)).toBe("Kᵀ, Kᵀ, QKᵀ, Kᵀ, ⊤");
  });

  it("keeps boxed inline math on one line and rejects incomplete or unsupported groups", () => {
    expect(plain(String.raw`**Result:** $\boxed{x^2}$`)).toBe("Result: [x²]");
    for (const input of [String.raw`$\boxed{x$`, String.raw`$\boxed{\unknown{x}}$`, String.raw`$\boxed{}$`, "`$\\boxed{x}$`"]) {
      expect(renderMathInMarkdown(input)).toBe(input);
    }
  });

  it("shows all four rows of K transpose, including in a long streamed reply", () => {
    const input = `\\[\nK^T=\n${keys}\n\\]`;
    expect(plain(input).split("\n")).toEqual([
      "    ⎡ 2  0  0 ⎤",
      "Kᵀ= ⎢ 0  2  0 ⎥",
      "    ⎢ 0  0  2 ⎥",
      "    ⎣ 0  0  0 ⎦",
    ]);
    const preamble = "Paragraph.\n\n".repeat(200);
    const stream = createStreamingMarkdown();
    stream(preamble + input.slice(0, -2));
    expect(stream(preamble + input)).toBe(renderMarkdown(preamble + input));
  });

  it("keeps differently sized factors side by side and aligns columns by visible width", () => {
    const input = String.raw`$$
QK^T =
\begin{bmatrix}
0 & 0 & 0 & 0 \\
-12 & 0 & 0 & 0 \\
0 & 2 & 0 & 0
\end{bmatrix}
${keys}
$$`;
    const rows = plain(input).split("\n");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toContain("⎡   0  0  0  0 ⎤ ⎡ 2  0  0 ⎤");
    expect(rows[1]).toContain("QKᵀ = ⎢ -12  0  0  0 ⎥ ⎢ 0  2  0 ⎥");
    expect(rows[2]).toContain("⎣   0  2  0  0 ⎦ ⎢ 0  0  2 ⎥");
    expect(rows[3]).toContain("⎣ 0  0  0 ⎦");
    expect(new Set(rows.map(line => stringWidth(line))).size).toBe(1);
  });

  it("budgets and pads each factor using its widest row", () => {
    const input = String.raw`$$\begin{bmatrix}x\\y\end{bmatrix}+z$$`;
    // A fallback font can give individual bracket glyphs different advances.
    const measure = (text: string) => stringWidth(text) + (text.includes("⎣") ? 1 : 0);
    expect(renderMathInMarkdown(input, undefined, { width: 8, measure })).toBe("⎡ x ⎤ +z\n⎣ y ⎦");
    expect(renderMathInMarkdown(input, undefined, { width: 7, measure })).toBe("[x; y]+z");
  });

  it("reserves multiline layout for standalone displays that fit", () => {
    const small = String.raw`\begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}`;
    expect(plain(`Before $$${small}$$ after`)).toBe("Before [1, 2; 3, 4] after");
    const table = `| A | B |\n| --- | --- |\n| $$${small}$$ | $\\boxed{x}$ |`;
    expect(plain(table)).toContain("│ [1, 2; 3, 4] │ [x] │");
    const input = `$$K^T = ${small}$$`;
    const original = process.stdout.columns;
    try {
      process.stdout.columns = 12;
      expect(plain(input)).toBe("Kᵀ = [1, 2; 3, 4]");
      process.stdout.columns = 18;
      expect(plain(`$$${small} ${small}$$`)).toBe("[1, 2; 3, 4] [1, 2; 3, 4]");
      process.stdout.columns = 80;
      expect(plain(`  ${input}`)).toBe(plain(input));
      expect(plain(input)).toBe("Kᵀ = ⎡ 1  2 ⎤\n     ⎣ 3  4 ⎦");
    } finally {
      process.stdout.columns = original;
    }
  });
});
