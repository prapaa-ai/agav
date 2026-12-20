import { execFile, spawn } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "fflate";

const execFileAsync = promisify(execFile);

/** Matches agav-cloud's compressed upload cap (20 MiB). */
export const MAX_WORKSPACE_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_WORKSPACE_FILES = 10_000;
const FALLBACK_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  ".next",
  "target",
]);

export interface PackedWorkspace {
  archive: Uint8Array;
  fileCount: number;
}

/**
 * Encode a list of relative POSIX file paths and bytes into a standards-compliant
 * POSIX USTAR `.tar.gz` archive (regular files only — no `.git/`, no symlinks,
 * no absolute paths — matching `agav-cloud`'s fail-closed archive validator).
 */
export function buildTarGz(entries: Array<{ path: string; content: Uint8Array }>): Uint8Array {
  const chunks: Buffer[] = [];

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/^\/+/, "");
    if (!cleanPath || cleanPath.includes("..") || cleanPath.startsWith(".git/") || cleanPath === ".git") {
      continue;
    }

    let nameField = cleanPath;
    let prefixField = "";
    const nameBytes = Buffer.byteLength(cleanPath, "utf8");
    if (nameBytes > 100) {
      // Split into USTAR prefix (<=155 bytes) + name (<=100 bytes) at a '/' boundary.
      const slashIdx = cleanPath.lastIndexOf("/");
      if (slashIdx <= 0) {
        throw new Error(`File path exceeds USTAR 100-byte limit: ${cleanPath}`);
      }
      prefixField = cleanPath.slice(0, slashIdx);
      nameField = cleanPath.slice(slashIdx + 1);
      if (Buffer.byteLength(prefixField, "utf8") > 155 || Buffer.byteLength(nameField, "utf8") > 100) {
        throw new Error(`File path exceeds USTAR prefix/name limit: ${cleanPath}`);
      }
    }

    const header = Buffer.alloc(512, 0);
    header.write(nameField, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii"); // mode
    header.write("0000000\0", 108, 8, "ascii"); // uid
    header.write("0000000\0", 116, 8, "ascii"); // gid
    header.write(`${entry.content.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    const mtime = Math.floor(Date.now() / 1000).toString(8).padStart(11, "0");
    header.write(`${mtime}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write("0", 156, 1, "ascii"); // regular file typeflag
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (prefixField) {
      header.write(prefixField, 345, 155, "utf8");
    }

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");

    chunks.push(header);
    if (entry.content.byteLength > 0) {
      chunks.push(Buffer.from(entry.content));
      const pad = (512 - (entry.content.byteLength % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }

  // Two 512-byte zero blocks mark end-of-archive.
  chunks.push(Buffer.alloc(1024, 0));
  const tar = Buffer.concat(chunks);
  return gzipSync(tar, { level: 6 });
}

async function listFilesViaGit(cwd: string): Promise<string[] | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd, maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout
      .split("\0")
      .filter((entry) => entry.length > 0 && entry !== ".git" && !entry.startsWith(".git/"));
  } catch {
    return undefined;
  }
}

async function listFilesByWalking(root: string, dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (out.length >= MAX_WORKSPACE_FILES) return;
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (FALLBACK_IGNORE_DIRS.has(entry.name)) continue;
      await listFilesByWalking(root, full, out);
    } else if (entry.isFile()) {
      const rel = relative(root, full).split(sep).join(posix.sep);
      if (rel && !rel.startsWith("..") && rel !== ".git" && !rel.startsWith(".git/")) {
        out.push(rel);
      }
    }
  }
}

/**
 * Pack `cwd` into a `.tar.gz` archive ready for `POST /workspace/sync`.
 * Respects `.gitignore` when inside a Git repository, excludes `.git/` and symlinks.
 */
export async function packWorkspaceArchive(cwd: string): Promise<PackedWorkspace> {
  let relPaths = await listFilesViaGit(cwd);
  if (relPaths === undefined) {
    relPaths = [];
    await listFilesByWalking(cwd, cwd, relPaths);
  }
  if (relPaths.length > MAX_WORKSPACE_FILES) {
    throw new Error(`Workspace exceeds maximum file count (${MAX_WORKSPACE_FILES}).`);
  }

  const entries: Array<{ path: string; content: Uint8Array }> = [];
  for (const rel of relPaths) {
    const fullPath = join(cwd, ...rel.split("/"));
    let info;
    try {
      info = await lstat(fullPath);
    } catch {
      // File may have been deleted from working tree while still in git index.
      continue;
    }
    if (!info.isFile() || info.isSymbolicLink()) continue;
    const content = await readFile(fullPath);
    entries.push({ path: rel, content });
  }

  const archive = buildTarGz(entries);
  if (archive.byteLength > MAX_WORKSPACE_ARCHIVE_BYTES) {
    throw new Error(
      `Packed workspace (${Math.ceil(archive.byteLength / (1024 * 1024))} MiB) exceeds the 20 MiB upload limit.`,
    );
  }
  return { archive, fileCount: entries.length };
}

/**
 * Apply a unified git diff patch atomically to `cwd` via `git apply`.
 */
export async function applyUnifiedDiff(cwd: string, diff: string): Promise<void> {
  if (!diff.trim()) {
    throw new Error("Diff is empty — there are no changes to apply.");
  }
  await new Promise<void>((resolve, reject) => {
    const proc = spawn("git", ["apply", "--whitespace=nowarn", "-"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => reject(new Error(`Failed to invoke git apply: ${err.message}`)));
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git apply failed (exit ${code}): ${stderr.trim() || "patch could not be applied"}`));
    });
    proc.stdin.end(diff, "utf8");
  });
}
