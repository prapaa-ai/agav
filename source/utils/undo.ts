import { readFile, writeFile, unlink } from "node:fs/promises";
import { decodeEditableText } from "./editable-text.js";

interface UndoEntry {
  path: string;
  /** The file's bytes, so that undo also restores a file that is not UTF-8; null for a new file. */
  content: Buffer | null;
  timestamp: number;
  tool: string;
}

const undoStack: UndoEntry[] = [];
const MAX_UNDO = 20;

export async function pushUndo(path: string, tool: string): Promise<void> {
  let content: Buffer | null = null;
  try {
    content = await readFile(path);
  } catch {
    // New file — undo will delete it
  }
  undoStack.push({ path, content, timestamp: Date.now(), tool });
  if (undoStack.length > MAX_UNDO) {
    undoStack.shift();
  }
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
