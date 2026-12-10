import { resolve } from "node:path";
import { formatDuration } from "../components/status-bar.js";

/** Tools whose successful result means a file on disk was changed. */
const FILE_EDIT_TOOLS = new Set(["write_file", "edit_file", "edit_notebook"]);

/**
 * Counts what one turn did, for the line shown when it finishes. The counts
 * are display-only: nothing here is sent to the model or exported.
 */
export class TurnActivity {
  toolCalls = 0;
  private readonly editedFiles = new Set<string>();

  /** Record one finished tool call; a successful write or edit adds its file. */
  recordToolResult(toolName: string, input: Record<string, unknown> | undefined, isError: boolean | undefined): void {
    this.toolCalls++;
    const path = input?.path;
    if (!isError && FILE_EDIT_TOOLS.has(toolName) && typeof path === "string" && path) {
      this.editedFiles.add(resolve(path));
    }
  }

  get filesEdited(): number {
    return this.editedFiles.size;
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The summary line for a finished turn, e.g. `Done in 2m 14s · 9 tool calls · 3 files edited`,
 * or `Stopped after 41.0s · 2 tool calls` for a cancelled or failed one.
 * Returns undefined for turns that used no tools, which get no summary.
 */
export function formatTurnSummary(activity: TurnActivity, durationMs: number, stopped: boolean): string | undefined {
  if (activity.toolCalls === 0) return undefined;
  const parts = [
    `${stopped ? "Stopped after" : "Done in"} ${formatDuration(durationMs)}`,
    plural(activity.toolCalls, "tool call", "tool calls"),
  ];
  if (activity.filesEdited > 0) parts.push(plural(activity.filesEdited, "file edited", "files edited"));
  return parts.join(" · ");
}
