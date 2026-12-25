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

describe("edit_file on a file that is not UTF-8", () => {
  const latin1 = Buffer.from("caf\xe9 1\nth\xe9 2\nprice 3\n", "latin1");

  it("changes only the edited bytes", async () => {
    await writeFile(path, latin1);
    const result = await editFileTool.execute({ path, old_string: "price 3", new_string: "price 4" });
    expect(result.isError).toBe(false);
    expect((await readFile(path)).toString("latin1")).toBe("caf\xe9 1\nth\xe9 2\nprice 4\n");
    expect(result.diffLines).toEqual(expect.arrayContaining([{ type: "context", lineNo: 2, text: "th\xe9 2" }]));
  });

  it("edits text as read_file shows it with encoding latin1", async () => {
    await writeFile(path, latin1);
    const result = await editFileTool.execute({ path, old_string: "caf\xe9", new_string: "cr\xeape" });
    expect(result.isError).toBe(false);
    expect((await readFile(path)).toString("latin1")).toBe("cr\xeape 1\nth\xe9 2\nprice 3\n");
  });

  it("keeps the bytes of another encoding", async () => {
    // "Цена" (price) in Windows-1251.
    const cyrillic = Buffer.from([0xd6, 0xe5, 0xed, 0xe0]);
    await writeFile(path, Buffer.concat([cyrillic, Buffer.from(" = 3\n")]));
    await editFileTool.execute({ path, old_string: "= 3", new_string: "= 4" });
    expect(await readFile(path)).toEqual(Buffer.concat([cyrillic, Buffer.from(" = 4\n")]));
  });

  it("refuses text that the file cannot hold", async () => {
    await writeFile(path, latin1);
    const result = await editFileTool.execute({ path, old_string: "price 3", new_string: "price 3 \u20ac" });
    expect(result).toEqual({ output: expect.stringContaining("not a UTF-8 file"), isError: true });
    expect(await readFile(path)).toEqual(latin1);
    expect(pushUndo).not.toHaveBeenCalled();
  });

  it("replaces every match and keeps the other bytes", async () => {
    await writeFile(path, Buffer.from("caf\xe9 1\nth\xe9 1\n", "latin1"));
    const result = await editFileTool.execute({ path, old_string: "\xe9 1", new_string: "\xe8 2", replace_all: true });
    expect(result).toMatchObject({ output: `${path} (replaced 2 occurrences)`, isError: false });
    expect(await readFile(path)).toEqual(Buffer.from("caf\xe8 2\nth\xe8 2\n", "latin1"));
  });

  it("refuses to replace every match with text that the file cannot hold", async () => {
    await writeFile(path, latin1);
    const result = await editFileTool.execute({ path, old_string: "\xe9", new_string: "\u20ac", replace_all: true });
    expect(result).toEqual({ output: expect.stringContaining("not a UTF-8 file"), isError: true });
    expect(await readFile(path)).toEqual(latin1);
    expect(pushUndo).not.toHaveBeenCalled();
  });

  it("still writes UTF-8 with its byte order mark", async () => {
    await writeFile(path, "\ufeffcaf\u00e9 1\n");
    await editFileTool.execute({ path, old_string: "1", new_string: "2 \u20ac" });
    expect(await readFile(path, "utf-8")).toBe("\ufeffcaf\u00e9 2 \u20ac\n");
  });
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
