import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

import { execFile } from "node:child_process";
import { githubTool } from "../tools/github.js";

const ghCalls = () => vi.mocked(execFile).mock.calls.map((call) => call[1] as string[]);

describe("tools/github comments", () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation((...args: any[]) => {
      const cb = args[args.length - 1];
      const ghArgs = args[1] as string[];
      cb(null, ghArgs[0] === "auth" ? "" : "https://github.com/o/r/issues/7#issuecomment-1\n", "");
      return undefined as any;
    });
  });

  it.each([
    ["comment_issue", "issue"],
    ["comment_pr", "pr"],
  ])("%s passes a multiline body that starts with a hyphen through unchanged", async (operation, kind) => {
    const body = "- first point\n--second\n\nthanks";

    const result = await githubTool.execute({ operation, number: 7, body });

    expect(result).toEqual({ output: "https://github.com/o/r/issues/7#issuecomment-1\n", isError: false });
    expect(ghCalls()).toEqual([["auth", "status"], [kind, "comment", "7", "--body", body]]);
  });

  it.each([0, -3, 1.5, "12", undefined])("rejects number %s before running a comment", async (number) => {
    const result = await githubTool.execute({ operation: "comment_issue", number, body: "hi" });

    expect(result.isError).toBe(true);
    expect(result.output).toBe("A positive integer issue or PR number is required.");
    expect(ghCalls()).toEqual([["auth", "status"]]);
  });

  it("rejects an empty comment body", async () => {
    const result = await githubTool.execute({ operation: "comment_pr", number: 7, body: "  \n" });

    expect(result).toEqual({ output: "Comment body is required.", isError: true });
    expect(ghCalls()).toEqual([["auth", "status"]]);
  });

  it("reports a failed comment as an error", async () => {
    vi.mocked(execFile).mockImplementation((...args: any[]) => {
      const cb = args[args.length - 1];
      const ghArgs = args[1] as string[];
      if (ghArgs[0] === "auth") cb(null, "", "");
      else cb(Object.assign(new Error("gh failed"), { code: 1 }), "", "GraphQL: Could not resolve to an issue\n");
      return undefined as any;
    });

    const result = await githubTool.execute({ operation: "comment_issue", number: 99999, body: "hi" });

    expect(result).toEqual({ output: "GraphQL: Could not resolve to an issue\n", isError: true });
  });
});

describe("GitHub explicit repository", () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, "ok", "");
      return {} as ReturnType<typeof execFile>;
    });
  });

  it.each([
    ["view_pr", ["pr", "view", "7"]],
    ["list_prs", ["pr", "list"]],
    ["create_pr", ["pr", "create", "--title", "Title", "--body", "Body"]],
    ["view_issue", ["issue", "view", "7"]],
    ["list_issues", ["issue", "list"]],
    ["create_issue", ["issue", "create", "--title", "Title", "--body", "Body"]],
  ])("adds the repository only to the %s command", async (operation, argv) => {
    expect((await githubTool.execute({ operation, repo: "owner/repo", number: 7, title: "Title", body: "Body" })).isError).toBe(false);
    expect(ghCalls()).toEqual([["auth", "status"], [...argv, "--repo", "owner/repo"]]);
  });

  it("checks authentication on an explicit host", async () => {
    await githubTool.execute({ operation: "list_issues", repo: "github.example.com/owner/repo" });
    expect(ghCalls()).toEqual([
      ["auth", "status", "--hostname", "github.example.com"],
      ["issue", "list", "--repo", "github.example.com/owner/repo"],
    ]);
  });

  it.each(["owner", "https://github.com/owner/repo", "owner/../repo", "owner/..", null])("rejects malformed target %j before invoking gh", async (repo) => {
    expect((await githubTool.execute({ operation: "list_issues", repo })).isError).toBe(true);
    expect(execFile).not.toHaveBeenCalled();
  });
});

it.each(["view_pr", "view_issue"])("rejects invalid issue and PR numbers for %s", async (operation) => {
  vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
    (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, "", "");
    return {} as ReturnType<typeof execFile>;
  });
  for (const number of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    vi.mocked(execFile).mockClear();
    expect((await githubTool.execute({ operation, number })).isError).toBe(true);
    expect(ghCalls()).toEqual([["auth", "status"]]);
  }
});

