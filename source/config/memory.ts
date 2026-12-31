import { readFile, writeFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { getAgavDir } from "./config.js";
import { ensureDir } from "../utils/fs.js";

const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface MemoryFrontmatter {
  name: string;
  description: string;
  metadata: {
    type: MemoryType;
  };
}

export interface MemoryEntry {
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  filePath: string;
  createdAt?: string;
}

let _cachedGitRoot: string | undefined;

async function getGitRepoRoot(): Promise<string> {
  if (_cachedGitRoot !== undefined) return _cachedGitRoot;
  try {
    const root = await new Promise<string>((resolve, reject) => {
      execFile("git", ["rev-parse", "--show-toplevel"], {
        timeout: 3000,
        cwd: process.cwd(),
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout.toString().trim());
      });
    });
    _cachedGitRoot = root;
    return root;
  } catch {
    _cachedGitRoot = process.cwd();
    return _cachedGitRoot;
  }
}

async function getProjectHash(): Promise<string> {
  const root = await getGitRepoRoot();
  return createHash("sha256").update(root).digest("hex").slice(0, 12);
}

async function getProjectMemoryDir(): Promise<string> {
  const hash = await getProjectHash();
  return join(getAgavDir(), "projects", hash, "memory");
}

async function getMemoryIndexPath(): Promise<string> {
  return join(await getProjectMemoryDir(), "MEMORY.md");
}

let _memoriesCache: MemoryEntry[] | undefined;
let _memoriesCacheDir: string | undefined;

