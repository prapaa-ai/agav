import { codeBlocks } from "../commands/copy.js";
import { wrapStyled } from "../components/markdown-text.js";
import { stripAnsi } from "./wrap-text.js";

/** A complete fenced code block and the wrapped row its first code line lands on. */
export interface CodeBlockRow {
  /** Row index into the wrapped lines of the rendered text. */
  row: number;
  /** Position among complete fenced blocks, counted as `/copy code N` counts. */
  index: number;
}

/**
 * Find, for every complete fenced code block in `rawText`, the wrapped row that
 * shows its first line in `styledText` (the markdown rendering of `rawText`).
 *
 * The renderer prints code lines verbatim after an indent, so each token is
 * matched by its lines, scanning forward in document order. Indented and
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

  const found: CodeBlockRow[] = [];
  let cursor = 0;
  let index = 0;
  for (const token of tokens) {
    const codeLines = token.text.split("\n").map((line) => line.trimEnd());
    let start = -1;
    if (codeLines[0]) {
      for (let i = cursor; i + codeLines.length <= visible.length && start < 0; i++) {
        if (codeLines.every((line, j) => visible[i + j].endsWith(line))) start = i;
      }
    }
    if (start >= 0) cursor = start + codeLines.length;
    if (!token.complete) continue;
    index++;
    if (start >= 0) found.push({ row: rowStart[start], index });
  }
  return found;
}
