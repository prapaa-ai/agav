export interface ExitSessionSummary {
  sessionName?: string;
  durationMs: number;
  turns: number;
  filesEdited: number;
  inputTokens: number;
  outputTokens: number;
}

const FILE_EDIT_TOOLS = new Set(["write_file", "edit_file", "edit_notebook"]);

/** True when a completed tool call edited or wrote a workspace file. */
export function isFileEditTool(toolName: string): boolean {
  return FILE_EDIT_TOOLS.has(toolName);
}

function formatSummaryDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalSeconds = Math.floor(clamped / 1000);
  if (totalSeconds < 1) return "<1s";
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function formatCompactTokens(n: number): string {
  if (n < 1_000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1_000;
    return k >= 10 ? `${Math.round(k)}k` : `${Number(k.toFixed(1))}k`;
  }
  const m = n / 1_000_000;
  return m >= 10 ? `${Math.round(m)}m` : `${Number(m.toFixed(1))}m`;
}

/**
 * Format a compact one-line session summary for interactive exit output.
 * Returns null when the session has no turns.
 */
export function formatExitSessionSummary(summary: ExitSessionSummary): string | null {
  if (summary.turns <= 0) return null;

  const trimmedName = summary.sessionName?.trim();
  const parts: string[] = [
    trimmedName ? `Session "${trimmedName}"` : "Session",
    formatSummaryDuration(summary.durationMs),
    `${summary.turns} ${summary.turns === 1 ? "turn" : "turns"}`,
  ];

  if (summary.filesEdited > 0) {
    parts.push(`${summary.filesEdited} ${summary.filesEdited === 1 ? "file" : "files"} edited`);
  }

  if (summary.inputTokens > 0 || summary.outputTokens > 0) {
    parts.push(`${formatCompactTokens(summary.inputTokens)} ↑ ${formatCompactTokens(summary.outputTokens)} ↓`);
  }

  return parts.join(" · ");
}
