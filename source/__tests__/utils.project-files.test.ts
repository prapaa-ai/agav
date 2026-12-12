import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getProjectFileIndex, invalidateProjectFileIndex, rankProjectFiles } from "../utils/project-files.js";

describe("rankProjectFiles", () => {
  const files = [
    "source/components/status-bar.tsx",
    "docs/status.md",
    "status.ts",
    "source/status-bar-helpers.tsx",
    "source/components/other.tsx",
  ];

  it("ranks prefix matches on the file name first, then shorter paths", () => {
    expect(rankProjectFiles(files, "status", 10)).toEqual([
      "status.ts",
      "docs/status.md",
      "source/status-bar-helpers.tsx",
      "source/components/status-bar.tsx",
    ]);
  });

  it("matches case-insensitively and ignores directory names", () => {
    expect(rankProjectFiles(files, "STATUS-BAR", 10)).toEqual([
      "source/status-bar-helpers.tsx",
      "source/components/status-bar.tsx",
    ]);
    expect(rankProjectFiles(files, "components", 10)).toEqual([]);
  });

  it("returns nothing for a query containing a slash or an empty query", () => {
    expect(rankProjectFiles(files, "source/status", 10)).toEqual([]);
    expect(rankProjectFiles(files, "", 10)).toEqual([]);
  });

  it("respects the limit and hides dotfiles unless the query starts with a dot", () => {
    const withHidden = [".env.example", "config/.eslintrc", "config/env.ts"];
    expect(rankProjectFiles(withHidden, "env", 10)).toEqual(["config/env.ts"]);
    expect(rankProjectFiles(withHidden, ".env", 10)).toEqual([".env.example"]);
    expect(rankProjectFiles(files, "s", 2)).toHaveLength(2);
  });
});

describe("getProjectFileIndex", () => {
  let root: string;
  let previousCeiling: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agav-project-files-"));
    // Stop git from discovering an enclosing repository (tmpdir may sit inside a clone),
    // so the index takes the non-git walk path this test exercises.
    previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dirname(root);
    mkdirSync(join(root, "source", "components"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "source", "components", "status-bar.tsx"), "");
    writeFileSync(join(root, "node_modules", "pkg", "status-bar.js"), "");
  });

  afterEach(() => {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    rmSync(root, { recursive: true, force: true });
  });

  it("indexes nested files and skips excluded directories when git is unavailable", async () => {
    const files = await getProjectFileIndex(root);
    expect(files).toContain("source/components/status-bar.tsx");
    expect(files.some((path) => path.startsWith("node_modules/"))).toBe(false);
  });

  it("refreshes immediately after the cached index is invalidated", async () => {
    const initial = await getProjectFileIndex(root);
    expect(initial).not.toContain("new-file.ts");

    writeFileSync(join(root, "new-file.ts"), "");
    expect(await getProjectFileIndex(root)).not.toContain("new-file.ts");

    invalidateProjectFileIndex(root);
    expect(await getProjectFileIndex(root)).toContain("new-file.ts");
  });

  it("never suggests a tracked symlink that points outside the workspace", async () => {
    const outside = mkdtempSync(join(tmpdir(), "agav-project-files-outside-"));
    try {
      writeFileSync(join(outside, "secret-status.txt"), "");
      symlinkSync(join(outside, "secret-status.txt"), join(root, "secret-status.txt"));
      writeFileSync(join(root, "status-notes.md"), "");
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "-A"], { cwd: root });

      const files = await getProjectFileIndex(root);
      expect(files).toContain("status-notes.md");
      expect(files).not.toContain("secret-status.txt");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
