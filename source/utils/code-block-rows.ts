import { codeBlocks } from "../commands/copy.js";
import { renderMarkdown, wrapStyled } from "../components/markdown-text.js";
import { stripAnsi } from "./wrap-text.js";

/** A complete fenced code block and the wrapped row its first code line lands on. */
export interface CodeBlockRow {
  /** Row index into the wrapped lines of the rendered text. */
  row: number;
  /** Position among complete fenced blocks, counted as `/copy code N` counts. */
  index: number;
}

/** Columns the renderer indents code by, read from a rendered probe rather than assumed. */
function codeIndentWidth(): number {
  const probe = stripAnsi(renderMarkdown("```\nx\n```")).split("\n").find((line) => line.includes("x")) ?? "";
  return probe.length - probe.trimStart().length;
}

/** `rendered` shows `code` after at least `indent` columns of whitespace and nothing else. */
function isCodeRow(rendered: string, code: string, indent: number): boolean {
  if (!code) return rendered === "";
  if (!rendered.endsWith(code)) return false;
  const lead = rendered.slice(0, rendered.length - code.length);
  return /^\s*$/.test(lead) && lead.length >= indent;
}

/**
 * Find, for every complete fenced code block in `rawText`, the wrapped row that
 * shows its first line in `styledText` (the markdown rendering of `rawText`).
 *
 * The renderer prints code lines verbatim after an indent, so each token is
 * matched by its lines (only whitespace before them, at least the code indent,
 * so prose that merely ends with the same text never matches), scanning forward in document order. Indented and
 * unclosed tokens consume their lines too, so a later fence never claims them.
 * A block that cannot be found (blank first line, rewritten by the renderer)
 * gets no row rather than a control on the wrong line.
 */
export function locateCodeBlockRows(rawText: string, styledText: string, width: number): CodeBlockRow[] {
  const tokens = codeBlocks(rawText);
  if (!tokens.some((token) => token.complete)) return [];

  const styledLines = styledText.split("\n");
  const visible = styledLines.map((line) => stripAnsi(line).trimEnd());
  const rowStart: number[] = [];
  let rows = 0;
  for (const line of styledLines) {
    rowStart.push(rows);
    rows += wrapStyled(line, width).length;
  }

  const indent = codeIndentWidth();
  const found: CodeBlockRow[] = [];
  let cursor = 0;
  let index = 0;
  for (const token of tokens) {
    const codeLines = token.text.split("\n").map((line) => line.trimEnd());
    let start = -1;
    if (codeLines[0]) {
      for (let i = cursor; i + codeLines.length <= visible.length && start < 0; i++) {
        if (codeLines.every((line, j) => isCodeRow(visible[i + j], line, indent))) start = i;
      }
    }
    if (start >= 0) cursor = start + codeLines.length;
    if (!token.complete) continue;
    index++;
    if (start >= 0) found.push({ row: rowStart[start], index });
  }
  return found;
}
