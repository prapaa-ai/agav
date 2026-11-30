import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ToolDefinition, ToolResult } from "./types.js";

function isCellBound(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type NotebookText = string | string[];

interface NotebookCell {
  cell_type: string;
  source: NotebookText;
  execution_count?: number | null;
  outputs?: Array<{ text?: NotebookText; output_type?: string; data?: Record<string, NotebookText> }>;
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
        include_outputs: {
          type: "boolean",
          description: "Include cached execution outputs (default: true).",
        },
        include_execution_count: {
          type: "boolean",
          description:
            "Annotate code cells with their saved execution count, or a no-count label when null (default: false).",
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
    const includeOutputs = input.include_outputs;
    if (includeOutputs !== undefined && typeof includeOutputs !== "boolean") {
      return { output: "include_outputs must be a boolean", isError: true };
    }
    const includeExecCount = input.include_execution_count;
    if (includeExecCount !== undefined && typeof includeExecCount !== "boolean") {
      return { output: "include_execution_count must be a boolean", isError: true };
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
      const lines: string[] = [];

      for (let i = first - 1; i < last; i++) {
        const cell = nb.cells[i]!;
        if (filterType && cell.cell_type !== filterType) continue;
        const src = notebookText(cell.source);
        lines.push(`--- Cell ${i + 1} [${cell.cell_type}]${includeExecCount === true && cell.cell_type === "code" ? ` (execution count: ${typeof cell.execution_count === "number" ? cell.execution_count : "none"})` : ""} ---`);
        lines.push(src);

        if (includeOutputs !== false && cell.outputs && cell.outputs.length > 0) {
          lines.push("  Output:");
          for (const out of cell.outputs) {
            if (out.text !== undefined) lines.push("  " + notebookText(out.text));
            if (out.data?.["text/plain"] !== undefined) {
              lines.push("  " + notebookText(out.data["text/plain"]));
            }
          }
        }
        lines.push("");
      }

      if (filterType && lines.length === 0) {
        return { output: `No ${filterType} cells in the selected range.`, isError: false };
      }
      if (hasRange) lines.push(`(Showing cells ${first}-${last} of ${nb.cells.length}.)`);
      return { output: lines.join("\n"), isError: false };
    } catch (err) {
      return { output: `Failed to read notebook: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};

function notebookText(value: NotebookText): string {
  return typeof value === "string" ? value : value.join("");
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
        cell_type: { type: "string", enum: ["code", "markdown"], description: "Optional: change cell type" },
      },
      required: ["path", "cell", "source"],
    },
  },

  async execute(input): Promise<ToolResult> {
    const filePath = resolve(String(input.path));
    const cellIdx = Number(input.cell) - 1;
    const newSource = String(input.source);

    try {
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

      // Reset execution state on edited code cells and remove code-only fields on markdown cells.
      if (cell.cell_type === "code") {
        cell.outputs = [];
        cell.execution_count = null;
      } else if (cell.cell_type === "markdown") {
        delete cell.outputs;
        delete cell.execution_count;
      }

      await writeFile(filePath, JSON.stringify(nb, null, 1), "utf-8");
      return { output: `Updated cell ${cellIdx + 1} in ${filePath}`, isError: false };
    } catch (err) {
      return { output: `Failed to edit notebook: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};
