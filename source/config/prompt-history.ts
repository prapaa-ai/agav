import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeAtomic } from "../background-jobs/storage/atomic-file.js";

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

function mergePromptHistory(existing: string[], incoming: string[]): string[] {
  const incomingSet = new Set(incoming);
  const dedupedIncoming: string[] = [];
  for (let i = 0; i < incoming.length; i++) {
    const item = incoming[i]!;
    if (incoming.lastIndexOf(item) === i) {
      dedupedIncoming.push(item);
    }
  }
  const merged = existing.filter((item) => !incomingSet.has(item));
  merged.push(...dedupedIncoming);
  return merged.slice(-MAX_ENTRIES);
}

/**
 * Re-reads prompt history from disk, merges the new prompt(s) by dropping
 * earlier duplicates and appending at the end, trims to MAX_ENTRIES, and writes
 * atomically. Returns the merged history list.
 */
export async function savePromptHistory(
  entry: string | string[],
  historyPath: string = HISTORY_PATH,
): Promise<string[]> {
  const incoming = Array.isArray(entry) ? entry : [entry];
  const prev = writeQueues.get(historyPath) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const existing = await loadPromptHistory(historyPath);
    const trimmed = mergePromptHistory(existing, incoming);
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
