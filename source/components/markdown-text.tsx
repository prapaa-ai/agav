import React from "react";
import { Text } from "../ink/index.js";
import { Marked, type Token, type Tokens } from "marked";
import { markedTerminal } from "marked-terminal";
import chalk from "chalk";
import stringWidth from "string-width";
import { endsInsideCodeFence, hasUnprotectedDisplayMathDelimiter, renderMathInMarkdown } from "./markdown-math.js";

/** Usable width for rendered markdown, read fresh so terminal resizes are honoured. */
function currentWidth(): number {
  return process.stdout.columns ? process.stdout.columns - 4 : 80;
}

/** Render a single inline token to styled terminal text. */
function renderInlineToken(t: any): string {
  // `codespan` holds its content verbatim; everything else may nest, so recurse
  // to keep combinations like `**bold `code`**` styled.
  if (t.type === "codespan") return chalk.bold.yellow(t.text ?? t.raw ?? "");
  const inner = Array.isArray(t.tokens) && t.tokens.length > 0
    ? t.tokens.map(renderInlineToken).join("")
    : (t.text ?? t.raw ?? "");
  switch (t.type) {
    case "strong": return chalk.bold(inner);
    case "em": return chalk.italic(inner);
    case "del": return chalk.strikethrough(inner);
    case "link": return renderLink(inner, t.href);
    default: return inner;
  }
}

/**
 * Render a link as its label followed by the destination, or just the
 * destination when the label already is the URL. Shared by prose and table
 * cells so a link's destination stays visible wherever it appears.
 */
function renderLink(text: string, href: string): string {
  const url = chalk.blue.underline(href);
  return chalk.blue(text && stripAnsi(text) !== href ? `${text} (${url})` : url);
}

/** Matches a single SGR escape sequence — the only kind chalk emits. */
const SGR_PATTERN = "\\x1b\\[[0-9;]*m";
const RESET = "\x1b[0m";

/** Strip ANSI escape sequences to get the visible text. */
function stripAnsi(s: string): string {
  return s.replace(new RegExp(SGR_PATTERN, "g"), "");
}

/**
 * Strip Unicode variation selectors that cause width measurement
 * inconsistencies across string-width versions and terminals.
 */
function stripVariationSelectors(s: string): string {
  return s.replace(/[︎️]/g, "");
}

/** Pad a string to the given visible column width using string-width v8. */
function padToWidth(s: string, width: number): string {
  const current = stringWidth(s);
  return current >= width ? s : s + " ".repeat(width - current);
}

/** Column alignment from a table's delimiter row (`:--`, `:-:`, `--:`); `null` when undeclared. */
type ColumnAlign = "left" | "center" | "right" | null;

/**
 * Pad a string to the given visible column width, placing it as the column's
 * alignment asks. Undeclared and left alignment keep the text at the start.
 * Centered text puts any odd leftover column on the right.
 */
