import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "../tools/registry.js";
import { MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_OUTPUT_LINES } from "../utils/tool-output.js";
import { editNotebookTool, readNotebookTool } from "../tools/notebook.js";

vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>(), readFile: vi.fn(), writeFile: vi.fn() }));
vi.mock("../utils/temp-output.js", () => ({ MAX_SAVED_OUTPUT_BYTES: 0, tempOutputManager: { create: () => { throw new Error("Test only"); } } }));

const path = resolve("fixture.ipynb");
const mockRead = vi.mocked(readFile);
const mockWrite = vi.mocked(writeFile);

const notebook = {
  cells: [
    { cell_type: "markdown", source: ["# Notes\n"] },
    {
      cell_type: "code",
      source: ["print(value)\n", "value"],
      outputs: [
        { output_type: "stream", text: ["printed value\n"] },
        { output_type: "execute_result", data: { "text/plain": ["result value"] } },
      ],
    },
    { cell_type: "code", source: ["pass"], outputs: [] },
    { cell_type: "code", source: ["value = 1"] },
  ],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
};

beforeEach(() => {
  mockRead.mockReset().mockResolvedValue(JSON.stringify(notebook));
  mockWrite.mockReset();
});

describe("read_notebook", () => {
  it("includes stream and plain-text output by default and with true", async () => {
    const result = await readNotebookTool.execute({ path });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("  Output:");
    expect(result.output).not.toContain("(Showing cells");
    expect(result.output).toContain("printed value");
    expect(result.output).toContain("result value");
    expect(await readNotebookTool.execute({ path, include_outputs: true })).toEqual(result);
  });

  it("reads notebook source and cached output stored as strings", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify({
      ...notebook,
      cells: [
        { ...notebook.cells[0], source: "# Notes\nSecond line" },
        {
          ...notebook.cells[1],
          outputs: [
            { output_type: "stream", name: "stdout", text: "first\nsecond\n" },
            { output_type: "execute_result", execution_count: 1, metadata: {}, data: { "text/plain": "result" } },
          ],
        },
      ],
    }));

    const result = await readNotebookTool.execute({ path });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("--- Cell 1 [markdown] ---\n# Notes\nSecond line");
    expect(result.output).toContain("--- Cell 2 [code] ---\nprint(value)\nvalue");
    expect(result.output).toContain("  Output:\n  first\nsecond\n\n  result");
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("shows saved exception output in order without running anything", async () => {
    mockRead.mockResolvedValue(JSON.stringify({
      ...notebook,
      cells: [
        notebook.cells[0],
        {
          cell_type: "code",
          source: ["print('before')\n", "1 / 0"],
          outputs: [
            { output_type: "stream", name: "stdout", text: ["before\n"] },
            {
              output_type: "error",
              ename: "ZeroDivisionError",
              evalue: "division by zero",
              traceback: ["\u001b[0;31mZeroDivisionError\u001b[0m Traceback (most recent call last)"],
            },
          ],
        },
        { cell_type: "code", source: ["raise"], outputs: [{ output_type: "error", ename: "RuntimeError", evalue: "" }] },
        { cell_type: "code", source: ["raise"], outputs: [{ output_type: "error", evalue: "only a message" }] },
        { cell_type: "code", source: ["raise"], outputs: [{ output_type: "error", ename: 7, evalue: null }] },
      ],
    }));

    const result = await readNotebookTool.execute({ path });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("--- Cell 2 [code] ---\nprint('before')\n1 / 0\n  Output:\n  before\n\n  ZeroDivisionError: division by zero\n");
    expect(result.output).toContain("--- Cell 3 [code] ---\nraise\n  Output:\n  RuntimeError\n");
    expect(result.output).toContain("--- Cell 4 [code] ---\nraise\n  Output:\n  only a message\n");
    expect(result.output).toContain("--- Cell 5 [code] ---\nraise\n  Output:\n  Error (no name or message saved)\n");
    expect(result.output).not.toContain("Traceback");

    const ranged = await readNotebookTool.execute({ path, start_cell: 2, end_cell: 2, cell_type: "code" });
    expect(ranged.output).toContain("ZeroDivisionError: division by zero");
    expect(ranged.output).not.toContain("RuntimeError");
    expect((await readNotebookTool.execute({ path, include_outputs: false })).output).not.toMatch(/Output:|ZeroDivisionError/);
    expect((await readNotebookTool.execute({ path, cell_type: "markdown" })).output).not.toContain("ZeroDivisionError");
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("omits cached outputs while preserving source, original indices, and the file", async () => {
    const result = await readNotebookTool.execute({ path, include_outputs: false });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("--- Cell 1 [markdown] ---\n# Notes");
    expect(result.output).toContain("--- Cell 2 [code] ---\nprint(value)\nvalue");
    expect(result.output).toContain("--- Cell 3 [code] ---\npass");
    expect(result.output).toContain("--- Cell 4 [code] ---\nvalue = 1");
    expect(result.output).not.toMatch(/Output:|printed value|result value/);
    expect(mockRead).toHaveBeenCalledExactlyOnceWith(path, "utf-8");
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it.each(["false", 0, null])("rejects a non-boolean value: %s", async (value) => {
    const result = await readNotebookTool.execute({ path, include_outputs: value });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("include_outputs must be a boolean");
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("retains empty-notebook and invalid-file behavior with outputs disabled", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify({ ...notebook, cells: [] }));
    expect(await readNotebookTool.execute({ path, include_outputs: false })).toEqual({
      output: "",
      isError: false,
    });
    mockRead.mockResolvedValueOnce("{broken");
    const invalid = await readNotebookTool.execute({ path, include_outputs: false });
    expect(invalid.isError).toBe(true);
    expect(invalid.output).toContain("Failed to read notebook:");
  });
});

describe("read_notebook cell range", () => {
  it.each([
    [{ start_cell: 2, end_cell: 3 }, [2, 3]],
    [{ start_cell: 3 }, [3, 4]],
    [{ end_cell: 2 }, [1, 2]],
    [{ start_cell: 2, end_cell: 99 }, [2, 3, 4]],
  ] as const)("selects original cell numbers for %j", async (bounds, numbers) => {
    const result = await readNotebookTool.execute({ path, ...bounds });
    expect(result.isError).toBe(false);
    expect([...result.output.matchAll(/^--- Cell (\d+) /gm)].map((m) => Number(m[1]))).toEqual(numbers);
    expect(result.output.includes("printed value")).toBe(numbers.some((n) => n === 2));
    expect(result.output).toMatch(new RegExp(`\\(Showing cells ${numbers[0]}-${numbers.at(-1)} of 4\\.\\)$`));
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("composes with source-only mode", async () => {
    const result = await readNotebookTool.execute({ path, start_cell: 2, end_cell: 2, include_outputs: false });
    expect(result.output).toContain("--- Cell 2 [code] ---\nprint(value)\nvalue");
    expect(result.output).not.toMatch(/Cell [134]|Output:/);
  });

  it.each([
    { start_cell: 0 }, { start_cell: "1" }, { start_cell: 1.5 },
    { end_cell: -1 }, { end_cell: null }, { end_cell: Number.MAX_SAFE_INTEGER + 1 },
    { start_cell: 3, end_cell: 2 },
  ])("rejects invalid bounds %j before opening the notebook", async (bounds) => {
    expect((await readNotebookTool.execute({ path, ...bounds })).isError).toBe(true);
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("reports a start beyond the notebook and explicit ranges on empty notebooks", async () => {
    const beyond = await readNotebookTool.execute({ path, start_cell: 5 });
    expect(beyond.isError).toBe(true);
    expect(beyond.output).toMatch(/5.*4/);
    mockRead.mockResolvedValueOnce(JSON.stringify({ ...notebook, cells: [] }));
    expect((await readNotebookTool.execute({ path, end_cell: 2 })).output).toMatch(/no cells/i);
  });
});

describe("read_notebook cell metadata", () => {
  it("includes selected cell metadata only when requested", async () => {
    const fixture = { ...notebook, metadata: { unrelated: true }, cells: notebook.cells.map((cell, index) => (
      { ...cell, metadata: { tags: [`cell-${index + 1}`] } }
    )) };
    mockRead.mockResolvedValue(JSON.stringify(fixture));
    expect((await readNotebookTool.execute({ path, start_cell: 2, end_cell: 2 })).output).not.toContain("Metadata");
    const result = await readNotebookTool.execute({ path, start_cell: 2, end_cell: 2, include_metadata: true, include_outputs: false });
    expect(result.output).toContain('Metadata:\n  {"tags":["cell-2"]}');
    expect(result.output).not.toMatch(/cell-[134]|printed value|unrelated/);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("bounds the serialized metadata by bytes", async () => {
    mockRead.mockResolvedValue(JSON.stringify({ cells: [{ ...notebook.cells[0], metadata: { large: "中".repeat(800) } }] }));
    const result = await readNotebookTool.execute({ path, include_metadata: true });
    expect(result.output).toContain("Omitted: metadata exceeds 2000 bytes or nesting limit.");
    expect(result.output).not.toContain("中");
  });

  it("rejects non-boolean metadata options before reading", async () => {
    expect(await readNotebookTool.execute({ path, include_metadata: null })).toMatchObject({ isError: true });
    expect(mockRead).not.toHaveBeenCalled();
  });
});

it("omits deeply nested metadata without failing the cell read", async () => {
  const nested = '['.repeat(6000) + '0' + ']'.repeat(6000);
  mockRead.mockResolvedValue(`{"cells":[{"cell_type":"markdown","source":["notes"],"metadata":{"nested":${nested}}}]}`);
  const result = await readNotebookTool.execute({ path, include_metadata: true });
  expect(result).toMatchObject({ isError: false });
  expect(result.output).toContain("notes");
  expect(result.output).toContain("nesting limit");
});

it("keeps many metadata-bearing cells within registry output limits", async () => {
  const cells = Array.from({ length: 520 }, () => ({
    cell_type: "markdown", source: ["notes"], metadata: { payload: "x".repeat(150) },
  }));
  mockRead.mockResolvedValue(JSON.stringify({ cells }));
  const registry = new ToolRegistry();
  registry.register(readNotebookTool);
  const result = await registry.execute("read_notebook", { path, include_metadata: true });
  expect(result.isError).toBe(false);
  expect(result.output).toContain("Notebook output truncated");
  expect(result.output).not.toContain("--- Cell 520");
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
  expect(result.output.split("\n").length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_LINES);
});

describe("read_notebook execution count", () => {
  it("shows execution count for code cells when include_execution_count is true", async () => {
    const notebookWithCount = {
      ...notebook,
      cells: [
        notebook.cells[0],
        {
          ...notebook.cells[1],
          execution_count: 7,
        },
        { cell_type: "code", source: ["pass"], execution_count: null },
        { cell_type: "code", source: ["value = 1"] },
      ],
    };
    mockRead.mockResolvedValueOnce(JSON.stringify(notebookWithCount));

    const result = await readNotebookTool.execute({
      path,
      include_execution_count: true,
    });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("(execution count: 7)");
    expect(result.output).toContain("(execution count: none)");
    expect(mockRead).toHaveBeenCalledTimes(1);
  });

  it("leaves markdown/raw headers unannotated when include_execution_count is true", async () => {
    const notebookWithCount = {
      ...notebook,
      cells: [
        { cell_type: "markdown", source: ["# Notes\n"], execution_count: 7 },
        {
          ...notebook.cells[1],
          cell_type: "markdown",
          execution_count: 7,
        },
        { cell_type: "raw", source: ["raw content\n"], execution_count: 7 },
      ],
    };
    mockRead.mockResolvedValueOnce(JSON.stringify(notebookWithCount));

    const result = await readNotebookTool.execute({
      path,
      include_execution_count: true,
    });
    expect(result.isError).toBe(false);
    expect(result.output).not.toContain("(execution count:");
    expect(result.output).toContain("--- Cell 1 [markdown] ---");
    expect(result.output).toContain("--- Cell 2 [markdown] ---");
    expect(result.output).toContain("--- Cell 3 [raw] ---");
    expect(mockRead).toHaveBeenCalledTimes(1);
  });

  it("composes with include_outputs: false", async () => {
    const notebookWithCount = {
      ...notebook,
      cells: [
        notebook.cells[0],
        {
          ...notebook.cells[1],
          execution_count: 7,
        },
        { cell_type: "code", source: ["pass"], execution_count: null },
        { cell_type: "code", source: ["value = 1"] },
      ],
    };
    mockRead.mockResolvedValueOnce(JSON.stringify(notebookWithCount));

    const result = await readNotebookTool.execute({
      path,
      include_execution_count: true,
      include_outputs: false,
    });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("(execution count: 7)");
    expect(result.output).not.toContain("  Output:");
    expect(mockRead).toHaveBeenCalledTimes(1);
  });

  it("rejects non-boolean include_execution_count before readFile", async () => {
    const nonBooleanValues = ["false", 0, null];
    for (const value of nonBooleanValues) {
      const result = await readNotebookTool.execute({ path, include_execution_count: value });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("include_execution_count must be a boolean");
    }
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("default call output is unchanged without include_execution_count", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(notebook));
    const result = await readNotebookTool.execute({ path });
    expect(result.isError).toBe(false);
    expect(result.output).not.toContain("(execution count:");
    expect(mockRead).toHaveBeenCalledTimes(1);
  });
});

describe("read_notebook cell type filter", () => {
  const mixedNotebook = {
    ...notebook,
    cells: [
      notebook.cells[0],
      { cell_type: "raw", source: ["Export note\n", "Leave as written."] },
      notebook.cells[1],
      { cell_type: "raw", source: "Outside the requested range" },
    ],
  };

  it("reads raw cells within an inclusive range using their original cell numbers", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(mixedNotebook));

    expect(await readNotebookTool.execute({ path, cell_type: "raw", start_cell: 1, end_cell: 2 })).toEqual({
      output: "--- Cell 2 [raw] ---\nExport note\nLeave as written.\n\n(Showing cells 1-2 of 4.)",
      isError: false,
    });
    expect(readNotebookTool.schema.inputSchema).toMatchObject({
      properties: { cell_type: { enum: expect.arrayContaining(["raw"]) } },
    });
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("reports when the selected range contains no raw cells", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(mixedNotebook));

    expect(await readNotebookTool.execute({ path, cell_type: "raw", start_cell: 3, end_cell: 3 })).toEqual({
      output: "No raw cells in the selected range.", isError: false,
    });
  });

  it("keeps original cell numbers and composes with range and output selection", async () => {
    const result = await readNotebookTool.execute({ path, cell_type: "code", start_cell: 1, end_cell: 3, include_outputs: false });
    expect(result.isError).toBe(false);
    expect([...result.output.matchAll(/^--- Cell (\d+) /gm)].map((match) => match[1])).toEqual(["2", "3"]);
    expect(result.output).not.toContain("printed value");
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("preserves all cells in all mode and describes an empty filtered range", async () => {
    expect(await readNotebookTool.execute({ path, cell_type: "all" })).toEqual(await readNotebookTool.execute({ path }));
    expect(await readNotebookTool.execute({ path, cell_type: "markdown", start_cell: 2 })).toEqual({
      output: "No markdown cells in the selected range.", isError: false,
    });
  });

  it("rejects unsupported cell types before reading", async () => {
    expect(await readNotebookTool.execute({ path, cell_type: "unknown" })).toMatchObject({ isError: true });
    expect(mockRead).not.toHaveBeenCalled();
  });
});

describe("edit_notebook execution state", () => {
  const statefulNotebook = {
    cells: [
      {
        cell_type: "markdown",
        metadata: { section: "intro" },
        source: ["# Notes\n"],
      },
      {
        cell_type: "code",
        execution_count: 7,
        metadata: { collapsed: false },
        source: ["x = 1\n", "x"],
        outputs: [
          { output_type: "execute_result", execution_count: 7, data: { "text/plain": ["1"] } },
        ],
      },
      {
        cell_type: "code",
        execution_count: 8,
        metadata: { keep: true },
        source: ["y = 2"],
        outputs: [
          { output_type: "stream", text: ["2\n"] },
        ],
      },
    ],
    metadata: { kernelspec: { name: "python3" } },
    nbformat: 4,
    nbformat_minor: 5,
  };

  function writtenNotebook() {
    expect(mockWrite).toHaveBeenCalledOnce();
    const [, content] = mockWrite.mock.calls[0]!;
    return JSON.parse(String(content));
  }

  it("resets execution_count and outputs when editing a code cell while preserving metadata and other cells", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(statefulNotebook));

    const result = await editNotebookTool.execute({ path, cell: 2, source: "x = 2\nx" });

    expect(result.isError).toBe(false);
    const updated = writtenNotebook();
    expect(updated.cells[1]).toEqual({
      cell_type: "code",
      execution_count: null,
      metadata: { collapsed: false },
      source: ["x = 2\n", "x"],
      outputs: [],
    });
    expect(updated.cells[0]).toEqual(statefulNotebook.cells[0]);
    expect(updated.cells[2]).toEqual(statefulNotebook.cells[2]);
    expect(updated.metadata).toEqual(statefulNotebook.metadata);
  });

  it("initializes execution_count to null and outputs to empty when converting a markdown cell to code", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(statefulNotebook));

    const result = await editNotebookTool.execute({ path, cell: 1, source: "print(1)", cell_type: "code" });

    expect(result.isError).toBe(false);
    const updated = writtenNotebook();
    expect(updated.cells[0]).toEqual({
      cell_type: "code",
      execution_count: null,
      metadata: { section: "intro" },
      source: ["print(1)"],
      outputs: [],
    });
    expect(updated.cells[1]).toEqual(statefulNotebook.cells[1]);
    expect(updated.cells[2]).toEqual(statefulNotebook.cells[2]);
  });

  it("removes outputs and execution_count when converting a code cell to markdown", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(statefulNotebook));

    const result = await editNotebookTool.execute({ path, cell: 2, source: "## Explanation", cell_type: "markdown" });

    expect(result.isError).toBe(false);
    const updated = writtenNotebook();
    expect(updated.cells[1]).toEqual({
      cell_type: "markdown",
      metadata: { collapsed: false },
      source: ["## Explanation"],
    });
    expect("outputs" in updated.cells[1]).toBe(false);
    expect("execution_count" in updated.cells[1]).toBe(false);
    expect(updated.cells[2]).toEqual(statefulNotebook.cells[2]);
    expect(updated.metadata).toEqual(statefulNotebook.metadata);
  });

  it.each([
    { from: "code", cell: 2, metadata: { collapsed: false } },
    { from: "markdown", cell: 1, metadata: { section: "intro" } },
  ])("converts a $from cell to raw, keeping metadata and dropping code-only fields", async ({ cell, metadata }) => {
    mockRead.mockResolvedValueOnce(JSON.stringify(statefulNotebook));

    const result = await editNotebookTool.execute({ path, cell, source: "---\ntitle: x", cell_type: "raw" });

    expect(result.isError).toBe(false);
    const updated = writtenNotebook();
    expect(updated.cells[cell - 1]).toEqual({ cell_type: "raw", metadata, source: ["---\n", "title: x"] });
    updated.cells.forEach((other: unknown, i: number) => {
      if (i !== cell - 1) expect(other).toEqual(statefulNotebook.cells[i]);
    });
  });

  it("offers raw as a cell_type", () => {
    const { cell_type } = editNotebookTool.schema.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(cell_type!.enum).toEqual(["code", "markdown", "raw"]);
  });
});

describe("read_notebook oversized cell content", () => {
  const marker = "[Notebook output truncated. Request a narrower cell range.]";

  it.each([{}, { start_cell: 1, end_cell: 1 }])("keeps the visible prefix of a single oversized string source (%j)", async (range) => {
    const source = 'print("visible prefix")\n' + "#".repeat(45_000);
    mockRead.mockResolvedValueOnce(JSON.stringify({ cells: [{ cell_type: "code", source }] }));
    const result = await readNotebookTool.execute({ path, ...range });
    expect(result.isError).toBe(false);
    expect(result.output.startsWith('--- Cell 1 [code] ---\nprint("visible prefix")\n###')).toBe(true);
    expect(result.output.endsWith(`\n${marker}`)).toBe(true);
    expect(Buffer.byteLength(result.output)).toBe(MAX_TOOL_OUTPUT_BYTES);
  });

  it("stops at the line budget inside a single chunk", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify({ cells: [{ cell_type: "markdown", source: "line\n".repeat(5_000) }] }));
    const result = await readNotebookTool.execute({ path });
    expect(result.output.endsWith(`\n${marker}`)).toBe(true);
    expect(result.output.split("\n")).toHaveLength(MAX_TOOL_OUTPUT_LINES);
  });

  it("does not split a multibyte character at the byte budget", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify({ cells: [{ cell_type: "markdown", source: "中".repeat(20_000) }] }));
    const result = await readNotebookTool.execute({ path });
    expect(result.output).not.toContain("\uFFFD");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    expect(result.output.endsWith(`中\n${marker}`)).toBe(true);
  });
});

