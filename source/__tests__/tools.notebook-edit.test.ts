import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { editNotebookTool } from "../tools/notebook.js";
import { getUndoStack, performUndo } from "../utils/undo.js";

const code = (source: string) => ({ cell_type: "code", execution_count: 1, metadata: {}, outputs: [], source: [source] });
// As Jupyter saves it: one space of indentation and a newline at the end.
const original = JSON.stringify(
  { cells: [code("a = 1"), code("b = 2"), code("c = 3")], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1,
) + "\n";

let dir: string;
let path: string;
const sources = async () =>
  (JSON.parse(await readFile(path, "utf-8")) as { cells: Array<{ source: string[] }> }).cells.map((cell) => cell.source.join(""));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agav-notebook-edit-"));
  path = join(dir, "analysis.ipynb");
  await writeFile(path, original);
});
afterEach(async () => {
  while (await performUndo()) { /* drain shared snapshots before removing files */ }
  await rm(dir, { recursive: true, force: true });
});

describe("edit_notebook on a file", () => {
  it("keeps every edit of a parallel batch", async () => {
    const results = await Promise.all([1, 2, 3].map((cell) =>
      editNotebookTool.execute({ path, cell, source: `edited ${cell}` })));
    expect(results.map((result) => result.isError)).toEqual([false, false, false]);
    expect(await sources()).toEqual(["edited 1", "edited 2", "edited 3"]);
  });

  it("can be undone one edit at a time", async () => {
    await editNotebookTool.execute({ path, cell: 1, source: "a = 10" });
    await editNotebookTool.execute({ path, cell: 2, source: "b = 20" });
    expect(getUndoStack().map((entry) => entry.tool)).toEqual(["edit_notebook", "edit_notebook"]);

    await performUndo();
    expect(await sources()).toEqual(["a = 10", "b = 2", "c = 3"]);
    await performUndo();
    expect(await readFile(path, "utf-8")).toBe(original);
  });

  it.each(["\n", ""])("keeps the end of the file %j", async (end) => {
    await writeFile(path, original.trimEnd() + end);
    await editNotebookTool.execute({ path, cell: 3, source: "c = 30" });
    expect(await readFile(path, "utf-8")).toMatch(end ? /\}\n$/ : /\}$/);
  });

  it.each(["x", 1.5, undefined, 0, 4])("changes nothing for cell %s", async (cell) => {
    const result = await editNotebookTool.execute({ path, cell, source: "z" });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/^(cell must be a whole number|Cell index out of range)/);
    expect(await readFile(path, "utf-8")).toBe(original);
    expect(getUndoStack()).toEqual([]);
  });
});