function alignToWidth(s: string, width: number, align: ColumnAlign): string {
  const gap = width - stringWidth(s);
  if (gap <= 0 || align === null || align === "left") return padToWidth(s, width);
  if (align === "right") return " ".repeat(gap) + s;
  const left = Math.floor(gap / 2);
  return " ".repeat(left) + s + " ".repeat(gap - left);
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

type Piece =
  | { kind: "sgr"; value: string; width: 0 }
  | { kind: "text"; value: string; width: number; space: boolean };

/**
 * Split a styled string into SGR escapes and individual grapheme clusters, so
 * wrapping can count visible columns without ever cutting inside an escape
 * sequence or between the code points of a flag/ZWJ emoji.
 */
function toPieces(s: string): Piece[] {
  const pieces: Piece[] = [];
  const addText = (chunk: string) => {
    for (const { segment } of GRAPHEMES.segment(chunk)) {
      pieces.push({ kind: "text", value: segment, width: stringWidth(segment), space: /^\s+$/.test(segment) });
    }
  };
  const sgr = new RegExp(SGR_PATTERN, "g");
  let last = 0;
  for (let m = sgr.exec(s); m; m = sgr.exec(s)) {
    if (m.index > last) addText(s.slice(last, m.index));
    pieces.push({ kind: "sgr", value: m[0], width: 0 });
    last = sgr.lastIndex;
  }
  if (last < s.length) addText(s.slice(last));
  return pieces;
}

/** Fold an SGR sequence into the set of styles currently in effect. */
function applySgr(state: string[], seq: string): string[] {
  const params = seq.slice(2, -1);
  if (params === "" || /^0+$/.test(params)) return [];
  return [...state, seq];
}

/**
 * Word-wrap a possibly ANSI-styled string to `maxWidth` visible columns.
 *
 * Every line reopens the styles that were active at the break and closes them
 * again at the end, so a wrap never splits an escape sequence and colour never
 * bleeds into the table border. Tokens wider than the column are hard-broken on
 * a grapheme boundary at the column limit, whether or not they start the line.
 */
export function wrapStyled(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [""];
  // A hard newline in the source must become a hard line break in the output,
  // not a zero-width character to wrap through — `stringWidth` counts "\n" as
  // contributing nothing to a line's visible width, so without this the
  // single-line algorithm below would happily pack "line one\nline two" onto
  // one wrapped "line", producing a `ClickableLine` row that itself contains
  // an embedded newline and renders as two terminal rows squeezed into one
  // Box, breaking multi-line markdown (bulleted lists, in particular) into a
  // single run-on line. Each hard-split segment is wrapped independently —
  // mirroring `ink/wrap-text.ts`'s own per-line wrapping — so a returned
  // array entry is always exactly one visual row.
  if (text.includes("\n")) {
    return text.split("\n").flatMap((line) => wrapStyled(line, maxWidth));
  }
  if (stringWidth(text) <= maxWidth) return [text];

  const lines: string[] = [];
  let open: string[] = [];
  let line: Piece[] = [];
  let width = 0;
  let lastSpace = -1; // index in `line` of the first piece of the trailing space run

  /** Emit `line[0..cut)` as a finished line and continue from `resume`. */
  const emit = (cut: number, resume: number) => {
    const body = line.slice(0, cut).map((p) => p.value).join("");
    lines.push(body.length > 0 && (open.length > 0 || body.includes("\x1b")) ? open.join("") + body + RESET : body);
    open = line.slice(0, resume).reduce((st, p) => (p.kind === "sgr" ? applySgr(st, p.value) : st), open);
    line = line.slice(resume);
    width = line.reduce((w, p) => w + p.width, 0);
    lastSpace = -1;
  };

  for (const piece of toPieces(text)) {
    if (piece.kind === "sgr") {
      line.push(piece);
      continue;
    }
    if (width + piece.width > maxWidth && width > 0) {
      if (piece.space) {
        // Break right here and swallow the space that caused the overflow.
        emit(line.length, line.length);
        continue;
      }
      if (lastSpace >= 0) {
        // Break at the last word boundary, dropping the space run itself.
        let resume = lastSpace;
        while (resume < line.length && line[resume]!.kind === "text" && (line[resume] as any).space) resume++;
        emit(lastSpace, resume);
      } else {
        // Token wider than the column — hard break at the grapheme boundary.
        emit(line.length, line.length);
      }
    }
    if (piece.space && width === 0) continue; // no leading spaces on a wrapped line
    lastSpace = piece.space ? (lastSpace < 0 ? line.length : lastSpace) : -1;
    line.push(piece);
    width += piece.width;
  }

  if (line.length > 0) {
    const cut = lastSpace >= 0 ? lastSpace : line.length;
    emit(cut, line.length);
  }
  return lines.length > 0 ? lines : [""];
}

/**
 * Slice a possibly-ANSI-styled string by *visible* character position — the
 * same units `stringWidth`-based logic elsewhere in this file uses — without
 * ever cutting inside an SGR escape sequence, and reopening/closing whatever
 * styles were active at the cut so each returned piece renders correctly on
 * its own.
 *
 * Used to split one call to `renderMarkdown` (which returns one big styled
 * string) into several sibling `<Text>` spans — e.g. plain / clickable-link /
 * plain — without losing any styling `renderMarkdown` applied.
 *
 * `start`/`end` count visible grapheme clusters (not UTF-16 code units), so
 * they line up with what a user counted on screen. Out-of-range indices clamp
 * to the string's visible bounds. If `end <= start` after clamping, returns
 * an empty string.
 */
export function sliceStyled(text: string, start: number, end: number): string {
  const pieces = toPieces(text);
  const total = pieces.reduce((n, p) => n + (p.kind === "text" ? 1 : 0), 0);

  const clampedStart = Math.max(0, Math.min(start, total));
  const clampedEnd = Math.max(clampedStart, Math.min(end, total));
  if (clampedEnd <= clampedStart) return "";

  let openBefore: string[] = [];
  const collected: string[] = [];
  let visibleIndex = 0;

  for (const piece of pieces) {
    if (piece.kind === "sgr") {
      if (visibleIndex < clampedStart) {
        openBefore = applySgr(openBefore, piece.value);
      } else if (visibleIndex >= clampedStart && visibleIndex <= clampedEnd) {
        collected.push(piece.value);
      }
      continue;
    }
    if (visibleIndex >= clampedStart && visibleIndex < clampedEnd) {
      collected.push(piece.value);
    }
    visibleIndex++;
  }

  const body = collected.join("");
  return body.length > 0 && (openBefore.length > 0 || body.includes("\x1b"))
    ? openBefore.join("") + body + RESET
    : body;
}

function extractCells(token: any): { headers: string[]; rows: string[][] } {
  const headers: string[] = (token.header ?? []).map((h: any) =>
    stripVariationSelectors((h.tokens ?? []).map(renderInlineToken).join("").trim())
  );
  const rows: string[][] = (token.rows ?? []).map((row: any) =>
    row.map((cell: any) =>
      stripVariationSelectors((cell.tokens ?? []).map(renderInlineToken).join("").trim())
    )
  );
  return { headers, rows };
}

/**
 * Reserve each column's minimum, then share the remaining width. Columns
 * that need less than their share leave the rest for wider columns.
 */
export function fitColumns(
  naturalWidths: number[],
  available: number,
  minimumWidths = naturalWidths.map(() => 1),
): number[] {
  const widths = [...minimumWidths];
  let remaining = available - widths.reduce((sum, width) => sum + width, 0);
  if (remaining <= 0) return widths;

  const order = naturalWidths
    .map((width, i) => ({ i, extra: Math.max(0, width - widths[i]!) }))
    .sort((a, b) => a.extra - b.extra);
  for (const [index, { i, extra }] of order.entries()) {
    const growth = Math.min(extra, Math.floor(remaining / (order.length - index)));
    widths[i]! += growth;
    remaining -= growth;
  }
  return widths;
}

/**
 * Render a table using unicode box-drawing characters with string-width v8
 * for accurate column padding across all scripts and emoji.
 */
function renderUnicodeTable(
  headers: string[],
  rows: string[][],
  colWidths: number[],
  aligns: ColumnAlign[],
): string {
  function hLine(left: string, mid: string, right: string, fill: string): string {
    return left + colWidths.map((w) => fill.repeat(w + 2)).join(mid) + right;
  }

  function dataLine(cells: string[]): string {
    const wrapped = colWidths.map((w, i) => wrapStyled(cells[i] ?? "", w));
    const height = Math.max(1, ...wrapped.map((wc) => wc.length));

    const out: string[] = [];
    for (let line = 0; line < height; line++) {
      const parts = wrapped.map((wc, i) => " " + alignToWidth(wc[line] ?? "", colWidths[i]!, aligns[i] ?? null) + " ");
      out.push("│" + parts.join("│") + "│");
    }
    return out.join("\n");
  }

  const lines: string[] = [];
  lines.push(hLine("┌", "┬", "┐", "─"));
  lines.push(dataLine(headers.map((h) => chalk.bold(h))));
  lines.push(hLine("├", "┼", "┤", "─"));
  for (const row of rows) lines.push(dataLine(row));
  lines.push(hLine("└", "┴", "┘", "─"));

  return "\n" + lines.join("\n") + "\n\n";
}

function renderStackedTable(headers: string[], rows: string[][], width: number): string {
  const prefix = width >= 4 ? "│ " : "";
  const bodyWidth = Math.max(1, width - prefix.length);
  const records = (rows.length > 0 ? rows : [[]]).map((row) =>
    headers.flatMap((header, i) => {
      const value = row[i];
      const label = chalk.bold(`${header}:`);
      return wrapStyled(value ? `${label} ${value}` : label, bodyWidth).map((line) => prefix + line);
    }).join("\n")
  );
  return "\n" + records.join("\n\n") + "\n\n";
}

function makeTableExtension(termWidth: number) {
  return {
    name: "table",
    renderer(token: any): string {
      const { headers, rows } = extractCells(token);
      const colCount = headers.length;
      if (colCount === 0) return "";

      // Borders and padding take three columns per field, plus the closing border.
      const available = termWidth - (colCount * 3 + 1);
      if (available < colCount) return renderStackedTable(headers, rows, termWidth);

      // Measure visible widths using string-width v8 — accurate for CJK,
      // emoji, Devanagari combining marks, flag sequences, etc.
      const naturalWidths = headers.map(() => 1);
      const minimumWidths = headers.map(() => 1);
      for (const row of [headers, ...rows]) {
        for (let i = 0; i < colCount; i++) {
          const cell = stripAnsi(row[i] ?? "");
          naturalWidths[i] = Math.max(naturalWidths[i]!, stringWidth(cell));
          for (const { segment } of GRAPHEMES.segment(cell)) {
            minimumWidths[i] = Math.max(minimumWidths[i]!, stringWidth(segment));
          }
        }
      }

      if (minimumWidths.reduce((sum, width) => sum + width, 0) > available) {
        return renderStackedTable(headers, rows, termWidth);
      }
      const aligns: ColumnAlign[] = headers.map((_, i) => token.align?.[i] ?? null);
      return renderUnicodeTable(headers, rows, fitColumns(naturalWidths, available, minimumWidths), aligns);
    },
  };
}

/**
 * marked-terminal highlights fenced code blocks through its bundled
 * cli-highlight/highlight.js. When the fence names a language highlight.js does
 * not ship (e.g. `mermaid`, `jsonc`), highlight.js writes
 * "Could not find the language '<lang>'..." straight to the console before
 * falling back to plain styling. That stray stderr line surfaces as red text
 * under the status bar even though the block itself renders fine.
 *
 * cli-highlight is bundled into marked-terminal and not resolvable on its own,
 * so there is no import to query for supported languages. Instead, probe each
 * distinct info string once by rendering a tiny block with the console
 * captured: an unknown language trips the warning, a known one stays silent.
 * The verdict is cached so the probe runs at most once per info string.
 *
 * marked passes the fence's entire info string (e.g. `python title=foo.py`) as
 * the language, and marked-terminal forwards it verbatim to highlight.js, so the
 * whole info string — not just its first token — is what must be probed.
 */
const _languageSupport = new Map<string, boolean>();

function fenceLanguageSupported(lang: string): boolean {
  const cached = _languageSupport.get(lang);
  if (cached !== undefined) return cached;

  let unsupported = false;
  const originalError = console.error;
  const originalLog = console.log;
  const sniff = (message: unknown): boolean =>
    typeof message === "string" && message.includes("Could not find the language");
  console.error = (message?: unknown, ...rest: unknown[]) => {
    if (sniff(message)) {
      unsupported = true;
      return;
    }
    originalError(message as string, ...(rest as string[]));
  };
  console.log = (message?: unknown, ...rest: unknown[]) => {
    if (sniff(message)) {
      unsupported = true;
      return;
    }
    originalLog(message as string, ...(rest as string[]));
  };
  try {
    // A throwaway instance keeps the probe from mutating the cached renderer.
    const probe = new Marked();
    probe.use(markedTerminal({ code: (s: string) => s, codespan: (s: string) => s }) as any);
    probe.parse("```" + lang + "\n \n```\n");
  } catch {
    // highlight.js also throws for unknown languages; treat that as unsupported.
    unsupported = true;
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }

  const supported = !unsupported;
  _languageSupport.set(lang, supported);
  return supported;
}

/**
 * Drop the language tag from any fenced code block whose language highlight.js
 * cannot resolve, so the highlighter is never asked for it (and never prints the
 * "Could not find the language" warning). The block still renders as plain
 * styled code via the `code` renderer option.
 */
function stripUnsupportedFenceLanguages(text: string): string {
  // Match an opening fence (``` or ~~~), its indentation, and the info string.
  return text.replace(
    /^([ \t]*)([`~]{3,})([^\n`]*)$/gm,
    (match, indent: string, fence: string, info: string) => {
      const trimmed = info.trim();
      if (!trimmed) return match;
      // marked-terminal forwards the whole info string to highlight.js, so probe
      // it as-is rather than only its first token.
      if (fenceLanguageSupported(trimmed)) return match;
      return `${indent}${fence}`;
    },
  );
}

/**
 * marked is configured with a fixed wrap width, so rebuild the instance when
 * the terminal is resized rather than baking the startup width in for good.
 */
let cachedWidth = -1;
let cachedMarked: Marked | null = null;

function getMarked(): Marked {
  const width = currentWidth();
  if (cachedMarked && cachedWidth === width) return cachedMarked;
  const instance = new Marked();
  instance.use({ extensions: [makeTableExtension(width)] });
  instance.use(markedTerminal({
    // marked-terminal's own text reflow wraps prose at `width` *inside* this
    // function's output, splitting a long inline token (a file path, a URL)
    // across two lines with a literal "\n" in the middle whenever it happens
    // to straddle that column. Everything this module hands `renderMarkdown`'s
    // result to re-wraps it a second time anyway — `wrapStyled` for
    // `ClickableMarkdown`, or Ink's own `<Text>` wrapping for every other
    // caller — and that second pass correctly hard-breaks a long token
    // without ever inserting a real newline through it. Two independent wrap
    // passes at slightly different widths (this one ignores the 2-space
    // indent every caller applies) is what made target detection — a literal
    // substring search for the token marked as clickable — fail for exactly
    // the tokens long enough to have been split here, which is why ctrl+click
    // worked on some agent-mentioned paths and not others of the same kind.
    // Turning this off leaves ALL wrapping to the single downstream pass.
    reflowText: false,
    width,
    heading: (text: string) => "\n" + chalk.bold.cyan(text) + "\n",
    strong: chalk.bold,
    em: chalk.italic,
    codespan: chalk.bold.yellow,
    code: chalk.yellow,
    listitem: (s: string) => s,
  }) as any);
  // marked-terminal emits OSC8 on capable terminals (e.g. Cursor), but our
  // sanitizer and SGR-only wrapping/slicing cannot preserve those sequences.
  // Emit the readable fallback at the source instead; visible URLs also stay
  // available to the transcript's own click detection, as with image paths.
  instance.use({
    renderer: {
      // marked-terminal draws a rule as hyphens across the whole terminal width
      // (nothing at all when the width is unknown), which overflows the message
      // indent and wraps. Draw a single dim divider in the usable width instead.
      hr() {
        return chalk.dim("─".repeat(currentWidth())) + "\n\n";
      },
      text(token) {
        // Tight list items carry parsed inline tokens inside a text block.
        // Render those tokens so punctuation protection reaches the output.
        return "tokens" in token && token.tokens ? this.parser.parseInline(token.tokens) : false;
      },
      // marked-terminal prefixes every heading with its `#` markers and only the
      // post-processing in `renderMarkdown` strips them, for levels 1-3. Draw
      // levels 4-6 without markers too, in plain bold so they stay subordinate
      // to the bold cyan of levels 1-3.
      heading({ tokens, depth }) {
        if (depth < 4) return false;
        return "\n" + chalk.bold(this.parser.parseInline(tokens)) + "\n\n\n";
      },
      // Fenced code is rendered up front in `renderMarkdown` with its
      // punctuation protected; fall through to marked-terminal otherwise.
      code(token) {
        return (token as { protectedOutput?: string }).protectedOutput ?? false;
      },
      link({ href, tokens }) {
        return renderLink(this.parser.parseInline(tokens), href);
      },
    },
  });
  // marked-terminal numbers an ordered list itself: always from 1, and counting
  // every item line in its body, nested lists included. So `3. a` showed as
  // `1. a`, and the item after a nested list was off by that list's length.
  // Render the list as bullets and number only its own items, from `start`.
  // Bulleted lists take the same path, unnumbered, so the lines of their nested
  // lists are aligned the same way.
  // This assumes marked-terminal's list output shape: one line per item that
  // starts with the list's indent followed by "* ", with continuation lines and
  // nested lists indented further. If an upgrade changes that shape, no line
  // matches and ordered lists fall back to plain bullets (the tests catch it).
  const terminalList = (instance.defaults.renderer as any).list as (token: Tokens.List) => string;
  const terminalBlockquote = (instance.defaults.renderer as any).blockquote as (quote: string) => string;
  // marked emits a `checkbox` token at the start of every task item, and
  // marked-terminal's `listitem` prepends a checkbox of its own for items
  // flagged `task`, so each item showed its marker twice. Clear the flag so
  // only the token is drawn, and draw it as a glyph that tells done from open.
  instance.use({
    renderer: {
      // renderMarkdown lexes and parses separately, so a walkTokens extension
      // never runs; clear the flag here, then fall through to marked-terminal.
      list(token) {
        for (const item of token.items) item.task = false;
        const body = terminalList.call(this, { ...token, ordered: false });
        // The first line is this list's first item, so its indent is the list's.
        const tab = /^( *)\* /.exec(body)?.[1] ?? "";
        let n = typeof token.start === "number" ? token.start - 1 : 0;
        let pad = "";
        // Text column of the nested list item being passed through, or undefined
        // outside a nested list. A nested list already sits at marked-terminal's
        // own indent for its level; shifting it by this level's marker width as
        // well made deep lists drift right, so only this list's own text gets the
        // shift.
        let nestedText: number | undefined;
        let nestedIndent = 0;
        return body
          .split("\n")
          .map((line) => {
            if (line.startsWith(tab + "* ")) {
              nestedText = undefined;
              if (!token.ordered) return line;
              const marker = `${++n}. `;
              pad = " ".repeat(marker.length - 2);
              return tab + marker + line.slice(tab.length + 2);
            }
            const rest = line.slice(tab.length);
            const nestedItem = NESTED_LIST_ITEM_RE.exec(rest);
            if (nestedItem) {
              const indent = nestedItem[1]!.length;
              // Items of deeper lists inside the nested one keep the outer column.
              if (nestedText === undefined || indent <= nestedIndent) {
                nestedIndent = indent;
                nestedText = indent + nestedItem[2]!.length;
              }
              return line;
            }
            if (nestedText !== undefined && line.trim() && line.startsWith(tab)) {
              // marked-terminal indents every unmarked line of an item by two
              // spaces to sit under the item's text, including the lines of a
              // nested list that already sit under their own item's text. Undo
              // that for lines inside the nested list; a shallower line is the
              // parent item's own text again.
              const depth = rest.length - rest.trimStart().length;
              if (depth >= nestedText + 2) return tab + rest.slice(2);
              nestedText = undefined;
            }
            if (nestedText !== undefined) return line;
            // Keep an item's continuation lines under its text.
            return pad && line.startsWith(tab) ? tab + pad + rest : line;
          })
          .join("\n");
      },
      blockquote(token) {
        // marked-terminal trims the quote's body before indenting every line,
        // which removes only the first line's indent, so a list or code block in
        // a quote stair-stepped. Remove the indent all lines share instead.
        return terminalBlockquote.call(this, dedent(this.parser.parse(token.tokens)));
      },
      checkbox({ checked }: { checked: boolean }) {
        return checked ? "[✓] " : "[ ] ";
      },
    },
  });
  cachedWidth = width;
  cachedMarked = instance;
  return instance;
}

// A line that opens a nested list item (bulleted or already numbered), after
// the parent list's own indent has been removed: its indent, then its marker.
const NESTED_LIST_ITEM_RE = /^( +)(\* |• |\d+\. )/;

/** Remove the leading spaces that every non-blank line of `text` shares. */
function dedent(text: string): string {
  const lines = text.split("\n");
  const depths = lines.filter((line) => line.trim()).map((line) => /^ */.exec(line)![0].length);
  const common = depths.length > 0 ? Math.min(...depths) : 0;
  return common > 0 ? lines.map((line) => line.slice(Math.min(common, /^ */.exec(line)![0].length))).join("\n") : text;
}

// marked keeps character references as written and marked-terminal decodes only
// numeric ones and &amp; &lt; &gt; &quot; &#39;, so decode common named references
// in prose while keeping code, unknown names and invisible references literal.
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: "\u00a0", copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷",
  micro: "µ", para: "¶", sect: "§", middot: "·", bull: "•", hellip: "…", prime: "′", Prime: "″",
  ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
  laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›", iexcl: "¡", iquest: "¿", cent: "¢", pound: "£",
  yen: "¥", euro: "€", larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", lArr: "⇐", rArr: "⇒",
  hArr: "⇔", ne: "≠", le: "≤", ge: "≥", asymp: "≈", infin: "∞", minus: "−", radic: "√", sum: "∑",
  frac12: "½", frac14: "¼", frac34: "¾", sup1: "¹", sup2: "²", sup3: "³", check: "✓", hearts: "♥",
  ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", apos: "'",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", theta: "θ", lambda: "λ", mu: "μ",
  pi: "π", sigma: "σ", tau: "τ", phi: "φ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ",
  Lambda: "Λ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Omega: "Ω",
};

