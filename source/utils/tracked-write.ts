import { writeFile } from "node:fs/promises";
import type { EditableText } from "./editable-text.js";
import { discardUnchangedUndo, pushUndo } from "./undo.js";

/** Write a file so that `/undo` can revert it. Call it while holding the file's mutation lock. */
export async function writeTracked(
  path: string,
  tool: string,
  content: string,
  encoding: EditableText["encoding"] = "utf-8",
): Promise<void> {
  await pushUndo(path, tool);
  try {
    await writeFile(path, content, encoding);
  } catch (err) {
    await discardUnchangedUndo(path);
    throw err;
  }
}
