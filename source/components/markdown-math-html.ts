import { renderMathInMarkdown } from "./markdown-math.js";

// Encode ASCII punctuation so marked treats math as text, even pipes in table cells.
function protectMath(rendered: string): string {
  const escaped = rendered.replace(/[!-/:-@\[-`{-~]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return rendered.includes("\n") ? escaped.replaceAll(" ", "\u00a0") : escaped;
}

/** Convert browser font advances in CSS pixels to the parser's whole padding cells. */
export function prepareMathForHtml(content: string, pixels?: { width: number; measure: (text: string) => number }): string {
  const cell = pixels?.measure("\u00a0") ?? 0;
  if (!pixels || cell <= 0 || pixels.width <= 0) return renderMathInMarkdown(content, protectMath);
  return renderMathInMarkdown(content, protectMath, {
    width: Math.floor(pixels.width / cell),
    measure: text => Math.round(pixels.measure(text) / cell),
  });
}
