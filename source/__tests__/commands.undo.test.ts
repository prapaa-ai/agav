import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { undoCommand } from "../commands/undo.js";
import type { CommandContext } from "../commands/types.js";
import { getUndoStack, hasUndo, performUndo, pushUndo } from "../utils/undo.js";

/** `/undo` never reads the context, so an empty stub keeps the calls honest about its signature. */
const context = {} as CommandContext;

/** Message text of a command result, narrowed so the assertions read plainly. */
function textOf(result: Awaited<ReturnType<typeof undoCommand.execute>>): string {
  if (result.type !== "message") throw new Error(`expected a message, got ${result.type}`);
  return result.text;
}

describe("commands/undo", () => {
  /** Directories created by these tests, removed after each one. */
  const tempDirs: string[] = [];

  beforeEach(async () => {
    while (await performUndo()) {
      // drain shared module state
    }
  });

  afterEach(async () => {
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

  async function trackedFile(): Promise<string> {
    const dir = await tempDir("agav-undo-command-");
    const file = join(dir, "note.txt");
    await writeFile(file, "before", "utf8");
    await pushUndo(file, "file-write");
    await writeFile(file, "after", "utf8");
    return file;
  }

  /** Three tracked files; list numbers are 1 = newest, 3 = oldest. */
  async function threeTrackedFiles(): Promise<string[]> {
    const dir = await tempDir("agav-undo-command-");
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const file = join(dir, `note-${i}.txt`);
      await writeFile(file, `before-${i}`, "utf8");
      await pushUndo(file, "file-write");
      await writeFile(file, `after-${i}`, "utf8");
      files.push(file);
    }
    return files;
  }

  it("reverts only the selected entry and keeps newer changes", async () => {
    const [first, second, third] = await threeTrackedFiles();

    // Entry 3 is the oldest file; reverting it must leave the two newer ones alone.
    const text = textOf(await undoCommand.execute("3", context));

    expect(text).toContain("Reverted file-write");
    expect(text).toContain(first!);
    await expect(readFile(first!, "utf8")).resolves.toBe("before-0");
    await expect(readFile(second!, "utf8")).resolves.toBe("after-1");
    await expect(readFile(third!, "utf8")).resolves.toBe("after-2");
    expect(getUndoStack()).toHaveLength(2);
    // The survivors renumber from the newest: the former #1 is still #1.
    expect(textOf(await undoCommand.execute("list", context))).toContain("1. file-write");
  });

  it("reverts the newest entry when its list number is given", async () => {
    const [first, second, third] = await threeTrackedFiles();

    // Entry 1 is the newest file.
    const text = textOf(await undoCommand.execute("1", context));

    expect(text).toContain("Reverted file-write");
    expect(text).toContain(third!);
    await expect(readFile(first!, "utf8")).resolves.toBe("after-0");
    await expect(readFile(second!, "utf8")).resolves.toBe("after-1");
    await expect(readFile(third!, "utf8")).resolves.toBe("before-2");
    expect(getUndoStack()).toHaveLength(2);
  });

  it("rejects zero, out-of-range, fractional, negative, and malformed numbers without mutating", async () => {
    const files = await threeTrackedFiles();

    for (const bad of ["0", "4", "1.5", "-1", "2x", "+2"]) {
      const text = textOf(await undoCommand.execute(bad, context));
      expect(text, `args=${bad}`).toContain("Invalid undo entry");
      expect(text, `args=${bad}`).toContain("/undo list");
    }

    expect(getUndoStack()).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      await expect(readFile(files[i]!, "utf8")).resolves.toBe(`after-${i}`);
    }
  });

  it("rejects an argument it does not know instead of reverting", async () => {
    const file = await trackedFile();

    const text = textOf(await undoCommand.execute("lsit", context));

    expect(text).toContain("Unknown argument: lsit");
    expect(text).toContain("/undo list");
    expect(hasUndo()).toBe(true);
    expect(getUndoStack()).toHaveLength(1);
    await expect(readFile(file, "utf8")).resolves.toBe("after");
  });

  it("does not consume the entry for a typo, so the next undo still reverts it", async () => {
    const file = await trackedFile();

    await undoCommand.execute("lsit", context);
    const text = textOf(await undoCommand.execute("", context));

    expect(text).toContain("Reverted file-write");
    await expect(readFile(file, "utf8")).resolves.toBe("before");
  });

  it("lists the stack without reverting", async () => {
    const file = await trackedFile();

    const text = textOf(await undoCommand.execute(" list ", context));

    expect(text).toContain("Undo stack:");
    expect(text).toContain(file);
    expect(hasUndo()).toBe(true);
    await expect(readFile(file, "utf8")).resolves.toBe("after");
  });

  it("still reverts on empty or whitespace-only input", async () => {
    for (const args of ["", "   "]) {
      const file = await trackedFile();

      const text = textOf(await undoCommand.execute(args, context));

      expect(text, `args=${JSON.stringify(args)}`).toContain("Reverted file-write");
      await expect(readFile(file, "utf8")).resolves.toBe("before");
    }
  });

  it("advertises list in its usage", () => {
    expect(undoCommand.usage).toContain("/undo list");
    expect(undoCommand.usage).toContain("/undo <n>");
  });

  it("shows the diff the selected entry would restore without reverting", async () => {
    const dir = await tempDir("agav-undo-command-");
    const file = join(dir, "note.txt");
    await writeFile(file, "one\ntwo", "utf8");
    await pushUndo(file, "edit_file");
    await writeFile(file, "one\nTWO", "utf8");
    await threeTrackedFiles();

    // The edited file is now entry 4, the oldest of four.
    const text = textOf(await undoCommand.execute("show 4", context));

    expect(text).toBe(
      `Undo entry 4: edit_file → ${file}\n` +
      "Diff from the current file to the restored content:\n" +
      "  one\n" +
      "- TWO\n" +
      "+ two",
    );
    await expect(readFile(file, "utf8")).resolves.toBe("one\nTWO");
    expect(getUndoStack()).toHaveLength(4);
  });

  it("marks the diff as plain text so Markdown in the file is not rendered", async () => {
    const dir = await tempDir("agav-undo-command-");
    const file = join(dir, "README.md");
    await writeFile(file, "Some intro text that is long enough to matter here.\n```ts\nconst a = 1;\n```\n- item one\n- item two", "utf8");
    await pushUndo(file, "edit_file");
    await writeFile(file, "Some intro text that is long enough to matter here.\n```ts\nconst a = 2;\n```\n- item one\n- item 2", "utf8");

    const result = await undoCommand.execute("show 1", context);

    expect(textOf(result)).toContain("```");
    expect(textOf(result)).toContain("- - item 2");
    expect(result).toMatchObject({ type: "message", plainText: true });
  });

  it("says when reverting would delete a newly created file", async () => {
    const dir = await tempDir("agav-undo-command-");
    const file = join(dir, "created.txt");
    await pushUndo(file, "write_file");
    await writeFile(file, "new", "utf8");

    const text = textOf(await undoCommand.execute("show 1", context));

    expect(text).toBe(`Undo entry 1: write_file → ${file}\nThe file was created by this change; reverting would delete it.`);
    await expect(readFile(file, "utf8")).resolves.toBe("new");
    expect(getUndoStack()).toHaveLength(1);
  });

  it("says when the file already matches the content it would restore", async () => {
    const file = await trackedFile();
    await writeFile(file, "before", "utf8");

    const text = textOf(await undoCommand.execute("show 1", context));

    expect(text).toBe(`Undo entry 1: file-write → ${file}\nThe file already matches the content reverting would restore.`);
    expect(getUndoStack()).toHaveLength(1);
  });

  it("rejects invalid entry numbers for show like /undo <n> does", async () => {
    const files = await threeTrackedFiles();

    for (const bad of ["0", "4", "1.5", "-1", "2x", "+2", ""]) {
      const args = `show ${bad}`.trim();
      const text = textOf(await undoCommand.execute(args, context));
      expect(text, `args=${args}`).toBe(
        `Invalid undo entry: ${args}. Use /undo list to see entry numbers (1-3).\n\n${undoCommand.usage}`,
      );
    }

    expect(getUndoStack()).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      await expect(readFile(files[i]!, "utf8")).resolves.toBe(`after-${i}`);
    }
  });

  it("advertises show in its usage", () => {
    expect(undoCommand.usage).toContain("/undo show <n>");
    expect(undoCommand.usage).toMatch(/^Usage: \/undo \[list\|show <n>\|<n>\]/);
  });

  it("reports a filesystem failure without dropping the entry so retry succeeds", async () => {
    const dir = await tempDir("agav-undo-cmd-fail-");
    const target = join(dir, "created-path");
    await pushUndo(target, "write_file");
    await mkdir(target);

    const bareFailure = textOf(await undoCommand.execute("", context));
    expect(bareFailure).toContain("Undo failed:");
    expect(getUndoStack()).toHaveLength(1);

    const indexedFailure = textOf(await undoCommand.execute("1", context));
    expect(indexedFailure).toContain("Undo failed:");
    expect(getUndoStack()).toHaveLength(1);

    await rm(target, { recursive: true, force: true });
    await writeFile(target, "created", "utf8");

    const retry = textOf(await undoCommand.execute("", context));
    expect(retry).toContain("Reverted write_file");
    expect(hasUndo()).toBe(false);
  });
});
