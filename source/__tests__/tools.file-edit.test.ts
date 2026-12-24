import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editFileTool } from "../tools/file-edit.js";
import { computeDiff } from "../utils/diff.js";
import { pushUndo } from "../utils/undo.js";

vi.mock("../utils/undo.js", () => ({ pushUndo: vi.fn().mockResolvedValue(undefined) }));

const original = "first\n  target\nsecond\n  target\n";
let temp: string;
let path: string;
beforeEach(async () => {
  vi.clearAllMocks();
  temp = await mkdtemp(join(tmpdir(), "agav-file-edit-"));
  path = join(temp, "sample.txt");
  await writeFile(path, original);
});
afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

describe("edit_file occurrence selection", () => {
  it("replaces the selected exact match and reports its line in the diff", async () => {
    const result = await editFileTool.execute({ path, old_string: "  target", new_string: "  fixed", occurrence: 2 });
    expect(result.isError).toBe(false);
    expect(await readFile(path, "utf-8")).toBe("first\n  target\nsecond\n  fixed\n");
    expect(result.diffLines).toEqual(expect.arrayContaining([
      { type: "remove", lineNo: 4, text: "  target" },
      { type: "add", lineNo: 4, text: "  fixed" },
    ]));
    expect(pushUndo).toHaveBeenCalledExactlyOnceWith(path, "edit_file");
  });

  it.each([undefined, 0, -1, 2.5, "2", null, 3, Number.MAX_SAFE_INTEGER + 1])(
    "rejects ambiguous, invalid or out-of-range selection %s without writing",
    async (occurrence) => {
      const result = await editFileTool.execute({ path, old_string: "  target", new_string: "  fixed", occurrence });
      expect(result.isError).toBe(true);
      expect(await readFile(path, "utf-8")).toBe(original);
      expect(pushUndo).not.toHaveBeenCalled();
    },
  );

  it("preserves the unique-match default and handles an empty replacement", async () => {
    const result = await editFileTool.execute({ path, old_string: "second\n", new_string: "" });
    expect(result.isError).toBe(false);
    expect(await readFile(path, "utf-8")).toBe("first\n  target\n  target\n");
  });

  it.each([
    "total=$$price",
    "s.replace(/[.*]/g, '\\\\$&')",
    "IFS=$'\\n'",
    "['$`', '$1', '$<name>']",
  ])("writes %s as is, with and without occurrence", async (newString) => {
    for (const occurrence of [undefined, 1]) {
      await writeFile(path, original);
      const result = await editFileTool.execute({ path, old_string: "second", new_string: newString, occurrence });
      expect(result.isError).toBe(false);
      expect(await readFile(path, "utf-8")).toBe(`first\n  target\n${newString}\n  target\n`);
      expect(result.diffLines).toEqual(expect.arrayContaining([{ type: "add", lineNo: 3, text: newString }]));
    }
  });
});

describe("edit_file replace_all", () => {
  it("replaces every match in one write with one undo entry, the full diff and the count", async () => {
    const result = await editFileTool.execute({ path, old_string: "  target", new_string: "  $& fixed", replace_all: true });
    const updated = "first\n  $& fixed\nsecond\n  $& fixed\n";
    expect(result).toEqual({
      output: `${path} (replaced 2 occurrences)`, isError: false, diffLines: computeDiff(original, updated),
    });
    expect(await readFile(path, "utf-8")).toBe(updated);
    expect(pushUndo).toHaveBeenCalledExactlyOnceWith(path, "edit_file");
  });

  it("does not match again inside the replacement", async () => {
    const result = await editFileTool.execute({ path, old_string: "second", new_string: "second second", replace_all: true });
    expect(result.output).toBe(`${path} (replaced 1 occurrence)`);
    expect(await readFile(path, "utf-8")).toBe("first\n  target\nsecond second\n  target\n");
  });

  it.each([
    [{ replace_all: true, occurrence: 1 }, "replace_all and occurrence cannot be used together"],
    [{ replace_all: "true" }, "replace_all must be a boolean"],
    [{ replace_all: true, old_string: "missing" }, "String not found"],
    [{ replace_all: false }, "Found 2 occurrences"],
  ])("rejects %o without writing", async (extra, message) => {
    const result = await editFileTool.execute({ path, old_string: "  target", new_string: "  fixed", ...extra });
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining(message) });
    expect(await readFile(path, "utf-8")).toBe(original);
    expect(pushUndo).not.toHaveBeenCalled();
  });
});
