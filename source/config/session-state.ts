import { writeFile, unlink } from "node:fs/promises";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAgavDir } from "./config.js";
import { ensureDir } from "../utils/fs.js";

const STATE_FILE = join(getAgavDir(), "session-state.json");

// History owns the transcript and image sidecars. Keep only the exit marker here.
export async function saveSessionState(clean: boolean): Promise<void> {
  try {
    await ensureDir(getAgavDir());
    await writeFile(STATE_FILE, JSON.stringify({ clean }));
  } catch {}
}

export async function clearSessionState(): Promise<void> {
  try {
    await unlink(STATE_FILE);
  } catch {}
}

export async function markCleanExit(): Promise<void> {
  await saveSessionState(true);
}

/**
 * Synchronous variant of markCleanExit for use inside `process.on("exit")`
 * handlers where async operations cannot complete before the process tears
 * down.  An incomplete async write leaves a corrupt session-state.json that
 * can trigger a Bun memory-allocator segfault on the next Windows startup.
 */
export function markCleanExitSync(): void {
  try {
    mkdirSync(getAgavDir(), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ clean: true }));
  } catch {}
}
