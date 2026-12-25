export interface DiffLine {
  type: "add" | "remove" | "context" | "separator";
  lineNo?: number;
  text: string;
}

export function countDiffChanges(lines: readonly DiffLine[]) {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.type === "add") added++;
    if (line.type === "remove") removed++;
  }
  return { added, removed };
}

export const MAX_LCS_CELLS = 4_000_000;

export function computeDiff(
  oldStr: string,
  newStr: string,
  contextLines = 3,
): DiffLine[] {
  if (oldStr === newStr) return [];

  const oldLines = oldStr.split("\n");
  const newLines = newStr.split("\n");

  const minLen = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  if (prefix === oldLines.length && prefix === newLines.length) {
    return [];
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  const ctxCount = Math.max(0, contextLines);
  const prefixStart = Math.max(0, prefix - ctxCount);
  const ops: Op[] = [];

  for (let i = prefixStart; i < prefix; i++) {
    ops.push({ type: "equal", oldLineNo: i + 1, newLineNo: i + 1, text: oldLines[i]! });
  }

  if (oldMid.length === 0 || newMid.length === 0 || oldMid.length * newMid.length > MAX_LCS_CELLS) {
    for (let i = 0; i < oldMid.length; i++) {
      ops.push({ type: "delete", oldLineNo: prefix + i + 1, newLineNo: 0, text: oldMid[i]! });
    }
    for (let j = 0; j < newMid.length; j++) {
      ops.push({ type: "insert", oldLineNo: 0, newLineNo: prefix + j + 1, text: newMid[j]! });
    }
  } else {
    const lcs = buildLCS(oldMid, newMid);
    const midOps = buildOps(oldMid, newMid, lcs, prefix);
    for (const op of midOps) {
      ops.push(op);
    }
  }

  const suffixCount = Math.min(suffix, ctxCount);
  const oldSuffixStart = oldLines.length - suffix;
  const newSuffixStart = newLines.length - suffix;
  for (let i = 0; i < suffixCount; i++) {
    ops.push({
      type: "equal",
      oldLineNo: oldSuffixStart + i + 1,
      newLineNo: newSuffixStart + i + 1,
      text: newLines[newSuffixStart + i]!,
    });
  }

  return buildHunks(ops, contextLines);
}

export function computeEditDiff(
  fileContent: string,
  oldString: string,
  newString: string,
  contextLines = 3,
): DiffLine[] {
  return computeEditDiffAt(fileContent, oldString, newString, fileContent.indexOf(oldString), contextLines);
}

/** Count non-overlapping exact matches and locate the requested one. */
export function findEditOccurrence(fileContent: string, oldString: string, occurrence: number): { position: number; count: number } {
  let position = -1;
  let count = 0;
  if (!oldString) return { position, count };
  for (let offset = fileContent.indexOf(oldString); offset !== -1; offset = fileContent.indexOf(oldString, offset + oldString.length)) {
    count++;
    if (count === occurrence) position = offset;
  }
  return { position, count };
}

/** Replace the matches findEditOccurrence counts, taking newString literally. */
export function replaceAllMatches(fileContent: string, oldString: string, newString: string): string {
  if (!oldString) return fileContent;
  return fileContent.split(oldString).join(newString);
}

export function computeEditDiffAt(
  fileContent: string,
  oldString: string,
  newString: string,
  pos: number,
  contextLines = 3,
): DiffLine[] {
  if (pos === -1) return [];
  const allLines = fileContent.split("\n");

  const beforeChange = fileContent.slice(0, pos);
  const startLine = beforeChange.split("\n").length - 1;

  const oldLines = oldString.split("\n");
  const newLines = newString.split("\n");
  const endLine = startLine + oldLines.length;

  const result: DiffLine[] = [];

  const ctxStart = Math.max(0, startLine - contextLines);
  if (ctxStart > 0) {
    result.push({ type: "separator", text: "..." });
  }

  // Context before — use old line numbers
  for (let i = ctxStart; i < startLine; i++) {
    result.push({ type: "context", lineNo: i + 1, text: allLines[i]! });
  }

  // Removed lines — old line numbers
  for (let i = 0; i < oldLines.length; i++) {
    result.push({ type: "remove", lineNo: startLine + i + 1, text: oldLines[i]! });
  }

  // Added lines — new line numbers (adjusted for the size change)
  for (let i = 0; i < newLines.length; i++) {
    result.push({ type: "add", lineNo: startLine + i + 1, text: newLines[i]! });
  }

  // Context after — use new line numbers (shifted by size delta)
  const delta = newLines.length - oldLines.length;
  const ctxEnd = Math.min(allLines.length, endLine + contextLines);
  for (let i = endLine; i < ctxEnd; i++) {
    result.push({ type: "context", lineNo: i + 1 + delta, text: allLines[i]! });
  }

  if (ctxEnd < allLines.length) {
    result.push({ type: "separator", text: "..." });
  }

  return result;
}

type Op = {
  type: "equal" | "insert" | "delete";
  oldLineNo: number;
  newLineNo: number;
  text: string;
};

function buildLCS(a: string[], b: string[]): number[][] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array(n + 1).fill(0) as number[],
  );

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i]![j] = dp[i - 1]![j - 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
  }
  return dp;
}

/**
 * `lineOffset` is the number of leading lines stripped before diffing. Those lines are
 * identical in both versions, so the same offset turns positions in `a` and `b` into
 * full-file line numbers for the old and the new file alike.
 */
function buildOps(a: string[], b: string[], dp: number[][], lineOffset = 0): Op[] {
  const ops: Op[] = [];
  let i = a.length;
  let j = b.length;

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      ops.push({ type: "equal", oldLineNo: i + lineOffset, newLineNo: j + lineOffset, text: a[i - 1]! });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      ops.push({ type: "insert", oldLineNo: 0, newLineNo: j + lineOffset, text: b[j - 1]! });
      j--;
    } else {
      ops.push({ type: "delete", oldLineNo: i + lineOffset, newLineNo: 0, text: a[i - 1]! });
      i--;
    }
  }
  ops.reverse();
  return ops;
}

function buildHunks(ops: Op[], contextLines: number): DiffLine[] {
  const changes: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== "equal") changes.push(i);
  }

  if (changes.length === 0) return [];

  const visible = new Set<number>();
  for (const idx of changes) {
    for (
      let j = Math.max(0, idx - contextLines);
      j <= Math.min(ops.length - 1, idx + contextLines);
      j++
    ) {
      visible.add(j);
    }
  }

  const result: DiffLine[] = [];
  let lastShown = -1;

  for (let i = 0; i < ops.length; i++) {
    if (!visible.has(i)) continue;

    if (lastShown !== -1 && i - lastShown > 1) {
      result.push({ type: "separator", text: "..." });
    }

    const op = ops[i]!;
    if (op.type === "equal") {
      result.push({ type: "context", lineNo: op.newLineNo, text: op.text });
    } else if (op.type === "delete") {
      result.push({ type: "remove", lineNo: op.oldLineNo, text: op.text });
    } else {
      result.push({ type: "add", lineNo: op.newLineNo, text: op.text });
    }

    lastShown = i;
  }

  return result;
}
