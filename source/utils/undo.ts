import { lstat, readFile, writeFile, unlink } from "node:fs/promises";
import { decodeEditableText } from "./editable-text.js";

export interface UndoEntry {
  path: string;
  /** The file's bytes, so that undo also restores a file that is not UTF-8; null for a new file. */
  content: Buffer | null;
  timestamp: number;
  tool: string;
}

const undoStack: UndoEntry[] = [];
const MAX_UNDO = 20;

/**
 * The file's bytes, or null when nothing is at `path`. Any other failure throws: undo deletes
 * a file that was new, so one that exists but cannot be read must not pass for one.
 */
async function readIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  try {
    await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
  // A write would create the link's target, and undo would delete the link instead.
  throw new Error(`${path} is a symbolic link to a file that does not exist`);
}

/** What `/undo` needs to revert a write to `path` that has not happened yet. */
export async function takeUndoSnapshot(path: string, tool: string): Promise<UndoEntry> {
  return { path, content: await readIfPresent(path), timestamp: Date.now(), tool };
}

/** Whether the file still is what the snapshot holds. False when that cannot be read. */
export async function matchesSnapshot(snapshot: UndoEntry): Promise<boolean> {
  try {
    const current = await readIfPresent(snapshot.path);
    return snapshot.content === null || current === null
      ? snapshot.content === current
      : snapshot.content.equals(current);
  } catch {
    return false;
  }
}

/** Put a snapshot on the undo stack, which drops its oldest entry when it is full. */
export function recordUndo(snapshot: UndoEntry): void {
  undoStack.push(snapshot);
  if (undoStack.length > MAX_UNDO) {
    undoStack.shift();
  }
}

export async function pushUndo(path: string, tool: string): Promise<void> {
  recordUndo(await takeUndoSnapshot(path, tool));
}

export async function performUndo(): Promise<{ path: string; tool: string; deleted?: boolean } | null> {
  return performUndoAt(undoStack.length - 1);
}

/**
 * Revert exactly the entry at `index` (0 = oldest) and remove only that
 * entry from the stack after the filesystem operation succeeds, leaving
 * newer entries untouched. Returns null when the index is out of range,
 * without mutating any file.
 */
export async function performUndoAt(index: number): Promise<{ path: string; tool: string; deleted?: boolean } | null> {
  if (!Number.isInteger(index) || index < 0 || index >= undoStack.length) return null;
  const entry = undoStack[index];
  if (!entry) return null;

  let result: { path: string; tool: string; deleted?: boolean };
  if (entry.content === null) {
    try {
      await unlink(entry.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    result = { path: entry.path, tool: entry.tool, deleted: true };
  } else {
    await writeFile(entry.path, entry.content);
    result = { path: entry.path, tool: entry.tool };
  }

  const currentIndex = undoStack.indexOf(entry);
  if (currentIndex !== -1) {
    undoStack.splice(currentIndex, 1);
  }
  return result;
}

/**
 * Read-only view of the entry at `index` (0 = oldest): the content `/undo`
 * would restore (null means the file would be deleted) and the file's
 * current content (null when it does not exist). Never mutates files.
 */
export async function previewUndoAt(
  index: number,
): Promise<{ path: string; tool: string; restore: string | null; current: string | null } | null> {
  if (!Number.isInteger(index) || index < 0 || index >= undoStack.length) return null;
  const entry = undoStack[index];
  if (!entry) return null;
  let current: string | null = null;
  try {
    current = decodeEditableText(await readFile(entry.path)).text;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  const restore = entry.content && decodeEditableText(entry.content).text;
  return { path: entry.path, tool: entry.tool, restore, current };
}

export function getUndoStack(): Array<{ path: string; tool: string; timestamp: number }> {
  return undoStack.map(({ path, tool, timestamp }) => ({ path, tool, timestamp }));
}

export function hasUndo(): boolean {
  return undoStack.length > 0;
}
