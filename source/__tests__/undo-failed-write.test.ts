import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { editFileTool } from "../tools/file-edit.js";
import { fileWriteTool } from "../tools/file-write.js";
import { discardUnchangedUndo, getUndoStack, performUndo, pushUndo } from "../utils/undo.js";

/** Root can write a read-only file, and Windows has no such mode. */
const cannotLockFiles = process.platform === "win32" || process.getuid?.() === 0;

describe("undo after a write that failed", () => {
  let dir: string;
  let changed: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agav-undo-failed-"));
    changed = join(dir, "changed.txt");
    await writeFile(changed, "before");
    const result = await fileWriteTool.execute({ path: changed, content: "after" });
    expect(result.isError).toBe(false);
  });

  afterEach(async () => {
    while (await performUndo()) {
      // drain shared module state
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function expectUndoRevertsTheChangeBefore(): Promise<void> {
    expect(getUndoStack().map(({ path }) => path)).toEqual([changed]);
    await performUndo();
    expect(await readFile(changed, "utf8")).toBe("before");
  }

  it("reverts the change before a write to a directory", async () => {
    const directory = join(dir, "directory");
    await mkdir(directory);

    const result = await fileWriteTool.execute({ path: directory, content: "text" });

    expect(result.isError).toBe(true);
    await expectUndoRevertsTheChangeBefore();
  });

  it.skipIf(process.platform === "win32")("reverts the change before a new file that could not be created", async () => {
    const link = join(dir, "link.txt");
    await symlink(join(dir, "missing", "target.txt"), link);

    const result = await fileWriteTool.execute({ path: link, content: "text" });

    expect(result.isError).toBe(true);
    await expectUndoRevertsTheChangeBefore();
  });

  it.skipIf(cannotLockFiles)("reverts the change before an edit of a read-only file", async () => {
    const locked = join(dir, "locked.txt");
    await writeFile(locked, "old text");
    await chmod(locked, 0o444);

    const result = await editFileTool.execute({ path: locked, old_string: "old", new_string: "new" });

    expect(result.isError).toBe(true);
    await expectUndoRevertsTheChangeBefore();
  });

  it.skipIf(cannotLockFiles)("does not write a file that it could not restore", async () => {
    const unreadable = join(dir, "unreadable.txt");
    await writeFile(unreadable, "kept");
    await chmod(unreadable, 0o200);

    const result = await fileWriteTool.execute({ path: unreadable, content: "text" });

    expect(result.isError).toBe(true);
    await chmod(unreadable, 0o600);
    expect(await readFile(unreadable, "utf8")).toBe("kept");
    await expectUndoRevertsTheChangeBefore();
  });

  it("keeps the entry of a write that was cut short", async () => {
    const partial = join(dir, "partial.txt");
    await writeFile(partial, "whole text");
    await pushUndo(partial, "write_file");
    await writeFile(partial, "who");

    await discardUnchangedUndo(partial);

    await performUndo();
    expect(await readFile(partial, "utf8")).toBe("whole text");
  });
});
