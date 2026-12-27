import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_OUTPUT_LINES } from "../utils/tool-output.js";
import type { ToolDefinition, ToolResult } from "./types.js";
import { pushUndo } from "../utils/undo.js";
import { withFileMutationLock } from "../utils/file-mutation-lock.js";

function isCellBound(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const MAX_CELL_METADATA_BYTES = 2_000;

function boundedCellMetadata(metadata: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  let remaining = MAX_CELL_METADATA_BYTES;
  function append(text: string): boolean {
    remaining -= Buffer.byteLength(text);
    if (remaining < 0) return false;
    parts.push(text);
    return true;
  }
  function string(value: string): boolean {
    return value.length < remaining && append(JSON.stringify(value));
  }
  function value(input: unknown, depth: number): boolean {
    if (depth > 32) return false;
    if (typeof input === "string") return string(input);
    if (input === null || typeof input === "number" || typeof input === "boolean") {
      return append(JSON.stringify(input));
    }
    if (Array.isArray(input)) {
      if (!append("[")) return false;
      for (let index = 0; index < input.length; index++) {
        if ((index > 0 && !append(",")) || !value(input[index], depth + 1)) return false;
      }
      return append("]");
    }
    if (typeof input !== "object" || !append("{")) return false;
    const object = input as Record<string, unknown>;
    let first = true;
    for (const key in object) {
      if (!Object.hasOwn(object, key)) continue;
      if ((!first && !append(",")) || !string(key) || !append(":") || !value(object[key], depth + 1)) return false;
      first = false;
    }
    return append("}");
  }
  return value(metadata, 0) ? parts.join("") : undefined;
}

type NotebookText = string | string[];

interface NotebookCell {
  cell_type: string;
  source: NotebookText;
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
  outputs?: Array<{
    text?: NotebookText;
    output_type?: string;
    data?: Record<string, NotebookText>;
    ename?: unknown;
    evalue?: unknown;
  }>;
}

interface Notebook {
  cells: NotebookCell[];
  metadata: Record<string, unknown>;
  nbformat: number;
  nbformat_minor: number;
}

export const readNotebookTool: ToolDefinition = {
  schema: {
    name: "read_notebook",
    description:
      "Read a Jupyter notebook (.ipynb) file. Returns cell types and source, plus outputs by default. Supports an inclusive cell range.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the .ipynb file" },
        start_cell: {
          type: "integer",
          minimum: 1,
          description: "First cell to include, numbered from 1 (default: 1)",
        },
        end_cell: {
          type: "integer",
          minimum: 1,
          description: "Last cell to include, numbered from 1 (default: last cell)",
        },
        cell_type: {
          type: "string",
          enum: ["all", "code", "markdown", "raw"],
          description: "Filter selected cells by type (default: all). Original cell numbers are retained.",
        },
        include_metadata: {
          type: "boolean",
          description: "Show each cell’s metadata when present, up to 2000 bytes per cell (default: false).",
        },
        include_outputs: {
          type: "boolean",
          description: "Include cached execution outputs (default: true).",
        },
        include_execution_count: {
          type: "boolean",
          description:
            "Annotate code cells with their saved execution count, or a no-count label when null (default: false).",
        },
        index_only: {
          type: "boolean",
          description:
            "List matching one-based cell numbers and types without rendering sources, outputs, metadata, or execution counts (default: false).",
        },
      },
      required: ["path"],
    },
  },

  async execute(input): Promise<ToolResult> {
    const cellType = input.cell_type;
    if (cellType !== undefined && cellType !== "all" && cellType !== "code" && cellType !== "markdown" && cellType !== "raw") {
      return { output: "cell_type must be all, code, markdown, or raw", isError: true };
    }
    const filterType = cellType === "all" ? undefined : cellType;
    const includeMetadata = input.include_metadata;
    if (includeMetadata !== undefined && typeof includeMetadata !== "boolean") {
      return { output: "include_metadata must be a boolean", isError: true };
    }
    const includeOutputs = input.include_outputs;
    if (includeOutputs !== undefined && typeof includeOutputs !== "boolean") {
      return { output: "include_outputs must be a boolean", isError: true };
    }
    const includeExecCount = input.include_execution_count;
    if (includeExecCount !== undefined && typeof includeExecCount !== "boolean") {
      return { output: "include_execution_count must be a boolean", isError: true };
    }
    const indexOnly = input.index_only;
    if (indexOnly !== undefined && typeof indexOnly !== "boolean") {
      return { output: "index_only must be a boolean", isError: true };
    }
    const { start_cell: start, end_cell: end } = input;
    if (start !== undefined && !isCellBound(start)) {
      return { output: "start_cell must be a positive safe integer", isError: true };
    }
    if (end !== undefined && !isCellBound(end)) {
      return { output: "end_cell must be a positive safe integer", isError: true };
    }
    const hasRange = start !== undefined || end !== undefined;
    const first = start ?? 1;
    if (end !== undefined && end < first) {
      return { output: "end_cell must be greater than or equal to start_cell", isError: true };
    }

    const filePath = resolve(String(input.path));
    try {
      const raw = await readFile(filePath, "utf-8");
      const nb = JSON.parse(raw) as Notebook;
      if (hasRange) {
        if (nb.cells.length === 0) return { output: "Notebook has no cells.", isError: true };
        if (first > nb.cells.length) {
          return { output: `start_cell ${first} is out of range. Notebook has ${nb.cells.length} cells.`, isError: true };
        }
      }
      const last = Math.min(end ?? nb.cells.length, nb.cells.length);
      const parts: string[] = [];
      let bytes = 0;
      let newlines = 0;
      const marker = "\n[Notebook output truncated. Request a narrower cell range.]";
      const byteLimit = MAX_TOOL_OUTPUT_BYTES - Buffer.byteLength(marker);
      // N retained newlines plus the marker's newline make N + 2 lines.
      const newlineLimit = MAX_TOOL_OUTPUT_LINES - 2;

      const options = {
        filterType,
        includeOutputs: includeOutputs !== false,
        includeMetadata: includeMetadata === true,
        includeExecCount: includeExecCount === true,
        indexOnly: indexOnly === true,
        hasRange,
      };
      for (const part of notebookParts(nb, first, last, options)) {
        // Keep the prefix that fits so one oversized chunk (e.g. a string-valued
        // cell source) still shows its beginning instead of disappearing.
        let kept = 0;
        for (const char of part) {
          const size = utf8Length(char);
          if (bytes + size > byteLimit || (char === "\n" && newlines >= newlineLimit)) {
            parts.push(part.slice(0, kept));
            return { output: parts.join("") + marker, isError: false };
          }
          bytes += size;
          if (char === "\n") newlines++;
          kept += char.length;
        }
        if (part) parts.push(part);
      }
      if (filterType && parts.length === 0) {
        return { output: `No ${filterType} cells in the selected range.`, isError: false };
      }
      return { output: parts.join(""), isError: false };
    } catch (err) {
      return { output: `Failed to read notebook: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};

function* notebookText(value: NotebookText): Generator<string> {
  if (typeof value === "string") yield value;
  else yield* value;
}

interface NotebookPartOptions {
  filterType?: string;
  includeOutputs: boolean;
  includeMetadata: boolean;
  includeExecCount: boolean;
  indexOnly: boolean;
  hasRange: boolean;
}

function* notebookParts(nb: Notebook, first: number, last: number, options: NotebookPartOptions): Generator<string> {
  let emitted = false;
  for (let i = first - 1; i < last; i++) {
    const cell = nb.cells[i]!;
    if (options.filterType && cell.cell_type !== options.filterType) continue;
    if (emitted && !options.indexOnly) yield "\n";
    emitted = true;
    if (options.indexOnly) {
      yield `Cell ${i + 1} [${cell.cell_type}]\n`;
      continue;
    }
    const count = options.includeExecCount && cell.cell_type === "code"
      ? ` (execution count: ${typeof cell.execution_count === "number" ? cell.execution_count : "none"})`
      : "";
    yield `--- Cell ${i + 1} [${cell.cell_type}]${count} ---\n`;
    yield* notebookText(cell.source);
    yield "\n";
    if (options.includeOutputs && cell.outputs?.length) {
      yield "  Output:\n";
      for (const out of cell.outputs) {
        if (out.output_type === "error") {
          yield `  ${notebookError(out.ename, out.evalue)}\n`;
          continue;
        }
        for (const text of [out.text, out.data?.["text/plain"]]) {
          if (text === undefined) continue;
          yield "  ";
          yield* notebookText(text);
          yield "\n";
        }
      }
    }
    if (options.includeMetadata && cell.metadata) {
      const metadata = boundedCellMetadata(cell.metadata);
      if (metadata !== "{}") {
        yield "  Metadata:\n";
        yield metadata === undefined
          ? "  [Omitted: metadata exceeds 2000 bytes or nesting limit.]\n"
          : `  ${metadata}\n`;
      }
    }
  }
  if (options.hasRange && emitted) yield `\n(Showing cells ${first}-${last} of ${nb.cells.length}.)`;
}

/** Saved Jupyter error output as `name: message`, tolerating missing or non-string fields. */
function notebookError(ename: unknown, evalue: unknown): string {
  const name = typeof ename === "string" ? ename : "";
  const message = typeof evalue === "string" ? evalue : "";
  if (name && message) return `${name}: ${message}`;
  return name || message || "Error (no name or message saved)";
}

function utf8Length(char: string): number {
  const code = char.codePointAt(0)!;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

export const editNotebookTool: ToolDefinition = {
  schema: {
    name: "edit_notebook",
    description:
      "Edit a cell in a Jupyter notebook. Specify cell index (1-based) and new source content.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the .ipynb file" },
        cell: { type: "number", description: "Cell index (1-based)" },
        source: { type: "string", description: "New source content for the cell" },
        cell_type: { type: "string", enum: ["code", "markdown", "raw"], description: "Optional: change cell type" },
      },
      required: ["path", "cell", "source"],
    },
  },

  async execute(input, context): Promise<ToolResult> {
    const filePath = resolve(String(input.path));
    const cellIdx = Number(input.cell) - 1;
    const newSource = String(input.source);

    if (!Number.isSafeInteger(cellIdx)) {
      return { output: "cell must be a whole number, starting at 1", isError: true };
    }

    try {
      return await withFileMutationLock(filePath, async (): Promise<ToolResult> => {
        const raw = await readFile(filePath, "utf-8");
        const nb = JSON.parse(raw) as Notebook;

        if (cellIdx < 0 || cellIdx >= nb.cells.length) {
          return { output: `Cell index out of range. Notebook has ${nb.cells.length} cells.`, isError: true };
        }

        const cell = nb.cells[cellIdx]!;
        cell.source = newSource.split("\n").map((line, i, arr) =>
          i < arr.length - 1 ? line + "\n" : line
        );

        if (input.cell_type) {
          cell.cell_type = String(input.cell_type);
        }

        // Reset execution state on edited code cells and remove code-only fields from markdown cells and cells converted to raw.
        if (cell.cell_type === "code") {
          cell.outputs = [];
          cell.execution_count = null;
        } else if (cell.cell_type === "markdown" || input.cell_type === "raw") {
          delete cell.outputs;
          delete cell.execution_count;
        }

        // Jupyter ends the file with a newline; keep it, so that an edit does not change the last line too.
        const updated = JSON.stringify(nb, null, 1) + (raw.endsWith("\n") ? "\n" : "");
        await pushUndo(filePath, "edit_notebook");
        await writeFile(filePath, updated, "utf-8");
        return { output: `Updated cell ${cellIdx + 1} in ${filePath}`, isError: false };
      }, context?.signal);
    } catch (err) {
      return { output: `Failed to edit notebook: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};
