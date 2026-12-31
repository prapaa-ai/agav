import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({
  readFile: null as null | ((path: string) => void),
  writeFile: null as null | ((real: typeof writeFile, ...args: Parameters<typeof writeFile>) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      fsHooks.readFile?.(String(args[0]));
      return actual.readFile(...args);
    }) as typeof actual.readFile,
    writeFile: (...args: Parameters<typeof actual.writeFile>) =>
      fsHooks.writeFile ? fsHooks.writeFile(actual.writeFile, ...args) : actual.writeFile(...args),
  };
});

import { editFileTool } from "../tools/file-edit.js";
import { fileWriteTool } from "../tools/file-write.js";
import { editNotebookTool } from "../tools/notebook.js";
import { getUndoStack, performUndo } from "../utils/undo.js";

/** Root can write a read-only file, and Windows has no such mode. */
const cannotLockFiles = process.platform === "win32" || process.getuid?.() === 0;
const onWindows = process.platform === "win32";

function failure(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated failure`), { code });
}

describe("undo after a write that failed", () => {
  let dir: string;
  let changed: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agav-undo-failed-"));
    changed = join(dir, "changed.txt");
    await writeFile(changed, "before");
    await write(changed, "after");
  });

  afterEach(async () => {
    fsHooks.readFile = null;
    fsHooks.writeFile = null;
    while (await performUndo()) {
      // drain shared module state
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function write(path: string, content: string): Promise<void> {
    const result = await fileWriteTool.execute({ path, content });
    expect(result.isError).toBe(false);
  }

  /** Every write fails before it touches the file. */
  function denyWrites(): void {
    fsHooks.writeFile = async () => {
      throw failure("EACCES");
    };
  }

  /** The next write leaves `prefix` in the file and then fails; later writes work again. */
  function cutNextWriteShort(prefix: Buffer): void {
    fsHooks.writeFile = async (real, path) => {
      fsHooks.writeFile = null;
      await real(path, prefix);
      throw failure("ENOSPC");
    };
  }

  async function expectUndoRevertsTheChangeBefore(): Promise<void> {
    fsHooks.readFile = null;
    fsHooks.writeFile = null;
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

  it.skipIf(onWindows).each([
    ["exists", "target.txt"],
    ["is missing too", join("missing", "target.txt")],
  ])("does not write through a link whose target is missing and whose directory %s", async (_, target) => {
    const link = join(dir, "link.txt");
    const destination = join(dir, target);
    await symlink(destination, link);

    const result = await fileWriteTool.execute({ path: link, content: "text" });

    expect(result.isError).toBe(true);
    expect(result.output).toContain("symbolic link");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(destination);
    await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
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

  it("does not write when the read for the snapshot is denied", async () => {
    const file = join(dir, "file.txt");
    await writeFile(file, "kept");
    const writes: unknown[] = [];
    fsHooks.readFile = (path) => {
      if (path === file) throw failure("EACCES");
    };
    fsHooks.writeFile = async (_, path) => {
      writes.push(path);
    };

    const result = await fileWriteTool.execute({ path: file, content: "text" });

    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("EACCES: simulated failure") });
    expect(writes).toEqual([]);
    await expectUndoRevertsTheChangeBefore();
    expect(await readFile(file, "utf8")).toBe("kept");
  });

  it("records nothing when the write is denied", async () => {
    const file = join(dir, "file.txt");
    await writeFile(file, "kept");
    denyWrites();

    const result = await fileWriteTool.execute({ path: file, content: "text" });

    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("EACCES: simulated failure") });
    expect(await readFile(file, "utf8")).toBe("kept");
    await expectUndoRevertsTheChangeBefore();
  });

  it("reads the file once for the diff and the snapshot", async () => {
    const reads: string[] = [];
    fsHooks.readFile = (path) => {
      reads.push(path);
    };

    const result = await fileWriteTool.execute({ path: changed, content: "later" });

    expect(reads).toEqual([changed]);
    expect(result.output).toBe(changed);
    expect(result.diffLines?.length).toBeGreaterThan(0);
  });

  it("keeps all entries of a full stack", async () => {
    // The first of the twenty changes is the one from beforeEach.
    const files = Array.from({ length: 19 }, (_, i) => join(dir, `file-${i}.txt`));
    for (const file of files) await write(file, "created");
    const full = getUndoStack();
    expect(full.map(({ path }) => path)).toEqual([changed, ...files]);

    // The same path as the oldest entry, which must not be taken for the failed one.
    denyWrites();
    expect((await fileWriteTool.execute({ path: changed, content: "text" })).isError).toBe(true);
    fsHooks.writeFile = null;

    expect(getUndoStack()).toEqual(full);
    for (const file of [...files].reverse()) {
      expect(await performUndo()).toMatchObject({ path: file, deleted: true });
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expectUndoRevertsTheChangeBefore();
  });

  it("drops only the oldest entry for the twenty-first change", async () => {
    const files = Array.from({ length: 20 }, (_, i) => join(dir, `file-${i}.txt`));
    for (const file of files) await write(file, "created");

    expect(getUndoStack().map(({ path }) => path)).toEqual(files);
  });

  it("restores the bytes after a write that was cut short", async () => {
    const file = join(dir, "partial.txt");
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    await writeFile(file, bytes);
    cutNextWriteShort(Buffer.from("te"));

    const result = await fileWriteTool.execute({ path: file, content: "text" });

    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("ENOSPC: simulated failure") });
    expect(await readFile(file, "utf8")).toBe("te");
    expect(getUndoStack().map(({ path }) => path)).toEqual([changed, file]);
    await performUndo();
    expect(await readFile(file)).toEqual(bytes);
    await expectUndoRevertsTheChangeBefore();
  });

  it("deletes a new file whose write was cut short", async () => {
    const file = join(dir, "new.txt");
    cutNextWriteShort(Buffer.from("te"));

    expect((await fileWriteTool.execute({ path: file, content: "text" })).isError).toBe(true);

    expect(await performUndo()).toMatchObject({ path: file, deleted: true });
    await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    await expectUndoRevertsTheChangeBefore();
  });

  it("keeps the snapshot when the file cannot be read after the failure", async () => {
    const file = join(dir, "file.txt");
    await writeFile(file, "whole text");
    fsHooks.writeFile = async () => {
      fsHooks.readFile = () => {
        throw failure("EIO");
      };
      throw failure("ENOSPC");
    };

    const result = await fileWriteTool.execute({ path: file, content: "text" });
    fsHooks.readFile = null;
    fsHooks.writeFile = null;

    expect(result.output).toContain("ENOSPC: simulated failure");
    expect(getUndoStack().map(({ path }) => path)).toEqual([changed, file]);
  });

  it("records nothing for an edit of every match that failed", async () => {
    const file = join(dir, "file.txt");
    const bytes = Buffer.from("one two one two one\n");
    await writeFile(file, bytes);
    denyWrites();

    const result = await editFileTool.execute({ path: file, old_string: "one", new_string: "three", replace_all: true });

    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("EACCES: simulated failure") });
    expect(await readFile(file)).toEqual(bytes);
    await expectUndoRevertsTheChangeBefore();
  });

  it("records nothing for an edit of a notebook that failed", async () => {
    const file = join(dir, "notebook.ipynb");
    const notebook = {
      cells: [{ cell_type: "code", metadata: {}, source: ["print(1)"], outputs: [], execution_count: 1 }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    };
    const bytes = Buffer.from(JSON.stringify(notebook, null, 1) + "\n");
    await writeFile(file, bytes);
    const attempts: unknown[] = [];
    fsHooks.writeFile = async (_, path) => {
      attempts.push(path);
      throw failure("EACCES");
    };

    const result = await editNotebookTool.execute({ path: file, cell: 1, source: "print(2)" });

    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("EACCES: simulated failure") });
    expect(attempts).toEqual([file]);
    expect(await readFile(file)).toEqual(bytes);
    await expectUndoRevertsTheChangeBefore();
  });
});