describe("read_notebook combined options", () => {
  it("composes metadata with cell type filtering and execution counts", async () => {
    const fixture = { cells: [
      { cell_type: "markdown", source: ["# Notes\n"], metadata: { tags: ["skip"] } },
      { cell_type: "code", source: ["value"], execution_count: 3, metadata: { tags: ["keep"] } },
    ] };
    mockRead.mockResolvedValueOnce(JSON.stringify(fixture));
    expect(await readNotebookTool.execute({ path, cell_type: "code", include_metadata: true, include_execution_count: true })).toEqual({
      output: '--- Cell 2 [code] (execution count: 3) ---\nvalue\n  Metadata:\n  {"tags":["keep"]}\n',
      isError: false,
    });
  });
});

describe("read_notebook index_only", () => {
  const indexNotebook = {
    ...notebook,
    cells: [
      { cell_type: "markdown", source: ["# Notes\n"], metadata: { section: "intro" } },
      {
        cell_type: "code",
        execution_count: 7,
        metadata: { tags: ["important"] },
        source: ["print(value)\n", "value"],
        outputs: [{ output_type: "stream", text: ["printed value\n"] }],
      },
      { cell_type: "raw", source: ["Raw directive"] },
      { cell_type: "code", source: ["x = 1"], execution_count: null },
    ],
  };

  it("exposes index_only in the schema and preserves default reads with false", async () => {
    expect(readNotebookTool.schema.inputSchema).toMatchObject({
      properties: { index_only: { type: "boolean" } },
    });
    expect(await readNotebookTool.execute({ path, index_only: false })).toEqual(
      await readNotebookTool.execute({ path }),
    );
  });

  it("lists cell numbers and types without sources, outputs, metadata, or execution counts", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(indexNotebook));

    const result = await readNotebookTool.execute({
      path,
      index_only: true,
      include_outputs: true,
      include_metadata: true,
      include_execution_count: true,
    });

    expect(result).toEqual({
      output: "Cell 1 [markdown]\nCell 2 [code]\nCell 3 [raw]\nCell 4 [code]\n",
      isError: false,
    });
    expect(result.output).not.toMatch(/# Notes|print\(value\)|printed value|Metadata|execution count/);
  });

  it("honors range and cell_type filters with original one-based cell numbers", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify(indexNotebook));

    expect(await readNotebookTool.execute({
      path,
      index_only: true,
      start_cell: 2,
      end_cell: 4,
      cell_type: "code",
    })).toEqual({
      output: "Cell 2 [code]\nCell 4 [code]\n\n(Showing cells 2-4 of 4.)",
      isError: false,
    });
  });

  it("preserves empty, out-of-range, and empty filtered range messages", async () => {
    mockRead.mockResolvedValueOnce(JSON.stringify({ ...notebook, cells: [] }));
    expect(await readNotebookTool.execute({ path, index_only: true })).toEqual({ output: "", isError: false });

    mockRead.mockResolvedValueOnce(JSON.stringify({ ...notebook, cells: [] }));
    expect((await readNotebookTool.execute({ path, index_only: true, end_cell: 2 })).output).toMatch(/no cells/i);

    mockRead.mockResolvedValueOnce(JSON.stringify(indexNotebook));
    const beyond = await readNotebookTool.execute({ path, index_only: true, start_cell: 6 });
    expect(beyond.isError).toBe(true);
    expect(beyond.output).toMatch(/6.*4/);

    mockRead.mockResolvedValueOnce(JSON.stringify(indexNotebook));
    expect(await readNotebookTool.execute({
      path,
      index_only: true,
      cell_type: "raw",
      start_cell: 1,
      end_cell: 2,
    })).toEqual({
      output: "No raw cells in the selected range.",
      isError: false,
    });
  });

  it.each(["true", 1, null])("rejects non-boolean index_only value %s before reading", async (value) => {
    const result = await readNotebookTool.execute({ path, index_only: value });
    expect(result).toEqual({ output: "index_only must be a boolean", isError: true });
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("respects the output line and byte cap on very large notebooks", async () => {
    const cells = Array.from({ length: 2_500 }, (_, idx) => ({
      cell_type: idx % 2 === 0 ? "code" : "markdown",
      source: [`# cell ${idx + 1}`],
    }));
    mockRead.mockResolvedValueOnce(JSON.stringify({ cells }));

    const result = await readNotebookTool.execute({ path, index_only: true });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("[Notebook output truncated. Request a narrower cell range.]");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    expect(result.output.split("\n").length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_LINES);
  });
});