function decodeNamedEntities(text: string): string {
  return text.replace(/&([A-Za-z][A-Za-z0-9]*);/g, (match, name: string) =>
    Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : match,
  );
}

// Box-drawing characters used by the table renderer that must survive post-processing.
const BOX_DRAWING_RE = /[┌┐└┘├┤┬┴┼─│╔╗╚╝╠╣╦╩╬═║]/;

const _markdownCache = new Map<string, string>();
const MARKDOWN_CACHE_MAX = 300;
// Longer text is not cached: streaming text changes every token, so caching
// long strings wastes memory on entries that will never be re-read.
const MARKDOWN_CACHE_TEXT_MAX = 2000;

// Math delimiters pair up across blocks, and placeholders must avoid every
// private-use character of the whole text, so neither can be rendered in parts.
const PRIVATE_USE_RE = /[\uE000-\uF8FF]/;

/**
 * Start of the last top-level block that follows a blank line and has a complete
 * first line: later text can no longer change what precedes it. 0 when none.
 */
function settledLength(text: string, lexed: string, tokens: Token[]): number {
  let offset = 0;
  let line = 0;
  let settledLine = 0;
  let afterBlank = false;
  for (const token of tokens) {
    if (!lexed.startsWith(token.raw, offset)) return 0;
    if (token.type !== "space" && afterBlank && lexed.includes("\n", offset)) settledLine = line;
    offset += token.raw.length;
    line += token.raw.split("\n").length - 1;
    afterBlank = token.type === "space" || /\n[ \t]*\n$/.test(token.raw);
  }
  // Only fence info strings differ between `lexed` and `text`, so lines match.
  let settled = 0;
  for (; settledLine > 0; settledLine--) settled = text.indexOf("\n", settled) + 1;
  return settled;
}