describe("GitHub list state filtering", () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, "", "");
      return {} as ReturnType<typeof execFile>;
    });
  });

  it.each([
    ["list_prs", "open", "No open PRs."],
    ["list_prs", "closed", "No closed PRs."],
    ["list_prs", "merged", "No merged PRs."],
    ["list_prs", "all", "No PRs found."],
    ["list_issues", "open", "No open issues."],
    ["list_issues", "closed", "No closed issues."],
    ["list_issues", "all", "No issues found."],
  ])("passes --state %s for %s with explicit repo and accurate empty message", async (operation, state, emptyMsg) => {
    const res = await githubTool.execute({ operation, state, repo: "owner/repo" });
    expect(res).toEqual({ output: emptyMsg, isError: false });
    const cmd = operation === "list_prs" ? "pr" : "issue";
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list", "--state", state, "--repo", "owner/repo"],
    ]);
  });

  it.each([
    { operation: "list_issues", state: "merged" },
    { operation: "list_prs", state: "draft" },
    { operation: "list_prs", state: 123 },
    { operation: "view_pr", state: "open", number: 1 },
  ])("rejects unsupported state combination %j before invoking gh", async (input) => {
    const res = await githubTool.execute(input);
    expect(res.isError).toBe(true);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe("GitHub list limit", () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, "ok", "");
      return {} as ReturnType<typeof execFile>;
    });
  });

  it.each([
    ["list_prs", "pr", 1],
    ["list_prs", "pr", 100],
    ["list_issues", "issue", 1],
    ["list_issues", "issue", 50],
  ])("passes --limit $2 for $0 and composes with state and repo", async (operation, cmd, limit) => {
    const res = await githubTool.execute({ operation, limit, state: "closed", repo: "owner/repo" });
    expect(res).toEqual({ output: "ok", isError: false });
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list", "--state", "closed", "--limit", String(limit), "--repo", "owner/repo"],
    ]);
  });

  it.each([
    ["list_prs", "pr"],
    ["list_issues", "issue"],
  ])("omits --limit for %s when limit is not provided", async (operation, cmd) => {
    const res = await githubTool.execute({ operation });
    expect(res.isError).toBe(false);
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list"],
    ]);
  });

  it.each([
    { operation: "list_issues", limit: 0 },
    { operation: "list_issues", limit: -5 },
    { operation: "list_issues", limit: 101 },
    { operation: "list_prs", limit: 1.5 },
    { operation: "list_prs", limit: "10" },
    { operation: "list_prs", limit: null },
    { operation: "list_prs", limit: Number.NaN },
    { operation: "view_pr", limit: 5, number: 1 },
    { operation: "create_issue", limit: 5, title: "Title" },
    { operation: "comment_pr", limit: 5, number: 1, body: "hi" },
  ])("rejects invalid or unsupported limit input %j before invoking gh", async (input) => {
    const res = await githubTool.execute(input);
    expect(res.isError).toBe(true);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe("GitHub list label filtering", () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, "ok", "");
      return {} as ReturnType<typeof execFile>;
    });
  });

  it.each([
    ["list_prs", "pr"],
    ["list_issues", "issue"],
  ])("passes --label as one argument for %s and composes with state, limit and repo", async (operation, cmd) => {
    const res = await githubTool.execute({ operation, label: "good first issue", state: "closed", limit: 5, repo: "owner/repo" });
    expect(res).toEqual({ output: "ok", isError: false });
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list", "--state", "closed", "--limit", "5", "--label", "good first issue", "--repo", "owner/repo"],
    ]);
  });

  it.each([
    ["list_prs", "pr"],
    ["list_issues", "issue"],
  ])("trims surrounding spaces from the label for %s", async (operation, cmd) => {
    const res = await githubTool.execute({ operation, label: " bug " });
    expect(res.isError).toBe(false);
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list", "--label", "bug"],
    ]);
  });

  it.each([
    ["list_prs", "pr"],
    ["list_issues", "issue"],
  ])("omits --label for %s when label is not provided", async (operation, cmd) => {
    const res = await githubTool.execute({ operation });
    expect(res.isError).toBe(false);
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list"],
    ]);
  });

  it.each([
    { operation: "list_issues", label: "" },
    { operation: "list_issues", label: "   " },
    { operation: "list_prs", label: 123 },
    { operation: "list_prs", label: null },
    { operation: "list_prs", label: ["bug"] },
    { operation: "list_issues", label: "bug,enhancement" },
    { operation: "list_prs", label: 'say "hi"' },
    { operation: "view_pr", label: "bug", number: 1 },
    { operation: "create_issue", label: "bug", title: "Title" },
    { operation: "comment_issue", label: "bug", number: 1, body: "hi" },
  ])("rejects invalid or unsupported label input %j before invoking gh", async (input) => {
    const res = await githubTool.execute(input);
    expect(res.isError).toBe(true);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe("GitHub list author filtering", () => {
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: null, stdout: string, stderr: string) => void)(null, "ok", "");
      return {} as ReturnType<typeof execFile>;
    });
  });

  it.each([
    ["list_prs", "pr"],
    ["list_issues", "issue"],
  ])("passes --author as one argument for %s and composes with state, limit, label and repo", async (operation, cmd) => {
    const res = await githubTool.execute({ operation, author: "octocat", label: "bug", state: "closed", limit: 5, repo: "owner/repo" });
    expect(res).toEqual({ output: "ok", isError: false });
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list", "--state", "closed", "--limit", "5", "--label", "bug", "--author", "octocat", "--repo", "owner/repo"],
    ]);
  });

  it.each([
    ["list_prs", "pr"],
    ["list_issues", "issue"],
  ])("accepts @me and trims surrounding spaces for %s", async (operation, cmd) => {
    const res = await githubTool.execute({ operation, author: " @me " });
    expect(res.isError).toBe(false);
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list", "--author", "@me"],
    ]);
  });

  it.each([
    ["list_prs", "pr"],
    ["list_issues", "issue"],
  ])("omits --author for %s when author is not provided", async (operation, cmd) => {
    const res = await githubTool.execute({ operation });
    expect(res.isError).toBe(false);
    expect(ghCalls()).toEqual([
      ["auth", "status"],
      [cmd, "list"],
    ]);
  });

  it.each([
    { operation: "list_issues", author: "" },
    { operation: "list_issues", author: "   " },
    { operation: "list_prs", author: 123 },
    { operation: "list_prs", author: null },
    { operation: "list_prs", author: ["octocat"] },
    { operation: "view_pr", author: "octocat", number: 1 },
    { operation: "create_issue", author: "octocat", title: "Title" },
    { operation: "comment_issue", author: "octocat", number: 1, body: "hi" },
  ])("rejects invalid or unsupported author input %j before invoking gh", async (input) => {
    const res = await githubTool.execute(input);
    expect(res.isError).toBe(true);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe("GitHub list comments", () => {
  const mockGh = (stdout: string, exitCode = 0, stderr = "") => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const ghArgs = args[1] as string[];
      const cb = args.at(-1) as (error: unknown, stdout: string, stderr: string) => void;
      if (ghArgs[0] === "auth") cb(null, "", "");
      else cb(exitCode === 0 ? null : Object.assign(new Error("gh failed"), { code: exitCode }), stdout, stderr);
      return {} as ReturnType<typeof execFile>;
    });
  };

  it.each([
    ["list_issue_comments", "issue"],
    ["list_pr_comments", "pr"],
  ])("%s formats author, timestamp, and multiline body using the explicit repo", async (operation, kind) => {
    mockGh(JSON.stringify({
      comments: [
        { author: { login: "alice" }, createdAt: "2026-01-02T03:04:05Z", body: "first\n- point" },
        { author: { login: "bob" }, createdAt: "2026-01-03T00:00:00Z", body: "second" },
      ],
    }));

    const result = await githubTool.execute({ operation, number: 7, repo: "owner/repo" });

    expect(result).toEqual({
      output: "@alice at 2026-01-02T03:04:05Z:\nfirst\n- point\n\n---\n\n@bob at 2026-01-03T00:00:00Z:\nsecond",
      isError: false,
    });
    expect(vi.mocked(execFile).mock.calls.map((c) => c[1])).toEqual([
      ["auth", "status"],
      [kind, "view", "7", "--json", kind === "pr" ? "comments,reviews" : "comments", "--repo", "owner/repo"],
    ]);
  });

  it("includes PR review bodies and states merged with comments by time", async () => {
    mockGh(JSON.stringify({
      comments: [{ author: { login: "alice" }, createdAt: "2026-01-02T00:00:00Z", body: "first" }],
      reviews: [
        { author: { login: "bob" }, submittedAt: "2026-01-03T00:00:00Z", state: "CHANGES_REQUESTED", body: "please fix" },
        { author: { login: "carol" }, submittedAt: "2026-01-01T00:00:00Z", state: "COMMENTED", body: "" },
        { author: { login: "dan" }, submittedAt: "2026-01-04T00:00:00Z", state: "APPROVED", body: "" },
      ],
    }));

    const result = await githubTool.execute({ operation: "list_pr_comments", number: 7 });

    expect(result).toEqual({
      output: "@alice at 2026-01-02T00:00:00Z:\nfirst\n\n---\n\n@bob reviewed (CHANGES_REQUESTED) at 2026-01-03T00:00:00Z:\nplease fix\n\n---\n\n@dan reviewed (APPROVED) at 2026-01-04T00:00:00Z:\n",
      isError: false,
    });
  });

  it("reports an item with no comments clearly", async () => {
    mockGh(JSON.stringify({ comments: [] }));

    const result = await githubTool.execute({ operation: "list_issue_comments", number: 7 });

    expect(result).toEqual({ output: "No comments on issue #7.", isError: false });
  });

  it("truncates long output and says so", async () => {
    const big = "x".repeat(15000);
    mockGh(JSON.stringify({
      comments: [
        { author: { login: "a" }, createdAt: "t1", body: big },
        { author: { login: "b" }, createdAt: "t2", body: big },
      ],
    }));

    const result = await githubTool.execute({ operation: "list_pr_comments", number: 7 });

    expect(result.isError).toBe(false);
    expect(result.output.length).toBeLessThanOrEqual(20000 + 100);
    expect(result.output).toContain("[Output truncated: showing the last 1 of 2 comment(s) on pr #7.]");
    expect(result.output.startsWith("@b at t2:")).toBe(true);
  });

  it("keeps the newest comments when older ones must be dropped", async () => {
    const body = "y".repeat(9000);
    mockGh(JSON.stringify({
      comments: [
        { author: { login: "old" }, createdAt: "t0", body: "OLDEST" + body },
        { author: { login: "mid" }, createdAt: "t1", body },
        { author: { login: "new" }, createdAt: "t2", body: "NEWEST" + body },
      ],
    }));

    const result = await githubTool.execute({ operation: "list_issue_comments", number: 7 });

    expect(result.isError).toBe(false);
    expect(result.output).toContain("@new at t2:\nNEWEST");
    expect(result.output).not.toContain("OLDEST");
    expect(result.output).toContain("[Output truncated: showing the last 2 of 3 comment(s) on issue #7.]");
  });

  it("passes GitHub errors through as tool errors", async () => {
    mockGh("", 1, "GraphQL: Could not resolve to an issue\n");

    const result = await githubTool.execute({ operation: "list_issue_comments", number: 99999 });

    expect(result).toEqual({ output: "GraphQL: Could not resolve to an issue\n", isError: true });
  });

  it.each([0, -1, 1.5, "7", undefined])("rejects number %s before calling gh", async (number) => {
    mockGh("{}");

    const result = await githubTool.execute({ operation: "list_pr_comments", number });

    expect(result).toEqual({ output: "A positive integer issue or PR number is required.", isError: true });
    expect(vi.mocked(execFile).mock.calls.map((c) => c[1])).toEqual([["auth", "status"]]);
  });
});
