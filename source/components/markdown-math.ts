//! Terminal-friendly rendering of a small LaTeX math subset.
//!
//! `marked` / CommonMark do not understand math delimiters, so a `$$\frac{a}{b}$$`
//! block prints verbatim in the terminal. This module masks math spans *before*
//! markdown parsing and converts a deliberately bounded TeX subset into Unicode:
//! Greek letters, common operators/relations/arrows, `\frac`, `\sqrt`, `\text`,
//! `\boxed`, super/subscripts, accents, and matrix/alignment environments.
//! Unsupported formulas stay verbatim so nothing is silently mangled.
//!
//! The conversion is inline-style: `\frac{a}{b}` becomes `(a)/(b)` rather than a
//! stacked two-row layout, which keeps every rendered formula a single line and
//! safe for the downstream SGR-aware wrapping/slicing passes.

/** Hard cap on a single formula's source length; longer spans are left verbatim. */
const MAX_MATH_BYTES = 4096;

/** LaTeX command name → Unicode symbol. */
const SYMBOLS: Record<string, string> = {
  // Lowercase Greek
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ", rho: "ρ",
  varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "ϕ",
  varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  // Uppercase Greek
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  // Big operators
  sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭", oint: "∮",
  bigcup: "⋃", bigcap: "⋂", bigwedge: "⋀", bigvee: "⋁",
  // Misc symbols
  infty: "∞", partial: "∂", nabla: "∇", hbar: "ℏ", ell: "ℓ", Re: "ℜ", Im: "ℑ",
  aleph: "ℵ", prime: "′", angle: "∠", triangle: "△", dagger: "†", ddagger: "‡",
  // Binary operators
  pm: "±", mp: "∓", times: "×", cdot: "·", div: "÷", circ: "∘", bullet: "∙",
  oplus: "⊕", otimes: "⊗", odot: "⊙", ast: "∗", star: "⋆",
  // Relations
  le: "≤", leq: "≤", leqslant: "≤", ge: "≥", geq: "≥", geqslant: "≥", mid: "∣", ne: "≠", neq: "≠", approx: "≈",
  propto: "∝", sim: "∼", simeq: "≃", cong: "≅", equiv: "≡", ll: "≪", gg: "≫",
  lesssim: "≲", gtrsim: "≳", perp: "⊥", parallel: "∥", doteq: "≐",
  // Set theory & logic
  in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃",
  supseteq: "⊇", cup: "∪", cap: "∩", setminus: "∖", emptyset: "∅",
  varnothing: "∅", land: "∧", wedge: "∧", lor: "∨", vee: "∨", neg: "¬",
  lnot: "¬", top: "⊤", bot: "⊥", forall: "∀", exists: "∃", nexists: "∄",
  // Arrows
  to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", mapsto: "↦",
  uparrow: "↑", downarrow: "↓", updownarrow: "↕", Leftarrow: "⇐",
  impliedby: "⇐", Rightarrow: "⇒", implies: "⇒", Leftrightarrow: "⇔", iff: "⇔",
  longrightarrow: "⟶", Longrightarrow: "⟹", Longleftrightarrow: "⟺",
  // Dots
  ldots: "…", dots: "…", cdots: "⋯", dotsb: "⋯", dotsm: "⋯", vdots: "⋮", ddots: "⋱",
  // Blackboard-bold shortcuts without an argument are not applicable; handled below.
};

/** `\langle` etc. → delimiter character. */
const DELIMITERS: Record<string, string> = {
  langle: "⟨", rangle: "⟩", lbrace: "{", rbrace: "}", lbrack: "[", rbrack: "]",
  lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉", vert: "|", Vert: "‖",
  lvert: "|", rvert: "|", lVert: "‖", rVert: "‖",
};

