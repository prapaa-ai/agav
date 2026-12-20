import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgavDir } from "./config.js";
import { ensureDir } from "../utils/fs.js";

export interface RecentModel {
  provider: string;
  id: string;
}

const MAX_RECENT_MODELS = 5;

function recentModelsPath(): string {
  return join(getAgavDir(), "recent-models.json");
}

function isRecentModel(value: unknown): value is RecentModel {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.provider === "string" && typeof obj.id === "string";
}

/** Models picked lately, most recent first. Never throws: an unreadable file is an empty list. */
export async function loadRecentModels(): Promise<RecentModel[]> {
  try {
    const data: unknown = JSON.parse(await readFile(recentModelsPath(), "utf-8"));
    if (!Array.isArray(data)) return [];
    return data.filter(isRecentModel).slice(0, MAX_RECENT_MODELS).map(({ provider, id }) => ({ provider, id }));
  } catch {
    return [];
  }
}

/** Move a picked model to the front of the list. Never throws: a failed write keeps the old list. */
export async function recordRecentModel(provider: string, id: string): Promise<void> {
  try {
    const others = (await loadRecentModels()).filter((m) => m.provider !== provider || m.id !== id);
    await ensureDir(getAgavDir());
    await writeFile(recentModelsPath(), JSON.stringify([{ provider, id }, ...others].slice(0, MAX_RECENT_MODELS)));
  } catch {}
}
