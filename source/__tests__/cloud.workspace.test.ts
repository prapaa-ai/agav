import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "fflate";
import { describe, it, expect } from "vitest";
import { applyUnifiedDiff, buildTarGz, packWorkspaceArchive } from "../cloud/workspace.js";

const execFileAsync = promisify(execFile);

function listTarNames(gz: Uint8Array): string[] {
  const tar = Buffer.from(gunzipSync(gz));
  const names: string[] = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
    names.push(rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

describe("buildTarGz", () => {
  it("packs regular files, skips .git and parent traversal, and supports >100-byte USTAR paths", () => {
    const deepPath = `${"nested-dir/".repeat(10)}file.txt`;
    expect(deepPath.length).toBeGreaterThan(100);
    const gz = buildTarGz([
      { path: "README.md", content: Buffer.from("# hi\n") },
      { path: ".git/config", content: Buffer.from("nope") },
      { path: "../escape.txt", content: Buffer.from("nope") },
      { path: deepPath, content: Buffer.from("deep\n") },
    ]);
    expect(listTarNames(gz)).toEqual(["README.md", deepPath]);
  });
});

describe("packWorkspaceArchive & applyUnifiedDiff", () => {
  it("respects .gitignore, skips symlinks/.git, and applies a unified diff cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agav-cloud-ws-"));
    try {
      await execFileAsync("git", ["init", "-q"], { cwd: dir });
      await execFileAsync("git", ["config", "user.email", "test@agav.dev"], { cwd: dir });
      await execFileAsync("git", ["config", "user.name", "Agav Test"], { cwd: dir });
      await writeFile(join(dir, ".gitignore"), "ignored.log\n");
      await writeFile(join(dir, "ignored.log"), "secret\n");
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src", "app.ts"), "export const v = 1;\n");
      await symlink(join(dir, "src", "app.ts"), join(dir, "link.ts"));
      await execFileAsync("git", ["add", ".gitignore", "src/app.ts"], { cwd: dir });
      await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

      const packed = await packWorkspaceArchive(dir);
      const names = listTarNames(packed.archive).sort();
      expect(names).toEqual([".gitignore", "src/app.ts"]);
      expect(packed.fileCount).toBe(2);

      const patch = [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1 +1 @@",
        "-export const v = 1;",
        "+export const v = 2;",
        "",
      ].join("\n");
      await applyUnifiedDiff(dir, patch);
      expect(await readFile(join(dir, "src", "app.ts"), "utf8")).toBe("export const v = 2;\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
