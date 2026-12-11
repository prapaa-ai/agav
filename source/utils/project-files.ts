import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";

/** Upper bound on indexed paths so very large repositories stay bounded in memory. */
export const MAX_INDEXED_FILES = 50_000;

/** Index entries older than this are rebuilt in the background on next access. */
const INDEX_TTL_MS = 30_000;

/** Directories never indexed by the fallback walk (or filtered from `git ls-files`). */
const INDEX_SKIP_DIRS = new Set([".git", "node_modules", "build", "dist", ".next", ".venv", "__pycache__", "coverage"]);

interface IndexEntry {
  files: string[];
  builtAt: number;
  building?: Promise<string[]>;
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
  const checks = await Promise.all(
    paths.map(async (path) => {
      try {
        return (await lstat(`${root}/${path}`)).isFile() ? path : null;
      } catch {
        return null;
      }
    }),
  );
  return checks.filter((path): path is string => path !== null);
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
        if (!INDEX_SKIP_DIRS.has(entry.name)) queue.push(childRel);
      } else if (entry.isFile()) {
        files.push(childRel);
      }
    }
  }
  return files;
}

async function buildIndex(root: string): Promise<string[]> {
  const fromGit = await gitListFiles(root);
  const listed = fromGit ? await keepRegularFiles(root, fromGit) : await walkFiles(root);
  return listed
    .filter((path) => !path.split("/").some((segment) => INDEX_SKIP_DIRS.has(segment)))
    .slice(0, MAX_INDEXED_FILES);
}

/**
 * Returns the project's file index (paths relative to `root`).
 *
 * The first call builds the index and waits for it. Later calls return the cached list
 * immediately and, once it is older than the TTL, rebuild it in the background so file
 * changes show up without scanning the disk on every keystroke.
 */
export function getProjectFileIndex(root: string): Promise<string[]> {
  let entry = indexes.get(root);
  if (!entry) {
    entry = { files: [], builtAt: 0 };
    indexes.set(root, entry);
  }
  const target = entry;
  const stale = Date.now() - target.builtAt > INDEX_TTL_MS;
  if (!target.building && (target.builtAt === 0 || stale)) {
    target.building = buildIndex(root).then(
      (files) => {
        target.files = files;
        target.builtAt = Date.now();
        target.building = undefined;
        return files;
      },
      () => {
        target.building = undefined;
        return target.files;
      },
    );
  }
  if (target.builtAt === 0 && target.building) return target.building;
  return Promise.resolve(target.files);
}

/**
 * Ranks indexed paths whose file name matches `query` (case-insensitive).
 * Names starting with the query come first, then names containing it; ties break on
 * shorter path, then alphabetically. Returns nothing for an empty query or one with `/`,
 * since those are handled by the directory-by-directory listing.
 */
export function rankProjectFiles(files: readonly string[], query: string, limit: number): string[] {
  const needle = query.toLowerCase();
  if (!needle || needle.includes("/")) return [];
  const includeHidden = needle.startsWith(".");
  const ranked: Array<{ path: string; tier: number }> = [];
  for (const path of files) {
    const segments = path.split("/");
    if (!includeHidden && segments.some((segment) => segment.startsWith("."))) continue;
    const name = segments[segments.length - 1].toLowerCase();
    const tier = name.startsWith(needle) ? 0 : name.includes(needle) ? 1 : -1;
    if (tier >= 0) ranked.push({ path, tier });
  }
  ranked.sort((a, b) =>
    a.tier - b.tier
    || a.path.length - b.path.length
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return ranked.slice(0, limit).map((item) => item.path);
}
