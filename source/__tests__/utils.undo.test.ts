import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({
  writeFile: null as null | ((real: typeof writeFile, ...args: Parameters<typeof writeFile>) => Promise<void>),
  unlink: null as null | ((real: typeof unlink, ...args: Parameters<typeof unlink>) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) =>
      fsHooks.writeFile ? fsHooks.writeFile(actual.writeFile, ...args) : actual.writeFile(...args),
    unlink: (...args: Parameters<typeof actual.unlink>) =>
      fsHooks.unlink ? fsHooks.unlink(actual.unlink, ...args) : actual.unlink(...args),
  };
});

import { getUndoStack, hasUndo, performUndo, performUndoAt, previewUndoAt, pushUndo } from "../utils/undo.js";

describe("utils/undo", () => {
  /** Directories created by these tests, removed after each one. */
  const tempDirs: string[] = [];

  beforeEach(async () => {
    while (await performUndo()) {
      // drain shared module state
    }
  });

  afterEach(async () => {
    fsHooks.writeFile = null;
    fsHooks.unlink = null;
    try {
      while (await performUndo()) {
        // drain shared module state
      }
    } finally {
      // Drain first: undoing writes inside a deleted directory would fail.
      await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
    }
  });

  /** Creates a temporary directory that `afterEach` removes. */
  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("restores the bytes of a file that is not UTF-8", async () => {
    const file = join(await tempDir("agav-undo-"), "note.txt");
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    await writeFile(file, bytes);

    await pushUndo(file, "write_file");
    await writeFile(file, "after", "utf8");
    expect(await previewUndoAt(0)).toMatchObject({ restore: "caf\xe9\n", current: "after" });
    await performUndo();

    expect(await readFile(file)).toEqual(bytes);
  });

  it("captures file contents and restores them on undo", async () => {
    const dir = await tempDir("agav-undo-");
    const file = join(dir, "note.txt");
    await writeFile(file, "before", "utf8");

    await pushUndo(file, "file-write");
    await writeFile(file, "after", "utf8");

    expect(hasUndo()).toBe(true);
    expect(getUndoStack()).toHaveLength(1);

    const restored = await performUndo();

    expect(restored?.path).toBe(file);
    expect(restored?.tool).toBe("file-write");
    await expect(readFile(file, "utf8")).resolves.toBe("before");
    expect(hasUndo()).toBe(false);
  });

  it("records new file creation and deletes on undo", async () => {
    const dir = await tempDir("agav-undo-new-");
    const file = join(dir, "new-file.txt");

    await pushUndo(file, "write_file");
    await writeFile(file, "created", "utf8");

    expect(hasUndo()).toBe(true);
    expect(getUndoStack()).toHaveLength(1);

    const restored = await performUndo();
    expect(restored?.path).toBe(file);
    expect(restored?.deleted).toBe(true);

    const { access } = await import("node:fs/promises");
    await expect(access(file)).rejects.toThrow();
  });

  it("keeps only the most recent 20 undo entries", async () => {
    const dir = await tempDir("agav-undo-cap-");

    for (let i = 0; i < 21; i++) {
      const file = join(dir, `file-${i}.txt`);
      await writeFile(file, `content-${i}`, "utf8");
      await pushUndo(file, `tool-${i}`);
    }

    const stack = getUndoStack();
    expect(stack).toHaveLength(20);
    expect(stack[0]?.tool).toBe("tool-1");
    expect(stack.at(-1)?.tool).toBe("tool-20");
  });

  it("reverts only the entry at the given index", async () => {
    const dir = await tempDir("agav-undo-at-");
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const file = join(dir, `file-${i}.txt`);
      await writeFile(file, `before-${i}`, "utf8");
      await pushUndo(file, `tool-${i}`);
      await writeFile(file, `after-${i}`, "utf8");
      files.push(file);
    }

    const restored = await performUndoAt(0);

    expect(restored?.tool).toBe("tool-0");
    await expect(readFile(files[0]!, "utf8")).resolves.toBe("before-0");
    await expect(readFile(files[1]!, "utf8")).resolves.toBe("after-1");
    await expect(readFile(files[2]!, "utf8")).resolves.toBe("after-2");
    expect(getUndoStack().map((e) => e.tool)).toEqual(["tool-1", "tool-2"]);
  });

  it("returns null for an out-of-range index without touching the stack", async () => {
    const dir = await tempDir("agav-undo-at-range-");
    const file = join(dir, "note.txt");
    await writeFile(file, "before", "utf8");
    await pushUndo(file, "file-write");
    await writeFile(file, "after", "utf8");

    await expect(performUndoAt(1)).resolves.toBeNull();
    await expect(performUndoAt(-1)).resolves.toBeNull();

    expect(getUndoStack()).toHaveLength(1);
    await expect(readFile(file, "utf8")).resolves.toBe("after");
  });

  it("retains the entry when a bare or indexed restore write fails, allowing retry", async () => {
    const dir = await tempDir("agav-undo-write-fail-");
    const older = join(dir, "older.txt");
    const newer = join(dir, "newer.txt");
    await writeFile(older, "older-before", "utf8");
    await pushUndo(older, "edit-older");
    await writeFile(older, "older-after", "utf8");

    await writeFile(newer, "newer-before", "utf8");
    await pushUndo(newer, "edit-newer");
    await writeFile(newer, "newer-after", "utf8");

    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    fsHooks.writeFile = async () => {
      throw eacces;
    };

    await expect(performUndo()).rejects.toThrow("permission denied");
    expect(getUndoStack().map((e) => e.tool)).toEqual(["edit-older", "edit-newer"]);

    await expect(performUndoAt(0)).rejects.toThrow("permission denied");
    expect(getUndoStack().map((e) => e.tool)).toEqual(["edit-older", "edit-newer"]);

    fsHooks.writeFile = null;

    const restoredOlder = await performUndoAt(0);
    expect(restoredOlder?.tool).toBe("edit-older");
    await expect(readFile(older, "utf8")).resolves.toBe("older-before");
    expect(getUndoStack().map((e) => e.tool)).toEqual(["edit-newer"]);

    const restoredNewer = await performUndo();
    expect(restoredNewer?.tool).toBe("edit-newer");
    await expect(readFile(newer, "utf8")).resolves.toBe("newer-before");
    expect(hasUndo()).toBe(false);
  });

  it("treats an already-absent file as successfully removed on delete undo", async () => {
    const dir = await tempDir("agav-undo-enoent-");
    const file = join(dir, "created.txt");
    await pushUndo(file, "write_file");

    const restored = await performUndo();
    expect(restored).toEqual({ path: file, tool: "write_file", deleted: true });
    expect(hasUndo()).toBe(false);
  });

  it("reports non-ENOENT delete failures and retains the entry for retry", async () => {
    const dir = await tempDir("agav-undo-unlink-fail-");
    const target = join(dir, "created-path");
    await pushUndo(target, "write_file");
    // Replace the target path with a directory so unlink fails with a non-ENOENT error.
    await mkdir(target);

    await expect(performUndo()).rejects.toThrow();
    expect(getUndoStack().map((e) => e.tool)).toEqual(["write_file"]);

    await expect(performUndoAt(0)).rejects.toThrow();
    expect(getUndoStack().map((e) => e.tool)).toEqual(["write_file"]);

    await rm(target, { recursive: true, force: true });
    await writeFile(target, "recreated", "utf8");

    const restored = await performUndo();
    expect(restored).toEqual({ path: target, tool: "write_file", deleted: true });
    expect(hasUndo()).toBe(false);
  });

  it("removes only the restored entry when the stack shifts while I/O is in flight", async () => {
    const dir = await tempDir("agav-undo-inflight-");
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const file = join(dir, `file-${i}.txt`);
      await writeFile(file, `before-${i}`, "utf8");
      await pushUndo(file, `tool-${i}`);
      await writeFile(file, `after-${i}`, "utf8");
      files.push(file);
    }

    let releaseWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      fsHooks.writeFile = async (realWrite, ...args) => {
        if (args[0] === files[1]) {
          resolve();
          await new Promise<void>((done) => {
            releaseWrite = done;
          });
          fsHooks.writeFile = null;
        }
        await realWrite(...args);
      };
    });

    const pendingMiddle = performUndoAt(1);
    await writeStarted;

    // Removing index 0 while index 1 is restoring shifts tool-1 to index 0 and tool-2 to index 1.
    const restoredFirst = await performUndoAt(0);
    expect(restoredFirst?.tool).toBe("tool-0");
    expect(getUndoStack().map((e) => e.tool)).toEqual(["tool-1", "tool-2"]);

    releaseWrite();
    const restoredMiddle = await pendingMiddle;
    expect(restoredMiddle?.tool).toBe("tool-1");
    expect(getUndoStack().map((e) => e.tool)).toEqual(["tool-2"]);
    await expect(readFile(files[1]!, "utf8")).resolves.toBe("before-1");
    await expect(readFile(files[2]!, "utf8")).resolves.toBe("after-2");
  });

  it("does not remove another entry if the in-flight entry was evicted before I/O completes", async () => {
    const dir = await tempDir("agav-undo-evicted-");
    const first = join(dir, "first.txt");
    await writeFile(first, "before-first", "utf8");
    await pushUndo(first, "tool-first");
    await writeFile(first, "after-first", "utf8");

    let releaseWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      fsHooks.writeFile = async (realWrite, ...args) => {
        if (args[0] === first) {
          resolve();
          await new Promise<void>((done) => {
            releaseWrite = done;
          });
          fsHooks.writeFile = null;
        }
        await realWrite(...args);
      };
    });

    const pending = performUndoAt(0);
    await writeStarted;

    // Push 20 newer entries to evict tool-first while its restore write is still in flight.
    for (let i = 0; i < 20; i++) {
      const f = join(dir, `newer-${i}.txt`);
      await writeFile(f, `v-${i}`, "utf8");
      await pushUndo(f, `newer-${i}`);
    }
    expect(getUndoStack()).toHaveLength(20);

    releaseWrite();
    const restored = await pending;
    expect(restored?.tool).toBe("tool-first");
    expect(getUndoStack()).toHaveLength(20);
    expect(getUndoStack()[0]?.tool).toBe("newer-0");
  });
});
