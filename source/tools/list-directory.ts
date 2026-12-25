import { readdir, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { mapWithConcurrency } from "../utils/concurrency.js";
import type { ToolDefinition, ToolResult } from "./types.js";

const STAT_LIMIT = 16;

export const listDirectoryTool: ToolDefinition = {
  schema: {
    name: "list_directory",
    description:
      "List contents of a directory with file types and sizes. " +
      "Optionally show only files or only directories. Dot-prefixed names are skipped unless include_hidden is true. " +
      "Set directories_first to list directories before other entries.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory path to list (default: current directory)",
        },
        type: {
          type: "string",
          enum: ["all", "files", "directories"],
          description: "Entry type to include (default: all)",
        },
        include_hidden: {
          type: "boolean",
          description: "Include names starting with a dot (default: false)",
        },
        directories_first: {
          type: "boolean",
          description: "List directories before other entries, each group in alphabetical order (default: false)",
        },
        max_entries: {
          type: "integer",
          minimum: 1,
          description: "Maximum number of entries to show, applied after filtering and sorting; the number omitted is reported (default: no limit)",
        },
      },
      required: [],
    },
  },

  async execute(input): Promise<ToolResult> {
    const type = input.type;
    if (type !== undefined && type !== "all" && type !== "files" && type !== "directories") {
      return { output: "type must be all, files, or directories", isError: true };
    }
    const includeHidden = input.include_hidden;
    if (includeHidden !== undefined && typeof includeHidden !== "boolean") {
      return { output: "include_hidden must be a boolean", isError: true };
    }
    const directoriesFirst = input.directories_first;
    if (directoriesFirst !== undefined && typeof directoriesFirst !== "boolean") {
      return { output: "directories_first must be a boolean", isError: true };
    }
    const maxEntries = input.max_entries;
    if (maxEntries !== undefined && (typeof maxEntries !== "number" || !Number.isSafeInteger(maxEntries) || maxEntries <= 0)) {
      return { output: "max_entries must be a positive safe integer", isError: true };
    }
    const filter = type === "files" || type === "directories" ? type : undefined;
    const dirPath = resolve(String(input.path ?? "."));

    try {
      const entries = (await readdir(dirPath, { withFileTypes: true }))
        .filter((entry) => includeHidden || !entry.name.startsWith("."))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

      const rows = await mapWithConcurrency(entries, STAT_LIMIT, async (entry) => {
        const { name } = entry;
        if (entry.isDirectory()) return filter === "files" ? undefined : { directory: true, text: `${name}/` };
        if (entry.isFile() && filter === "directories") return;
        // Unfiltered regular files count even when stat fails. Defer their sizes until after truncation.
        if (entry.isFile() && !filter) return { directory: false, text: name, needsSize: true };
        try {
          // Follow symlinks and exclude unreadable entries from filtered results.
          const info = await stat(join(dirPath, name));
          if (info.isDirectory()) return filter === "files" ? undefined : { directory: true, text: `${name}/` };
          if (!filter || (filter === "files" && info.isFile())) {
            return { directory: false, text: `${name}  ${formatSize(info.size)}` };
          }
        } catch {
          if (!filter) return { directory: false, text: name };
        }
      });

      const visible = rows.filter((row) => row !== undefined);
      if (visible.length === 0) {
        return { output: filter ? `No ${filter} found.` : "Directory is empty.", isError: false };
      }
      if (directoriesFirst) visible.sort((a, b) => Number(b.directory) - Number(a.directory));

      const output = await mapWithConcurrency(visible.slice(0, maxEntries), STAT_LIMIT, async (row) => {
        if (!row.needsSize) return row.text;
        try {
          const info = await stat(join(dirPath, row.text));
          return `${row.text}  ${formatSize(info.size)}`;
        } catch {
          return row.text;
        }
      });
      const omitted = visible.length - output.length;
      if (omitted > 0) {
        output.push(`... ${omitted} more ${omitted === 1 ? "entry" : "entries"} omitted (max_entries: ${maxEntries})`);
      }

      return { output: output.join("\n"), isError: false };
    } catch (err) {
      return {
        output: `Failed to list ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

/** Format byte counts into compact terminal-friendly units for directory listings. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}