/** Compact row-major notation keeps matrices usable in prose and table cells. */
const MATRIX_DELIMITERS: Record<string, [string, string]> = {
  matrix: ["[", "]"], smallmatrix: ["[", "]"], array: ["[", "]"], bmatrix: ["[", "]"],
  pmatrix: ["(", ")"], Bmatrix: ["{", "}"], vmatrix: ["|", "|"], Vmatrix: ["‖", "‖"],
};

const EQUATIONS = new Set(["aligned", "align", "align*", "equation", "equation*"]);
const MATH_ENVIRONMENTS = new Set([...Object.keys(MATRIX_DELIMITERS), ...EQUATIONS, "cases"]);

/** `\mathbb{R}` → blackboard-bold letter. */
const BLACKBOARD: Record<string, string> = {
  R: "ℝ", C: "ℂ", N: "ℕ", Z: "ℤ", Q: "ℚ", P: "ℙ", H: "ℍ", E: "𝔼",
};

/** Function names rendered as-is. */
const FUNCTIONS = new Set([
  "sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh",
  "arcsin", "arccos", "arctan", "log", "lg", "ln", "exp", "lim", "max", "min",
  "sup", "inf", "arg", "det", "gcd", "deg", "dim", "ker", "Pr",
]);

/** Spacing commands that collapse to a single space (or nothing). */
const SPACING: Record<string, string> = {
  quad: " ", qquad: " ", ",": " ", ";": " ", ":": " ", " ": " ", "!": "",
};

/** Symbols that already sit above the line: `90^\circ` is `90°`. */
const RAISED: Record<string, string> = { "∘": "°", "′": "′", "′′": "″" };

/** Roots with a character of their own, by their raised index. */
const ROOTS: Record<string, string> = { "²": "√", "³": "∛", "⁴": "∜" };

const SUPERSCRIPT_PLAIN = "0123456789+-=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVW";
const SUPERSCRIPT_UNICODE = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂ";
const SUBSCRIPT_PLAIN = "0123456789+-=()aehijklmnoprstuvx";
const SUBSCRIPT_UNICODE = "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ";

/** Map every character of `text` through a plain→unicode script table, or fail. */
function toScript(text: string, plain: string, unicode: string): string | null {
  let out = "";
  for (const ch of text) {
    const index = plain.indexOf(ch);
    if (index < 0) return null;
    out += unicode[index];
  }
  return out;
}

/**
 * Recursive-descent parser for the TeX subset. Returns the Unicode rendering of
 * the whole input, or `null` for anything it does not fully understand.
 */
class MathParser {
  private remaining: string;
  private depth = 0;
  private fractionBase = false;
  /** Whether the text rendered so far in this sequence is empty or ends in a space. */
  private afterSpace = true;

  constructor(source: string) {
    this.remaining = source.trim();
  }

  /** Parse the entire input as a sequence; `null` if any atom is unsupported. */
  render(): string | null {
    const result = this.sequence("formula");
    if (result === null) return null;
    return result.trim().length === 0 ? null : result;
  }

