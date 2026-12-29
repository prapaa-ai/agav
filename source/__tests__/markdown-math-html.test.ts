import { marked } from "marked";
import stringWidth from "string-width";
import { expect, it } from "vitest";
import { prepareMathForHtml } from "../components/markdown-math-html.js";

// Simulate a monospace browser font with fractional CSS pixel advances.
const cell = 8.25;
const html = (content: string, width: number) => marked.parse(
  prepareMathForHtml(content, { width, measure: text => cell * stringWidth(text) }),
  { async: false, breaks: true, gfm: true },
);

it("sizes desktop borders by the rendered advance, not code points", () => {
  const formula = String.raw`$$\boxed{\hat{x}}$$`;
  expect(html(formula, 5 * cell)).toContain("┌───┐<br>│\u00a0x̂\u00a0│<br>└───┘");
  expect(html(formula, 5 * cell - 1)).not.toContain("<br>");
});

it("preserves wide and accented matrix cell alignment through Markdown", () => {
  const formula = String.raw`$$\begin{bmatrix}界&1\\\vec{x}&2\end{bmatrix}$$`;
  const wide = html(formula, 9 * cell);
  expect(wide).toContain("⎡\u00a0界\u00a0\u00a01\u00a0⎤<br>⎣\u00a0\u00a0x⃗\u00a0\u00a02\u00a0⎦");
  expect(html(formula, 8 * cell)).not.toContain("<br>");
});

it("keeps math compact and escaped before the desktop container is measured", () => {
  expect(prepareMathForHtml(String.raw`$$\boxed{a < b}$$`)).toBe("&#91;a &#60; b&#93;");
});
