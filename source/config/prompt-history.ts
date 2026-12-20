import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { quarantine, writeAtomic } from "../background-jobs/storage/atomic-file.js";

const HISTORY_PATH = join(homedir(), ".agav", "prompt-history.json");
const MAX_ENTRIES = 500;

const writeQueues = new Map<string, Promise<unknown>>();

export async function loadPromptHistory(historyPath: string = HISTORY_PATH): Promise<string[]> {
  try {
    const data = JSON.parse(await readFile(historyPath, "utf-8"));
    if (Array.isArray(data)) return data.filter((e): e is string => typeof e === "string");
  } catch {}
  return [];
}

function mergePromptHistory(existing: string[], entry: string): string[] {
  const merged = existing.filter((item) => item !== entry);
  merged.push(entry);
  return merged.slice(-MAX_ENTRIES);
}

/**
 * Re-reads prompt history from disk, merges the new prompt by dropping any
 * earlier duplicate and appending at the end, trims to MAX_ENTRIES, and writes
 * atomically. Returns the merged history list, or `undefined` if the existing
 * file could not be read (non-ENOENT) so callers keep their in-memory list.
 *
 * Note: `writeQueues` only serializes saves within the current process; it
 * does not lock across separate processes/windows, so a brief concurrent
 * read-modify-write race between two windows is still possible.
 */
export async function savePromptHistory(
  entry: string,
  historyPath: string = HISTORY_PATH,
): Promise<string[] | undefined> {
  const prev = writeQueues.get(historyPath) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async (): Promise<string[] | undefined> => {
    let existing: string[] = [];
    let raw: string | undefined;
    try {
      raw = await readFile(historyPath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Do not overwrite an unreadable file (e.g. EACCES, EMFILE, EIO) with a single entry.
        return undefined;
      }
    }

    if (raw !== undefined) {
      let parsed: unknown;
      let corrupt = false;
      try {
        parsed = JSON.parse(raw);
      } catch {
        corrupt = true;
      }
      if (!corrupt && Array.isArray(parsed)) {
        existing = parsed.filter((e): e is string => typeof e === "string");
      } else {
        await quarantine(historyPath).catch(() => {});
      }
    }

    const trimmed = mergePromptHistory(existing, entry);
    try {
      await writeAtomic(historyPath, JSON.stringify(trimmed));
    } catch {}
    return trimmed;
  });

  const tracked = next.finally(() => {
    if (writeQueues.get(historyPath) === tracked) {
      writeQueues.delete(historyPath);
    }
  });
  writeQueues.set(historyPath, tracked);
  return next;
}
