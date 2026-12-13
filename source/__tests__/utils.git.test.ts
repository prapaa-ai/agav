import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

import { execFile } from "node:child_process";
import { formatGitPrompt, getCurrentBranchLabel, getGitContext } from "../utils/git.js";

/** Route each git invocation (keyed by its args) to a canned result. */
function mockGit(replies: Record<string, { err?: boolean; out?: string }>) {
  vi.mocked(execFile).mockImplementation((...args: any[]) => {
    const cb = args[args.length - 1];
    const reply = replies[(args[1] as string[]).join(" ")] ?? { err: true };
    cb(reply.err ? new Error("git failed") : null, reply.out ?? "", "");
    return undefined as any;
  });
}

describe("getCurrentBranchLabel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the branch name on a normal checkout", async () => {
    mockGit({ "rev-parse --abbrev-ref HEAD": { out: "feat/footer\n" } });
    await expect(getCurrentBranchLabel()).resolves.toBe("feat/footer");
  });

  it("returns the short commit hash when HEAD is detached", async () => {
    mockGit({
      "rev-parse --abbrev-ref HEAD": { out: "HEAD\n" },
      "rev-parse --short HEAD": { out: "a1b2c3d\n" },
    });
    await expect(getCurrentBranchLabel()).resolves.toBe("a1b2c3d");
  });

  it("returns null when detached and the short hash cannot be read", async () => {
    mockGit({
      "rev-parse --abbrev-ref HEAD": { out: "HEAD" },
      "rev-parse --short HEAD": { err: true },
    });
    await expect(getCurrentBranchLabel()).resolves.toBeNull();
  });

  it("returns the branch of a repository with no commits yet", async () => {
    mockGit({ "symbolic-ref --short -q HEAD": { out: "main\n" } });
    await expect(getCurrentBranchLabel()).resolves.toBe("main");
  });

  it("returns null outside a git repository", async () => {
    mockGit({});
    await expect(getCurrentBranchLabel()).resolves.toBeNull();
  });

  it("returns null when git reports an empty branch name", async () => {
    mockGit({ "rev-parse --abbrev-ref HEAD": { out: "\n" } });
    await expect(getCurrentBranchLabel()).resolves.toBeNull();
  });
});

describe("utils/git", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null when git branch lookup fails", async () => {
    vi.mocked(execFile).mockImplementation((...args: any[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === "function") cb(new Error("git failed"), "", "");
      return undefined as any;
    });
    await expect(getGitContext()).resolves.toBeNull();
  });

  it("preserves the index and working-tree columns of the first status entry", async () => {
    mockGit({
      "rev-parse --abbrev-ref HEAD": { out: "main\n" },
      "status --short": { out: " M changed.ts\nA  staged.ts\n" },
    });
    await expect(getGitContext()).resolves.toMatchObject({ status: " M changed.ts\nA  staged.ts" });
  });

  it("reports clean only when git status succeeds with empty output", async () => {
    mockGit({
      "rev-parse --abbrev-ref HEAD": { out: "main\n" },
      "status --short": { out: "" },
    });
    await expect(getGitContext()).resolves.toMatchObject({ status: "(clean)" });
  });

  it("reports unavailable status without presenting partial stdout as current changes", async () => {
    mockGit({
      "rev-parse --abbrev-ref HEAD": { out: "main\n" },
      "status --short": { err: true, out: "?? partial.ts\n" },
      "log --oneline -5": { out: "a1b2c3 keep working\n" },
    });
    const context = await getGitContext();
    expect(context).toMatchObject({ status: "(status unavailable)", remoteUrl: "" });
    expect(formatGitPrompt(context!)).toBe(
      "Git branch: main\nGit status:\n(status unavailable)\nRecent commits:\na1b2c3 keep working",
    );
  });

  it("keeps a clean status block unchanged", () => {
    expect(formatGitPrompt({
      isRepo: true,
      branch: "main",
      status: "(clean)",
      recentCommits: "",
      remoteUrl: "",
    })).toBe("Git branch: main\nGit status:\n(clean)");
  });

  it("caps long status blocks and counts all status categories", () => {
    const status = [
      " M modified.ts", "A  staged.ts", "MM both.ts", "UU conflicted.ts",
      ...Array.from({ length: 60 }, (_, i) => `?? generated-${i}.ts`),
    ].join("\n");
    const prompt = formatGitPrompt({
      isRepo: true,
      branch: "main",
      status,
      recentCommits: "a1b2c3 fix bug",
      remoteUrl: "",
    });

    expect(prompt).toContain("?? generated-45.ts");
    expect(prompt).not.toContain("?? generated-46.ts");
    expect(prompt).toContain("… and 14 more status entries");
    expect(prompt).toContain("Status totals: 2 staged, 2 unstaged, 60 untracked, 1 conflicted");
    expect(prompt).toContain("Recent commits:\na1b2c3 fix bug");
  });

  it("formats git prompt with status and commits", () => {
    const prompt = formatGitPrompt({
      isRepo: true,
      branch: "main",
      status: "M source/app.tsx",
      recentCommits: "a1b2c3 fix bug\nd4e5f6 add tests",
      remoteUrl: "git@github.com:org/repo.git",
    });

    expect(prompt).toContain("main");
    expect(prompt).toContain("M source/app.tsx");
    expect(prompt).toContain("a1b2c3 fix bug");
  });
});
