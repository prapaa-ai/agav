import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getProjectFileIndex,
  indexProjectFiles,
  invalidateProjectFileIndex,
  peekProjectFileIndex,
  rankProjectFiles,
} from "../utils/project-files.js";

/** Directory paths whose next `readdir` pauses until the test releases it. */
const holds = vi.hoisted(() => new Map<string, { reached: () => void; released: Promise<void> }>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const path = String(args[0]);
      const hold = holds.get(path);
      if (hold) {
        holds.delete(path);
        hold.reached();
        await hold.released;
      }
      return actual.readdir(...args);
    },
  };
});

/** Paths currently returned by the index, for assertions that only care about file paths. */
async function indexedPaths(root: string): Promise<string[]> {
  return (await getProjectFileIndex(root)).map((file) => file.path);
}

describe("rankProjectFiles", () => {
  const files = indexProjectFiles([
    "source/components/status-bar.tsx",
    "docs/status.md",
    "status.ts",
    "source/status-bar-helpers.tsx",
    "source/components/other.tsx",
  ]);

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
    const withHidden = indexProjectFiles([".env.example", "config/.eslintrc", "config/env.ts"]);
    expect(rankProjectFiles(withHidden, "env", 10)).toEqual(["config/env.ts"]);
    expect(rankProjectFiles(withHidden, ".env", 10)).toEqual([".env.example"]);
    expect(rankProjectFiles(files, "s", 2)).toHaveLength(2);
  });

  it("matches the full-sort ordering for a broad query on a 50,000-path index", () => {
    const paths = Array.from({ length: 50_000 }, (_, index) =>
      `packages/feature-${index % 37}/status-${String(index).padStart(5, "0")}-${index % 5 === 0 ? "x" : "y"}.ts`,
    );
    // Make sure a scan cannot stop after the first `limit` matches: the best result is last.
    paths[paths.length - 1] = "status.ts";
    const largeIndex = indexProjectFiles(paths);

    const reference = (limit: number): string[] => {
      const ranked: Array<{ path: string; tier: number }> = [];
      for (const file of largeIndex) {
        const tier = file.name.startsWith("status") ? 0 : file.name.includes("status") ? 1 : -1;
        if (tier >= 0) ranked.push({ path: file.path, tier });
      }
      ranked.sort((a, b) =>
        a.tier - b.tier
        || a.path.length - b.path.length
        || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return ranked.slice(0, limit).map((item) => item.path);
    };

    for (const limit of [10, 20]) {
      const actual = rankProjectFiles(largeIndex, "status", limit);
      expect(actual).toEqual(reference(limit));
      expect(actual).toHaveLength(limit);
    }
    expect(rankProjectFiles(largeIndex, "status", 10)[0]).toBe("status.ts");
  });

  it("keeps the sorted candidate buffer bounded while scanning a 50,000-path index", () => {
    const largeIndex = indexProjectFiles(
      Array.from({ length: 50_000 }, (_, index) => `src/status-${String(index).padStart(5, "0")}.ts`),
    );
    const sortSpy = vi.spyOn(Array.prototype, "sort");
    try {
      expect(rankProjectFiles(largeIndex, "status", 10)).toHaveLength(10);
      const sortedLengths = sortSpy.mock.contexts.map((context) => (context as unknown[]).length);
      expect(Math.max(0, ...sortedLengths)).toBeLessThanOrEqual(10);
    } finally {
      sortSpy.mockRestore();
    }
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
    const files = await indexedPaths(root);
    expect(files).toContain("source/components/status-bar.tsx");
    expect(files.some((path) => path.startsWith("node_modules/"))).toBe(false);
  });

  it("refreshes immediately after the cached index is invalidated", async () => {
    const initial = await indexedPaths(root);
    expect(initial).not.toContain("new-file.ts");

    writeFileSync(join(root, "new-file.ts"), "");
    expect(await indexedPaths(root)).not.toContain("new-file.ts");

    invalidateProjectFileIndex(root);
    expect(await indexedPaths(root)).toContain("new-file.ts");
  });

  it("keeps the previous list readable while an invalidated index rebuilds", async () => {
    await indexedPaths(root);
    writeFileSync(join(root, "fresh-file.ts"), "");

    invalidateProjectFileIndex(root);
    expect(peekProjectFileIndex(root).map((file) => file.path)).toContain("source/components/status-bar.tsx");
    expect(peekProjectFileIndex(root).map((file) => file.path)).not.toContain("fresh-file.ts");

    expect(await indexedPaths(root)).toContain("fresh-file.ts");
    expect(peekProjectFileIndex(root).map((file) => file.path)).toContain("fresh-file.ts");
  });

  it("rebuilds after an invalidation that lands while an earlier build is still listing", async () => {
    let reachedSource!: () => void;
    const sourceReached = new Promise<void>((resolve) => { reachedSource = resolve; });
    let releaseSource!: () => void;
    const sourceReleased = new Promise<void>((resolve) => { releaseSource = resolve; });
    holds.set(join(root, "source"), { reached: reachedSource, released: sourceReleased });

    // The startup build lists the root, then pauses before listing source/.
    const startupBuild = getProjectFileIndex(root);
    await sourceReached;

    invalidateProjectFileIndex(root);
    writeFileSync(join(root, "late-file.ts"), "");
    const afterChange = indexedPaths(root);

    releaseSource();
    expect(await afterChange).toContain("late-file.ts");
    await startupBuild;
  });

  it("never suggests a tracked symlink that points outside the workspace", async () => {
    const outside = mkdtempSync(join(tmpdir(), "agav-project-files-outside-"));
    try {
      writeFileSync(join(outside, "secret-status.txt"), "");
      symlinkSync(join(outside, "secret-status.txt"), join(root, "secret-status.txt"));
      writeFileSync(join(root, "status-notes.md"), "");
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "-A"], { cwd: root });

      const files = await indexedPaths(root);
      expect(files).toContain("status-notes.md");
      expect(files).not.toContain("secret-status.txt");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