function invalidateMemoriesCache(): void {
  _memoriesCache = undefined;
  _memoriesCacheDir = undefined;
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function parseMemoryFile(text: string, filePath: string): MemoryEntry | null {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return null;

  const yamlBlock = match[1]!;
  const content = match[2]!.trim();

  let name = "unknown";
  let description = "";
  let type: MemoryType = "project";

  for (const line of yamlBlock.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();
    if (key === "name") name = val;
    else if (key === "description") description = val;
    else if (key === "type") {
      // Memory files can be edited by hand: accept a quoted type, and keep the default for an unknown one.
      const unquoted = val.replace(/^(["'])(.*)\1$/, "$2");
      type = MEMORY_TYPES.find((known) => known === unquoted) ?? type;
    }
  }

  return { name, description, type, content, filePath };
}

function formatMemoryFile(entry: { name: string; description: string; type: MemoryType; content: string }): string {
  return [
    "---",
    `name: ${entry.name}`,
    `description: ${entry.description}`,
    "metadata:",
    `  type: ${entry.type}`,
    "---",
    "",
    entry.content,
    "",
  ].join("\n");
}

type MemoryInput = Pick<MemoryEntry, "name" | "description" | "type" | "content">;

export async function saveMemory(entry: MemoryInput): Promise<string> {
  return (await writeMemory(entry, "replace")).id;
}

export async function writeMemory(entry: MemoryInput, mode: "add" | "replace") {
  const dir = await getProjectMemoryDir();
  await ensureDir(dir);

  const slug = slugify(entry.name);
  // MEMORY.md is the index, including on case-insensitive filesystems.
  const generated = !slug || slug === "memory";
  const base = !generated
    ? slug
    : `memory-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    const filePath = join(dir, `${id}.md`);
    const name = mode === "add" || generated ? id : entry.name;
    const text = formatMemoryFile({ ...entry, name });
    let updated = false;
    try {
      await writeFile(filePath, text, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (mode === "add" || generated) {
        const existing = parseMemoryFile(await readFile(filePath, "utf8"), filePath);
        if (existing?.content === entry.content.trim()) return { id, updated: false };
        continue;
      }
      await writeFile(filePath, text);
      updated = true;
    }
    invalidateMemoriesCache();
    await updateMemoryIndex();
    return { id, updated };
  }
}

export async function loadMemories(refresh = false): Promise<MemoryEntry[]> {
  if (refresh) invalidateMemoriesCache();
  const dir = await getProjectMemoryDir();
  if (_memoriesCache !== undefined && _memoriesCacheDir === dir) {
    return _memoriesCache;
  }
  try {
    await ensureDir(dir);
    const files = await readdir(dir);
    const memories: MemoryEntry[] = [];

    for (const file of files) {
      if (!file.endsWith(".md") || file === "MEMORY.md") continue;
      try {
        const filePath = join(dir, file);
        const raw = await readFile(filePath, "utf-8");
        const entry = parseMemoryFile(raw, filePath);
        if (entry) memories.push(entry);
      } catch {}
    }

    memories.sort((a, b) => a.name.localeCompare(b.name));
    _memoriesCache = memories;
    _memoriesCacheDir = dir;
    return memories;
  } catch {
    return [];
  }
}

const SEARCH_EXCERPT_CONTEXT = 40;
const SEARCH_EXCERPT_MAX = 120;

export interface MemorySearchMatch {
  memory: MemoryEntry;
  excerpt: string;
}

/**
 * `text` lower-cased with final sigma read as sigma (per-character lower-casing can't tell them apart), plus, for
 * every code unit of the result, the index in `text` it came from. Matching runs on the folded text, and the excerpt
 * is cut from `text`, because lower-casing can change a string's length.
 */
function foldForSearch(text: string): { folded: string; origin: number[] } {
  let folded = "";
  const origin: number[] = [];
  let index = 0;
  for (const ch of text) {
    const lower = ch.toLowerCase().replace(/ς/g, "σ");
    folded += lower;
    for (let k = 0; k < lower.length; k++) origin.push(index);
    index += ch.length;
  }
  return { folded, origin };
}

/** Whether cutting `text` at `index` would split a surrogate pair, leaving half a character on each side. */
function splitsPair(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff && index > 0 && (text.charCodeAt(index - 1) & 0xfc00) === 0xd800;
}

/** At most `SEARCH_EXCERPT_MAX` code units of `text` from a little before the match, however long the match is. */
function excerptAround(text: string, start: number, end: number): string {
  let from = Math.max(0, start - SEARCH_EXCERPT_CONTEXT);
  let to = Math.min(text.length, end + SEARCH_EXCERPT_CONTEXT, from + SEARCH_EXCERPT_MAX);
  if (splitsPair(text, from)) from++;
  if (splitsPair(text, to)) to--;
  const body = text.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
}

/**
 * Memories whose name, description or content contains `query` as one literal phrase, ignoring case, in the
 * order given. Each match carries an excerpt of the first field that matched. Reads nothing and changes nothing,
 * so callers pass what `loadMemories()` returned.
 */
export function searchMemories(memories: MemoryEntry[], query: string): MemorySearchMatch[] {
  const needle = foldForSearch(query.trim()).folded;
  if (!needle) return [];
  const matches: MemorySearchMatch[] = [];
  for (const memory of memories) {
    for (const field of [memory.name, memory.description, memory.content]) {
      const { folded, origin } = foldForSearch(field);
      const at = folded.indexOf(needle);
      if (at !== -1) {
        const after = at + needle.length;
        const end = after < origin.length ? origin[after] : field.length;
        matches.push({ memory, excerpt: excerptAround(field, origin[at], Math.max(end, origin[at] + 1)) });
        break;
      }
    }
  }
  return matches;
}

export type RenameMemoryResult =
  | { ok: true; memory: MemoryEntry }
  | { ok: false; error: string };

/**
 * Rename a saved memory, keeping its type, description, and content.
 * Only the stored name and the file slug change. Names are matched exactly and
 * are slugified before touching the filesystem, so a name can never escape the
 * memory directory as a path. The new file is written before the old one is
 * removed, and a failed removal rolls the new file back, so an interrupted
 * rename never leaves two records behind.
 */
export async function renameMemory(oldName: string, newName: string): Promise<RenameMemoryResult> {
  const source = oldName.trim();
  const dest = newName.trim();
  if (!source) return { ok: false, error: "A memory name is required." };
  if (!dest) return { ok: false, error: "Usage: /memory rename <old-name> <new-name>" };
  if (source === dest) return { ok: false, error: `Memory "${source}" is already named "${dest}".` };
  const destSlug = slugify(dest);
  if (!destSlug) return { ok: false, error: "The new name must contain at least one letter or digit." };

  const memories = await loadMemories();
  const existing = memories.find((entry) => entry.name === source);
  if (!existing) return { ok: false, error: `Memory "${source}" not found.` };
  const collision = memories.find(
    (entry) => entry !== existing && (entry.name === dest || slugify(entry.name) === destSlug),
  );
  if (collision) {
    return { ok: false, error: `Memory "${dest}" already exists. Rename did not change anything.` };
  }

  const dir = await getProjectMemoryDir();
  const destPath = join(dir, `${destSlug}.md`);
  const renamed: MemoryEntry = { ...existing, name: dest, filePath: destPath };
  await writeFile(destPath, formatMemoryFile(renamed));
  if (existing.filePath !== destPath) {
    try {
      await unlink(existing.filePath);
    } catch {
      try { await unlink(destPath); } catch {}
      invalidateMemoriesCache();
      return { ok: false, error: `Could not remove the old memory file for "${source}". Rename did not change anything.` };
    }
  }
  invalidateMemoriesCache();
  await updateMemoryIndex();
  return { ok: true, memory: renamed };
}

export async function deleteMemory(name: string): Promise<boolean> {
  const dir = await getProjectMemoryDir();
  const slug = slugify(name);

  for (const ext of [".md", ".json"]) {
    try {
      await unlink(join(dir, `${slug}${ext}`));
      invalidateMemoriesCache();
      await updateMemoryIndex();
      return true;
    } catch {}
  }

  try {
    const files = await readdir(dir);
    for (const file of files) {
      if (!file.endsWith(".md") || file === "MEMORY.md") continue;
      const filePath = join(dir, file);
      const raw = await readFile(filePath, "utf-8");
      const entry = parseMemoryFile(raw, filePath);
      if (entry && (entry.name === name || slugify(entry.name) === slug)) {
        await unlink(filePath);
        invalidateMemoriesCache();
        await updateMemoryIndex();
        return true;
      }
    }
  } catch {}

  return false;
}

export async function deleteAllMemories(): Promise<number> {
  const memories = await loadMemories();
  let count = 0;
  for (const m of memories) {
    try {
      await unlink(m.filePath);
      count++;
    } catch {}
  }
  invalidateMemoriesCache();
  await updateMemoryIndex();
  return count;
}

async function updateMemoryIndex(): Promise<void> {
  const dir = await getProjectMemoryDir();
  await ensureDir(dir);
  const memories = await loadMemories();

  if (memories.length === 0) {
    await writeFile(await getMemoryIndexPath(), "# Memories\n\nNo memories saved yet.\n");
    return;
  }

  const lines = memories.map((m) => {
    const slug = slugify(m.name);
    return `- [${m.name}](${slug}.md) — ${m.description}`;
  });

  await writeFile(
    await getMemoryIndexPath(),
    `# Memories\n\n${lines.join("\n")}\n`,
  );
}

const MAX_MEMORY_LINES = 200;

export async function formatMemoriesForPrompt(): Promise<string> {
  const memories = await loadMemories();
  if (memories.length === 0) return "";

  const sections: Record<MemoryType, string[]> = {
    user: [],
    feedback: [],
    project: [],
    reference: [],
  };

  for (const m of memories) {
    const links = m.content.match(/\[\[([^\]]+)\]\]/g)?.map((l) => l.slice(2, -2)) ?? [];
    const linkNote = links.length > 0 ? ` (see also: ${links.join(", ")})` : "";
    sections[m.type].push(`- **${m.name}**: ${m.description}${linkNote}`);
  }

  const parts: string[] = [];

  if (sections.user.length > 0) {
    parts.push("**User context:**\n" + sections.user.join("\n"));
  }
  if (sections.feedback.length > 0) {
    parts.push("**Feedback & corrections:**\n" + sections.feedback.join("\n"));
  }
  if (sections.project.length > 0) {
    parts.push("**Project context:**\n" + sections.project.join("\n"));
  }
  if (sections.reference.length > 0) {
    parts.push("**References:**\n" + sections.reference.join("\n"));
  }

  let result = "Memories from previous sessions (per-project, auto-saved):\n\n" + parts.join("\n\n");

  const lines = result.split("\n");
  if (lines.length > MAX_MEMORY_LINES) {
    result = lines.slice(0, MAX_MEMORY_LINES).join("\n") + "\n...(truncated)";
  }

  return result;
}

export async function getProjectMemoryPath(): Promise<string> {
  return getProjectMemoryDir();
}
