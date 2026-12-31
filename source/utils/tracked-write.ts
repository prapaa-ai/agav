import { writeFile } from "node:fs/promises";
import type { EditableText } from "./editable-text.js";
import { matchesSnapshot, recordUndo, takeUndoSnapshot } from "./undo.js";

/**
 * Write a file so that `/undo` can revert it, and return the bytes it had before (null for a
 * new file). Call it while holding the file's mutation lock.
 *
 * The undo entry is recorded after the write. A failed write that left the file as it was
 * records nothing, so it cannot push a real change off a full stack. One that did change the
 * file, or left it unreadable, is recorded: the entry is the way back.
 */
export async function writeTracked(
  path: string,
  tool: string,
  content: string,
  encoding: EditableText["encoding"] = "utf-8",
): Promise<Buffer | null> {
  const before = await takeUndoSnapshot(path, tool);
  try {
    await writeFile(path, content, encoding);
  } catch (err) {
    if (!(await matchesSnapshot(before))) recordUndo(before);
    throw err;
  }
  recordUndo(before);
  return before.content;
}
