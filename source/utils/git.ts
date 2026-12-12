import { execFile } from "node:child_process";

/** Run a short git command, returning trimmed stdout or null on failure. */
function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, cwd: process.cwd() }, (err, stdout) => {
      // git status uses a leading space for an unstaged-only change.
      resolve(err ? null : stdout.trimEnd());
    });
  });
}

/**
 * The current branch name, or the short commit hash when HEAD is detached.
 * Returns null outside a git repository (or when git cannot report HEAD).
 */
export async function getCurrentBranchLabel(): Promise<string | null> {
  const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch) {
    // A repository with no commits yet has no HEAD commit, but HEAD still names its branch.
    return (await run("git", ["symbolic-ref", "--short", "-q", "HEAD"])) || null;
  }
  if (branch === "HEAD") {
    return (await run("git", ["rev-parse", "--short", "HEAD"])) || null;
  }
  return branch;
}

export interface GitContext {
  isRepo: boolean;
  branch: string;
  status: string;
  recentCommits: string;
  remoteUrl: string;
}

/** Gather lightweight git metadata used to ground the system prompt in current repo state. */
export async function getGitContext(): Promise<GitContext | null> {
  const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch) return null;

  const [status, log, remote] = await Promise.all([
    run("git", ["status", "--short"]),
    run("git", ["log", "--oneline", "-5"]),
    run("git", ["remote", "get-url", "origin"]),
  ]);

  return {
    isRepo: true,
    branch,
    status: status === null ? "(status unavailable)" : status || "(clean)",
    recentCommits: log ?? "",
    remoteUrl: remote ?? "",
  };
}

const MAX_STATUS_ENTRIES = 50;
const UNMERGED_STATUS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function compactGitStatus(status: string): string {
  const entries = status.split("\n");
  if (entries.length <= MAX_STATUS_ENTRIES) return status;

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  for (const entry of entries) {
    const code = entry.slice(0, 2);
    if (code === "??") {
      untracked++;
    } else if (UNMERGED_STATUS.has(code)) {
      conflicted++;
    } else {
      if (code[0] !== " ") staged++;
      if (code[1] !== " ") unstaged++;
    }
  }

  return [
    ...entries.slice(0, MAX_STATUS_ENTRIES),
    `… and ${entries.length - MAX_STATUS_ENTRIES} more status entries`,
    `Status totals: ${staged} staged, ${unstaged} unstaged, ${untracked} untracked, ${conflicted} conflicted`,
  ].join("\n");
}

/** Convert git metadata into a compact prompt block suitable for the system message. */
export function formatGitPrompt(ctx: GitContext): string {
  const lines = [
    `Git branch: ${ctx.branch}`,
    `Git status:\n${compactGitStatus(ctx.status)}`,
  ];
  if (ctx.recentCommits) {
    lines.push(`Recent commits:\n${ctx.recentCommits}`);
  }
  return lines.join("\n");
}