interface RenderedPart {
  output: string;
  /** How much of the text is settled, when it was rendered as a part. */
  settled: number;
}

/** As a `part` the output keeps its trailing newlines; `null` when the text must be rendered whole. */
function renderText(text: string, part: boolean): RenderedPart | null {
  if (part && (PRIVATE_USE_RE.test(text) || hasUnprotectedDisplayMathDelimiter(text))) return null;
  // Hide ASCII punctuation in converted math and inline code until *all* Markdown passes
  // finish, including the legacy emphasis cleanup below. Each placeholder
  // has the same terminal width as its character, so table sizing stays exact.
  // Choose characters absent from the input to avoid corrupting literal PUA.
  const literalCharacters = new Map<string, string>();
  const placeholders = new Map<string, string>();
  let nextPlaceholder = 0xe000;
  const placeholderFor = (character: string) => {
    let placeholder = placeholders.get(character);
    if (placeholder === undefined) {
      while (text.includes(String.fromCodePoint(nextPlaceholder))) nextPlaceholder++;
      // The private-use area is finite; fall back to the original Markdown
      // through renderMarkdown's catch rather than choose an unsafe marker.
      if (nextPlaceholder > 0xf8ff) throw new Error("Literal placeholder space exhausted");
      placeholder = String.fromCodePoint(nextPlaceholder++);
      placeholders.set(character, placeholder);
      literalCharacters.set(placeholder, character);
    }
    return placeholder;
  };
  const protectLiteral = (rendered: string) => rendered.replace(/[!-/:-@\[-`{-~]/g, placeholderFor);
  // Preserve leading matrix padding: Markdown strips it or treats it as code.
  const protectMath = (rendered: string) => protectLiteral(rendered).replace(/^ +/gm, spaces => placeholderFor(" ").repeat(spaces.length));
  const marked = getMarked();
  const lexed = renderMathInMarkdown(stripUnsupportedFenceLanguages(text), protectMath, { width: currentWidth(), measure: stringWidth });
  const tokens = marked.lexer(lexed);
  // A link reference definition changes links in every other block.
  if (part && Object.keys(tokens.links).length > 0) return null;
  const settled = part ? settledLength(text, lexed, tokens) : 0;
  marked.walkTokens(tokens, (token) => {
    if (token.type === "codespan") token.text = protectLiteral(token.text);
    if (token.type === "text" && !("tokens" in token && token.tokens)) token.text = decodeNamedEntities(token.text);
    // A backslash escape (`\*`, `\_`, `` \` ``) is literal text: keep the
    // emphasis cleanup below from reading it as a marker.
    if (token.type === "escape") token.text = protectLiteral(token.text);
    if (token.type === "code") {
      // Render first so highlighting sees the real source, then hide the
      // punctuation outside the SGR escapes from the prose cleanup below.
      const rendered = marked.parser([token as Token]);
      if (typeof rendered === "string") {
        (token as { protectedOutput?: string }).protectedOutput = rendered
          .split(new RegExp(`(${SGR_PATTERN})`))
          .map((part, i) => (i % 2 === 1 ? part : protectLiteral(part)))
          .join("");
      }
    }
  });
  const result = marked.parser(tokens);
  if (typeof result !== "string") throw new Error("Markdown parser returned no text");
  let cleaned = part ? result : result.replace(/\n+$/, "");
  cleaned = cleaned.replace(/^(\s*)\* /gm, "$1• ");
  const lines = cleaned.split("\n").map((line) => {
    // Skip lines containing box-drawing characters (table borders/rows) —
    // the bold/italic/code regexes would corrupt column alignment.
    const stripped = stripAnsi(line);
    // A rule nested in a blockquote or list item is indented by marked-terminal;
    // shorten it so indent plus rule still fits the usable width and never wraps.
    const rule = /^(\s*)(─+)$/.exec(stripped);
    if (rule && rule[1]!.length + rule[2]!.length > currentWidth()) {
      return rule[1] + chalk.dim("─".repeat(Math.max(1, currentWidth() - rule[1]!.length)));
    }
    if (BOX_DRAWING_RE.test(stripped)) return line;

    const headingMatch = stripped.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      return "\n" + chalk.bold.cyan(headingMatch[2]!);
    }
    return line
      .replace(/\*\*([^*]+)\*\*/g, (_match, bold) => chalk.bold(bold))
      .replace(/\*([^*]+)\*/g, (_match, em) => chalk.italic(em))
      .replace(/`([^`]+)`/g, (_match, code) => chalk.bold.yellow(code));
  });
  const output = lines.join("\n").replace(/[\uE000-\uF8FF]/g, (character) => literalCharacters.get(character) ?? character);
  return { output, settled };
}

/** Renders markdown into terminal-friendly styled text. */
export function renderMarkdown(text: string): string {
  const width = process.stdout.columns || 80;
  const cacheKey = `${width}:${text}`;
  const cached = _markdownCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const { output } = renderText(text, false)!;
    if (text.length <= MARKDOWN_CACHE_TEXT_MAX) {
      if (_markdownCache.size >= MARKDOWN_CACHE_MAX) {
        // Evict oldest entry
        const firstKey = _markdownCache.keys().next().value;
        if (firstKey !== undefined) _markdownCache.delete(firstKey);
      }
      _markdownCache.set(cacheKey, output);
    }
    return output;
  } catch {
    return text;
  }
}

/**
 * Renders a reply that grows by appended text. The returned function gives the
 * same string as `renderMarkdown` for every text, but renders each settled
 * block once and only re-renders the text after the last settled boundary.
 */
export function createStreamingMarkdown(): (text: string) => string {
  let width = 0;
  let seen = "";
  let settled = 0;
  let settledOutput = "";
  let rejected = 0;
  let whole = false;
  return (text) => {
    const columns = process.stdout.columns || 80;
    if (columns !== width || !text.startsWith(seen)) {
      settled = 0;
      settledOutput = "";
      rejected = 0;
      whole = false;
    }
    width = columns;
    seen = text;
    if (whole || text.length <= MARKDOWN_CACHE_TEXT_MAX) return renderMarkdown(text);
    try {
      const tail = text.slice(settled);
      let rest = renderText(tail, true);
      const boundary = settled + (rest?.settled ?? 0);
      if (rest && boundary > settled && boundary !== rejected) {
        // Settle the blocks only if rendering them apart changes nothing.
        const head = renderText(tail.slice(0, rest.settled), true);
        const next = renderText(tail.slice(rest.settled), true);
        // A head that leaves a fence open (to the math pre-pass) still protects later text from math.
        if (head && next && head.output.endsWith("\n") && head.output + next.output === rest.output
          && !endsInsideCodeFence(tail.slice(0, rest.settled))) {
          settled = boundary;
          settledOutput += head.output;
          rest = next;
        } else {
          rejected = boundary;
        }
      }
      if (rest) return (settledOutput + rest.output).replace(/\n+$/, "");
    } catch {
      // Fall through to the whole-text render and its own fallback.
    }
    whole = true;
    return renderMarkdown(text);
  };
}

interface Props {
  children: string;
}

/** Displays markdown content inside an Ink Text node. */
export default function MarkdownText({ children }: Props) {
  return <Text>{renderMarkdown(children)}</Text>;
}