  private sequence(context: "formula" | "group" | "cell"): string | null {
    if (this.depth >= 64) return null;
    this.depth++;
    let out = "";
    let hasFraction = false;
    this.afterSpace = true;
    while (this.remaining.length > 0) {
      // Only the outer level of a cell sees alignment and row separators.
      if (context === "cell" && /^(?:&|\\\\|\\end\{)/.test(this.remaining)) break;
      if (context === "group" && this.remaining[0] === "}") {
        this.remaining = this.remaining.slice(1);
        this.depth--;
        this.fractionBase = hasFraction;
        return out;
      }
      let atom = this.atom();
      if (atom === null) {
        this.depth--;
        return null;
      }
      hasFraction ||= this.fractionBase;
      // Keep a fraction atomic when scripts follow, including through braces
      // and transparent font wrappers. Standalone fractions keep their layout.
      if (this.fractionBase && /^\s*[_^]/.test(this.remaining)) {
        atom = `(${atom})`;
      }
      out += atom;
      this.afterSpace = out === "" || out.endsWith(" ");
    }
    this.depth--;
    this.fractionBase = hasFraction;
    // The enclosing environment checks for the matching end after each row.
    return context === "group" ? null : out;
  }

  /** Parse a single `{...}` group, command, script, or literal character. */
  private atom(): string | null {
    this.fractionBase = false;
    const ch = this.remaining[0]!;
    if (ch === "{") {
      this.remaining = this.remaining.slice(1);
      return this.sequence("group");
    }
    if (ch === "\\") {
      this.remaining = this.remaining.slice(1);
      return this.command();
    }
    if (ch === "^" || ch === "_") {
      this.remaining = this.remaining.slice(1);
      return this.script(ch);
    }
    if (ch === "}" || ch === "$" || ch === "#" || ch === "&" || ch === "`") {
      return null;
    }
    this.remaining = this.remaining.slice(1);
    return ch;
  }

  /** Parse a `^`/`_` script and map its argument to Unicode, or fail. */
  private script(kind: "^" | "_"): string | null {
    const arg = this.compactArgument();
    this.fractionBase = false;
    if (arg === null) return null;
    if (kind === "^" && Object.hasOwn(RAISED, arg)) return RAISED[arg]!;
    const [plain, unicode] = kind === "^"
      ? [SUPERSCRIPT_PLAIN, SUPERSCRIPT_UNICODE]
      : [SUBSCRIPT_PLAIN, SUBSCRIPT_UNICODE];
    // `a_{n + 1}` reads the same as `a_{n+1}`, but the space in `x_{\text{in use}}` counts.
    const mapped = toScript(arg.replace(/\s*([+=-])\s*/g, "$1"), plain, unicode);
    // Fall back to a readable ASCII form rather than failing the whole formula.
    return mapped ?? `${kind}(${arg})`;
  }

  /**
   * Parse the argument of a command/script: a single `{...}` group, a single
   * `\command`, or a single character.
   */
  private compactArgument(): string | null {
    this.fractionBase = false;
    this.remaining = this.remaining.replace(/^\s+/, "");
    if (this.remaining.length === 0) return null;
    const ch = this.remaining[0]!;
    if (ch === "{") {
      this.remaining = this.remaining.slice(1);
      return this.sequence("group");
    }
    if (ch === "\\") {
      this.remaining = this.remaining.slice(1);
      return this.command();
    }
    if (ch === "^" || ch === "_" || ch === "&" || ch === "}") return null;
    this.remaining = this.remaining.slice(1);
    return ch;
  }

  /** Read a run of `{...}` as literal text (used by `\text{...}`). */
  private literalGroup(): string | null {
    this.remaining = this.remaining.replace(/^\s+/, "");
    if (this.remaining[0] !== "{") return null;
    this.remaining = this.remaining.slice(1);
    const end = this.remaining.indexOf("}");
    if (end < 0) return null;
    const text = this.remaining.slice(0, end);
    // A literal must not hide further markup that we would otherwise render.
    // `%` is tolerated: models commonly write a literal percent inside `\text{}`.
    if (/[{\\$#&]/.test(text)) return null;
    this.remaining = this.remaining.slice(end + 1);
    return text;
  }

  /** The delimiter after `\left`, `\big` and their siblings. */
  private delimiter(): string | null {
    const match = /^\s*(?:\\([a-zA-Z]+|[{}|])|([()[\]|<>.]))/.exec(this.remaining);
    if (!match) return null;
    this.remaining = this.remaining.slice(match[0].length);
    const [, command, character] = match;
    if (character !== undefined) {
      return character === "." ? "" : character === "<" ? "⟨" : character === ">" ? "⟩" : character;
    }
    if (command === "|") return "‖";
    if (command === "{" || command === "}") return command;
    return Object.hasOwn(DELIMITERS, command!) ? DELIMITERS[command!]! : null;
  }

  /** `\sqrt[3]{x}` becomes `∛(x)`, and `\sqrt[n]{x}` becomes `ⁿ√(x)`. */
  private root(): string | null {
    this.remaining = this.remaining.replace(/^\s+/, "");
    let sign = "√";
    if (this.remaining[0] === "[") {
      const index = /^\[\s*([0-9a-z]+)\s*\]/.exec(this.remaining);
      const raised = index && toScript(index[1]!, SUPERSCRIPT_PLAIN, SUPERSCRIPT_UNICODE);
      if (!raised) return null;
      this.remaining = this.remaining.slice(index[0].length);
      sign = Object.hasOwn(ROOTS, raised) ? ROOTS[raised]! : `${raised}√`;
    }
    const radicand = this.compactArgument();
    this.fractionBase = false;
    return radicand === null ? null : `${sign}(${radicand})`;
  }

  private environment(): string | null {
    const name = this.literalGroup();
    if (!name || !MATH_ENVIRONMENTS.has(name)) return null;
    const matrix = Object.hasOwn(MATRIX_DELIMITERS, name);
    const aligned = EQUATIONS.has(name);

    const end = `\\end{${name}}`;
    const rows: string[] = [];
    let columns: number | undefined;
    if (name === "array") {
      const spec = this.literalGroup();
      if (!spec || !/^[lcr]+$/.test(spec)) return null;
      columns = spec.length;
    }
    while (true) {
      const cells: string[] = [];
      while (true) {
        const cell = this.sequence("cell")?.trim();
        if (cell === undefined || (!cell && !aligned)) return null;
        cells.push(cell);
        if (!this.remaining.startsWith("&")) break;
        this.remaining = this.remaining.slice(1);
      }
      columns ??= cells.length;
      if (matrix && cells.length !== columns) return null;
      const row = cells.join(aligned ? " " : ", ").trim();
      if (!row) return null;
      rows.push(row);
      if (this.remaining.startsWith("\\\\")) {
        // A length such as \\[2pt] changes vertical spacing, not the next cell.
        this.remaining = this.remaining.slice(2).trimStart();
        if (this.remaining.startsWith("[")) {
          const spacing = /^\[\s*[+-]?(?:\d*\.)?\d+\s*(?:pt|mm|cm|in|em|ex)\s*\]/.exec(this.remaining);
          if (!spacing) return null;
          this.remaining = this.remaining.slice(spacing[0].length).trimStart();
        }
        if (!this.remaining.startsWith(end)) continue;
      }
      if (!this.remaining.startsWith(end)) return null;
      this.remaining = this.remaining.slice(end.length);
      break;
    }
    // A fraction inside a cell is not the base of a script on the matrix.
    this.fractionBase = false;
    const body = rows.join("; ");
    if (aligned) return body;
    if (name === "cases") return `{ ${body} }`;
    // A plain matrix often supplies its own fences via \left( ... \right).
    if ((name === "matrix" || name === "smallmatrix" || name === "array") && /^\s*\\(?:right|bigr)\b/.test(this.remaining)) return body;
    const [left, right] = MATRIX_DELIMITERS[name]!;
    return left + body + right;
  }

  /** Parse a `\command` (name already consumed the leading backslash). */
  private command(): string | null {
    const match = this.remaining.match(/^[a-zA-Z]+/);
    if (!match) {
      // Single-character control sequences: spacing, escaped literals, etc.
      const ch = this.remaining[0];
      if (ch === undefined) return null;
      this.remaining = this.remaining.slice(1);
      if (Object.hasOwn(SPACING, ch)) return SPACING[ch]!;
      if (ch === "{" || ch === "}" || ch === "%" || ch === "$" || ch === "#" || ch === "&" || ch === "_") {
        return ch;
      }
      if (ch === "|") return "‖";
      return null;
    }
    const name = match[0];
    this.remaining = this.remaining.slice(name.length);

    switch (name) {
      case "begin": return this.environment();
      case "frac":
      case "dfrac":
      case "tfrac":
      case "cfrac": {
        const numerator = this.compactArgument();
        const denominator = this.compactArgument();
        if (numerator === null || denominator === null) return null;
        this.fractionBase = true;
        return `(${numerator})/(${denominator})`;
      }
      case "sqrt": return this.root();
      case "binom":
      case "dbinom":
      case "tbinom": {
        const total = this.compactArgument();
        const chosen = this.compactArgument();
        this.fractionBase = false;
        if (total === null || chosen === null) return null;
        return `(${total} choose ${chosen})`;
      }
      case "mod":
      case "bmod":
      case "pmod": {
        // Unlike the other function names, these stand between two operands.
        const gap = this.afterSpace ? "" : " ";
        this.remaining = this.remaining.replace(/^\s+/, "");
        if (name !== "pmod") return `${gap}mod `;
        const modulus = this.compactArgument();
        this.fractionBase = false;
        return modulus === null ? null : `${gap}(mod ${modulus})`;
      }
      case "not": {
        // Unicode has a character of its own for most negated relations.
        const relation = this.compactArgument();
        if (relation === null) return null;
        const negated = `${relation}\u0338`.normalize("NFC");
        return [...negated].length === 1 ? negated : null;
      }
      case "displaystyle":
      case "textstyle":
      case "limits":
      case "nolimits":
        return "";
      case "text":
      case "textbf":
      case "textit":
      case "textrm":
      case "textnormal":
      case "mbox":
        return this.literalGroup();
      case "operatorname": {
        if (this.remaining[0] === "*") this.remaining = this.remaining.slice(1);
        return this.literalGroup();
      }
      // The final answer of a worked solution. The box itself is not drawn.
      case "boxed":
      case "mathcal":
      case "boldsymbol":
      case "bold":
      case "mathrm":
      case "mathbf":
      case "mathit":
      case "mathsf":
      case "mathtt": {
        return this.compactArgument();
      }
      case "mathbb": {
        const arg = this.compactArgument();
        if (arg === null) return null;
        return Object.hasOwn(BLACKBOARD, arg) ? BLACKBOARD[arg]! : null;
      }
      case "overline": {
        const arg = this.compactArgument();
        if (arg === null || !/^[A-Za-z0-9]+$/.test(arg)) return null;
        return arg.replace(/./g, "$&\u0305");
      }
      case "hat":
      case "widehat":
      case "bar":
      case "tilde":
      case "vec":
      case "dot":
      case "ddot": {
        const arg = this.compactArgument();
        if (arg === null || [...arg].length !== 1) return null;
        const accent = {
          hat: "\u0302", widehat: "\u0302", bar: "\u0304", tilde: "\u0303",
          vec: "\u20d7", dot: "\u0307", ddot: "\u0308",
        }[name]!;
        return arg + accent;
      }
      case "left":
      case "middle":
      case "right":
      case "big":
      case "bigl":
      case "bigr":
      case "Big":
      case "Bigl":
      case "Bigr":
      case "bigg":
      case "biggl":
      case "biggr":
        return this.delimiter();
      default: {
        if (Object.hasOwn(SPACING, name)) return SPACING[name]!;
        if (FUNCTIONS.has(name)) return name;
        if (Object.hasOwn(SYMBOLS, name)) return SYMBOLS[name]!;
        if (Object.hasOwn(DELIMITERS, name)) return DELIMITERS[name]!;
        return null;
      }
    }
  }
}

/** Convert one LaTeX formula to Unicode, or `null` if it is not fully supported. */
function renderFormula(source: string): string | null {
  if (source.length === 0 || source.length >= MAX_MATH_BYTES) return null;
  try {
    return new MathParser(source).render();
  } catch {
    return null;
  }
}

/** Is the backslash/dollar at `index` escaped by an odd run of backslashes? */
function isEscaped(text: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) count++;
  return count % 2 === 1;
}

/** Find the entire bare environment before rendering, so an unsupported outer
 * expression cannot have its nested matrices converted piecemeal. */
function bareEnvironment(source: string): string | null {
  let depth = 0;
  for (const token of source.matchAll(/\\(begin|end)\{([a-zA-Z]+\*?)\}/g)) {
    if (depth === 0 && (token.index !== 0 || !MATH_ENVIRONMENTS.has(token[2]!))) return null;
    if (isEscaped(source, token.index)) continue;
    depth += token[1] === "begin" ? 1 : -1;
    if (depth === 0) return source.slice(0, token.index + token[0].length);
  }
  return null;
}

/**
 * Spans that must never be scanned for math: fenced code blocks, inline code,
 * and link/image destinations. Returns sorted, non-overlapping [start, end)
 * ranges into `text`.
 */
/** Fenced code ranges in `text`, and whether a fence is still open at its end. */
function fenceScan(text: string): { ranges: Array<[number, number]>; open: boolean } {
  const ranges: Array<[number, number]> = [];
  // A closer must use the same character and at least the opening run's
  // length. Unclosed fences extend through EOF (including streaming output).
  let openFence: { start: number; run: string } | undefined;
  const lines = /[^\n]+(?:\n|$)|\n/g;
  for (let line = lines.exec(text); line; line = lines.exec(text)) {
    const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(line[0]);
    if (!match) continue;
    const run = match[1]!;
    const info = match[2]!;
    if (openFence) {
      if (run[0] === openFence.run[0] && run.length >= openFence.run.length && /^[ \t]*$/.test(info)) {
        ranges.push([openFence.start, line.index + line[0].length]);
        openFence = undefined;
      }
    } else if (run[0] !== "`" || !info.includes("`")) {
      openFence = { start: line.index, run };
    }
  }
  if (openFence) ranges.push([openFence.start, text.length]);
  return { ranges, open: openFence !== undefined };
}

/**
 * Whether the math pre-pass sees `text` as ending inside an unclosed code fence.
 * Marked may close that fence earlier (at the end of a list item), so text after
 * it is still protected from math in a whole render.
 */
export function endsInsideCodeFence(text: string): boolean {
  return fenceScan(text).open;
}

function protectedRanges(text: string): Array<[number, number]> {
  const ranges = fenceScan(text).ranges;
  // Inline code spans: runs of backticks balanced by the same count.
  const inline = /(`+)(?:[^`]|(?!\1)`)*?\1/g;
  for (let m = inline.exec(text); m; m = inline.exec(text)) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  // Markdown link/image destinations: [label](dest).
  const link = /!?\[[^\]]*\]\([^)]*\)/g;
  for (let m = link.exec(text); m; m = link.exec(text)) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  // Merge overlaps so a single peek-ahead pointer stays monotonic.
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** Whether `text` contains a display-math opener outside code and link destinations. */
export function hasUnprotectedDisplayMathDelimiter(text: string): boolean {
  const ranges = protectedRanges(text);
  let rangeIndex = 0;
  for (let i = 0; i < text.length; i++) {
    while (rangeIndex < ranges.length && ranges[rangeIndex]![1] <= i) rangeIndex++;
    const range = ranges[rangeIndex];
    if (range && i >= range[0]) {
      i = range[1] - 1;
      continue;
    }
    // Inline $…$ and \(…\) never span a newline, so they cannot pair across a
    // settled block boundary. Only display delimiters require a whole render.
    if ((text.startsWith("$$", i) || text.startsWith("\\[", i) || text.startsWith("\\begin{", i)) && !isEscaped(text, i)) {
      return true;
    }
  }
  return false;
}

const DELIMS: Array<{ open: string; close: string; display: boolean }> = [
  { open: "$$", close: "$$", display: true },
  { open: "\\[", close: "\\]", display: true },
  { open: "\\(", close: "\\)", display: false },
  { open: "$", close: "$", display: false },
];

/**
 * Replace LaTeX math spans in `text` with their Unicode rendering, leaving code,
 * links, and unsupported formulas untouched. This runs *before* markdown parsing
 * so the dollar delimiters never reach `marked`. The optional callback protects
 * converted text from subsequent Markdown interpretation.
 */
export function renderMathInMarkdown(
  text: string,
  protect: (rendered: string) => string = (rendered) => rendered,
): string {
  if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[") && !text.includes("\\begin{")) {
    return text;
  }
  const ranges = protectedRanges(text);
  let rangeIndex = 0;
  let out = "";
  let i = 0;

  while (i < text.length) {
    // Skip past any protected range that starts at or before the cursor.
    while (rangeIndex < ranges.length && ranges[rangeIndex]![1] <= i) rangeIndex++;
    const range = ranges[rangeIndex];
    if (range && i >= range[0] && i < range[1]) {
      out += text.slice(i, range[1]);
      i = range[1];
      continue;
    }

    const rest = text.slice(i);
    if (rest.startsWith("\\begin{") && !isEscaped(text, i)) {
      const limit = Math.min(range?.[0] ?? text.length, i + MAX_MATH_BYTES - 1);
      const env = bareEnvironment(text.slice(i, limit));
      if (env) {
        out += protect(renderFormula(env) ?? env);
        i += env.length;
        continue;
      }
    }
    const delim = DELIMS.find((d) => rest.startsWith(d.open));
    if (!delim || isEscaped(text, i)) {
      out += text[i];
      i++;
      continue;
    }

    const contentStart = i + delim.open.length;
    const body = text.slice(contentStart);
    // `$x$` must not fire on a bare `$5` (price) etc. — require non-space/non-paren start.
    if (delim.open === "$" && /^[\s({]/.test(body)) {
      out += text[i];
      i++;
      continue;
    }

    // Find the matching closer that is not escaped and not inside a protected range.
    let closeAt = -1;
    let searchFrom = contentStart;
    while (true) {
      const found = text.indexOf(delim.close, searchFrom);
      if (found < 0) break;
      if (isEscaped(text, found)) {
        searchFrom = found + 1;
        continue;
      }
      // Reject a closer that falls inside a later protected range.
      let inProtected = false;
      for (let r = rangeIndex; r < ranges.length && ranges[r]![0] < found + delim.close.length; r++) {
        if (ranges[r]![0] <= found && found < ranges[r]![1]) { inProtected = true; break; }
      }
      if (inProtected) { searchFrom = found + 1; continue; }
      closeAt = found;
      break;
    }

    if (closeAt < 0) {
      // Unterminated delimiter — emit literally and move on.
      out += text[i];
      i++;
      continue;
    }

    const formula = text.slice(contentStart, closeAt);
    // Inline `$...$` spanning a newline is almost always a false positive.
    if (!delim.display && formula.includes("\n")) {
      out += text[i];
      i++;
      continue;
    }
    // A closer cannot follow whitespace or precede an alphanumeric character.
    // This keeps prices like `$5 and $10` literal while allowing closed `$3$`.
    if (delim.open === "$") {
      const next = text[closeAt + delim.close.length];
      if (next && /[A-Za-z0-9]/.test(next)) {
        out += text[i];
        i++;
        continue;
      }
      if (/\s$/.test(formula)) {
        out += text[i];
        i++;
        continue;
      }
    }

    const rendered = renderFormula(formula);
    if (rendered === null) {
      // Unsupported: keep the whole span verbatim, including delimiters.
      const span = text.slice(i, closeAt + delim.close.length);
      // In particular, Markdown would otherwise collapse \\ row breaks.
      out += formula.includes("\\begin{") ? protect(span) : span;
      i = closeAt + delim.close.length;
      continue;
    }

    out += protect(rendered);
    i = closeAt + delim.close.length;
  }

  return out;
}
