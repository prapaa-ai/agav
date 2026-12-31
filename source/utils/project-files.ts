import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { FILE_SCAN_SKIP_DIRS } from "./file-scan-directories.js";

/** Upper bound on indexed paths so very large repositories stay bounded in memory. */
export const MAX_INDEXED_FILES = 50_000;

/** Index entries older than this are rebuilt in the background on next access. */
const INDEX_TTL_MS = 30_000;

const MAX_LSTAT_CONCURRENCY = 64;

/** An indexed path with the fields used for matching, computed once when the index is built. */
export interface IndexedFile {
  path: string;
  /** Lower-cased last path segment. */
  name: string;
  /** True when any path segment starts with a dot. */
  hidden: boolean;
}

interface IndexEntry {
  files: IndexedFile[];
  builtAt: number;
  /** Set by invalidation. `files` stays readable until the rebuild lands. */
  stale: boolean;
  /** Bumped on each invalidation so a build that started earlier does not clear `stale`. */
  generation: number;
  building?: Promise<IndexedFile[]>;
  /** Generation the running `building` build was queued under. */
  buildingGeneration?: number;
}

const indexes = new Map<string, IndexEntry>();

/** Lists tracked and untracked-but-not-ignored files via git, or null when git cannot answer. */
function gitListFiles(root: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 15_000 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(stdout.split("\0").filter(Boolean));
      },
    );
  });
}

/** Keeps only regular files: drops tracked symlinks (which may point outside the workspace) and deleted paths. */
async function keepRegularFiles(root: string, paths: string[]): Promise<string[]> {
  const files: string[] = [];
  for (let start = 0; start < paths.length; start += MAX_LSTAT_CONCURRENCY) {
    const checks = await Promise.all(paths.slice(start, start + MAX_LSTAT_CONCURRENCY).map(async (path) => {
      try {
        return (await lstat(`${root}/${path}`)).isFile() ? path : null;
      } catch {
        return null;
      }
    }));
    files.push(...checks.filter((path): path is string => path !== null));
  }
  return files;
}

function isIndexablePath(path: string): boolean {
  return !path.split("/").some((segment) => FILE_SCAN_SKIP_DIRS.has(segment));
}

/** Breadth-first walk of `root` that skips excluded directories and stops at the cap. */
async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [""];
  for (let next = 0; next < queue.length && files.length < MAX_INDEXED_FILES; next++) {
    const rel = queue[next];
    let entries;
    try {
      entries = await readdir(rel ? `${root}/${rel}` : root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_INDEXED_FILES) break;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!FILE_SCAN_SKIP_DIRS.has(entry.name)) queue.push(childRel);
      } else if (entry.isFile()) {
        files.push(childRel);
      }
    }
  }
  return files;
}

async function buildIndex(root: string): Promise<string[]> {
  const fromGit = await gitListFiles(root);
  const listed = fromGit === null
    ? await walkFiles(root)
    : await keepRegularFiles(root, fromGit.filter(isIndexablePath).slice(0, MAX_INDEXED_FILES));
  return listed.slice(0, MAX_INDEXED_FILES);
}

/** Computes the matching fields for each path so ranking does not re-parse paths on every keystroke. */
export function indexProjectFiles(paths: readonly string[]): IndexedFile[] {
  return paths.map((path) => ({
    path,
    name: path.slice(path.lastIndexOf("/") + 1).toLowerCase(),
    // Same as checking every segment for a leading dot.
    hidden: path.startsWith(".") || path.includes("/."),
  }));
}

function refreshIndex(root: string, entry: IndexEntry): Promise<IndexedFile[]> {
  // Reuse a running build only if it was queued after the latest invalidation.
  if (entry.building && entry.buildingGeneration === entry.generation) return entry.building;
  const generation = entry.generation;
  // A build queued before an invalidation may have listed the directory before the change,
  // so the new build starts after it rather than sharing its result.
  const previous = entry.building ?? Promise.resolve();
  const build: Promise<IndexedFile[]> = previous.then(() => buildIndex(root)).then(
    (paths) => {
      entry.files = indexProjectFiles(paths);
      entry.builtAt = Date.now();
      if (entry.generation === generation) entry.stale = false;
      if (entry.building === build) entry.building = undefined;
      return entry.files;
    },
    () => {
      if (entry.building === build) entry.building = undefined;
      return entry.files;
    },
  );
  entry.building = build;
  entry.buildingGeneration = generation;
  return build;
}

/**
 * Marks the cached project paths stale after tools that may change the workspace.
 * The previous list stays readable (see `peekProjectFileIndex`) until the rebuild lands.
 */
export function invalidateProjectFileIndex(root = process.cwd()): void {
  const entry = indexes.get(root);
  if (!entry) return;
  entry.stale = true;
  entry.generation++;
}

/**
 * Returns the project's file index (paths relative to `root`).
 *
 * The first call builds the index and waits for it. After an invalidation the caller waits
 * for the rebuild so it sees new files. Otherwise the cached list is returned immediately and,
 * once it is older than the TTL, rebuilt in the background.
 */
export function getProjectFileIndex(root: string): Promise<IndexedFile[]> {
  let entry = indexes.get(root);
  if (!entry) {
    entry = { files: [], builtAt: 0, stale: false, generation: 0 };
    indexes.set(root, entry);
  }
  const mustWait = entry.builtAt === 0 || entry.stale;
  if (mustWait || Date.now() - entry.builtAt > INDEX_TTL_MS) {
    const build = refreshIndex(root, entry);
    if (mustWait) return build;
  }
  return Promise.resolve(entry.files);
}

/**
 * Synchronously returns the last built index, which may be stale, or an empty list before the
 * first build finishes. Lets callers show matches right away while `getProjectFileIndex` resolves.
 */
export function peekProjectFileIndex(root: string): readonly IndexedFile[] {
  return indexes.get(root)?.files ?? [];
}

function compareRanked(a: { path: string; tier: number }, b: { path: string; tier: number }): number {
  return a.tier - b.tier
    || a.path.length - b.path.length
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/**
 * Ranks indexed paths whose file name matches `query` (case-insensitive).
 * Names starting with the query come first, then names containing it; ties break on
 * shorter path, then alphabetically. Returns nothing for an empty query or one with `/`,
 * since those are handled by the directory-by-directory listing.
 */
export function rankProjectFiles(files: readonly IndexedFile[], query: string, limit: number): string[] {
  const needle = query.toLowerCase();
  if (!needle || needle.includes("/") || limit <= 0) return [];
  const includeHidden = needle.startsWith(".");
  // Keep only the best `limit` candidates sorted in place instead of sorting every match.
  const ranked: Array<{ path: string; tier: number }> = [];
  for (const file of files) {
    if (!includeHidden && file.hidden) continue;
    const tier = file.name.startsWith(needle) ? 0 : file.name.includes(needle) ? 1 : -1;
    if (tier < 0) continue;
    const candidate = { path: file.path, tier };
    if (ranked.length === limit && compareRanked(candidate, ranked[limit - 1]!) >= 0) continue;
    let lo = 0;
    let hi = ranked.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareRanked(candidate, ranked[mid]!) < 0) hi = mid;
      else lo = mid + 1;
    }
    ranked.splice(lo, 0, candidate);
    if (ranked.length > limit) ranked.pop();
  }
  return ranked.map((item) => item.path);
}
