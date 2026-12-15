import { execFile } from "node:child_process";
import type { ToolDefinition, ToolResult } from "./types.js";

function run(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile("gh", args, { timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        exitCode: err ? (err as NodeJS.ErrnoException & { code?: number }).code ?? 1 : 0,
      });
    });
  });
}

const MAX_COMMENT_OUTPUT_CHARS = 20000;

/** Render `gh ... view --json comments` output as bounded, readable text. */
type Discussion = { author?: { login?: string } | null; createdAt?: string; submittedAt?: string; body?: string; state?: string };
type InlineComment = {
  user?: { login?: string } | null;
  created_at?: string;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  body?: string;
};

/** Quote each body line so that only our own headers and separators start at column 0. */
function quoteBody(body: string): string {
  return body.split("\n").map((line) => `> ${line}`).join("\n");
}

/** A header line followed by the quoted body. An empty body adds no lines. */
function renderEntry(header: string, body: string | undefined): string {
  return body?.trim() ? `${header}:\n${quoteBody(body)}` : `${header}:`;
}

/**
 * Inline review comments are not part of `gh pr view --json`; fetch them from the REST API.
 * `--slurp` returns one array per page. The explicit repo's host is passed through as `--hostname`.
 */
function inlineCommentArgs(repo: string | undefined, number: number): string[] {
  if (repo === undefined) return ["api", `repos/{owner}/{repo}/pulls/${number}/comments`, "--paginate", "--slurp"];
  const parts = repo.split("/");
  const host = parts.length === 3 ? parts[0] : undefined;
  const path = `repos/${parts.slice(-2).join("/")}/pulls/${number}/comments`;
  return ["api", path, "--paginate", "--slurp", ...(host ? ["--hostname", host] : [])];
}

function formatComments(kind: "issue" | "pr", number: number, stdout: string, inlineStdout = "[]"): ToolResult {
  let entries: Array<{ at: number; block: string }>;
  try {
    const parsed = JSON.parse(stdout) as { comments?: unknown; reviews?: unknown };
    const comments = (Array.isArray(parsed.comments) ? parsed.comments : []) as Discussion[];
    // PR review bodies and states carry most review feedback; merge them with conversation comments by time.
    const reviews = (Array.isArray(parsed.reviews) ? parsed.reviews : []) as Discussion[];
    const inline = (JSON.parse(inlineStdout) as unknown[][]).flat() as InlineComment[];
    entries = [
      ...comments.map((c) => ({
        at: Date.parse(c.createdAt ?? "") || 0,
        block: renderEntry(`@${c.author?.login ?? "unknown"} at ${c.createdAt ?? "unknown time"}`, c.body),
      })),
      // Skip drafts (PENDING) and reviews with no body and no state worth showing (plain COMMENTED with empty body).
      ...reviews
        .filter((r) => r.state !== "PENDING")
        .filter((r) => (r.body ?? "").trim() !== "" || (r.state !== undefined && r.state !== "COMMENTED"))
        .map((r) => ({
          at: Date.parse(r.submittedAt ?? "") || 0,
          block: renderEntry(
            `@${r.author?.login ?? "unknown"} reviewed${r.state ? ` (${r.state})` : ""} at ${r.submittedAt ?? "unknown time"}`,
            r.body,
          ),
        })),
      ...inline.map((c) => {
        // JSON-encode the path so a file name containing a newline cannot start a fake header.
        const line = c.line ?? c.original_line;
        const where = `${JSON.stringify(c.path ?? "unknown file")}${line != null ? `:${line}` : ""}`;
        return {
          at: Date.parse(c.created_at ?? "") || 0,
          block: renderEntry(`@${c.user?.login ?? "unknown"} on ${where} at ${c.created_at ?? "unknown time"}`, c.body),
        };
      }),
    ];
  } catch {
    return { output: `Could not parse comments for ${kind} #${number}.`, isError: true };
  }
  entries.sort((a, b) => a.at - b.at);
  if (entries.length === 0) return { output: `No comments on ${kind} #${number}.`, isError: false };

  const blocks = entries.map((e) => e.block);
  // Keep the newest comments when the output must be cut: the latest feedback and decisions matter most.
  const kept: string[] = [];
  let length = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const separatorLength = kept.length === 0 ? 0 : "\n\n---\n\n".length;
    if (length + separatorLength + blocks[i].length > MAX_COMMENT_OUTPUT_CHARS) break;
    kept.unshift(blocks[i]);
    length += separatorLength + blocks[i].length;
  }
  if (kept.length === 0) {
    // The newest comment alone exceeds the cap; show the start of it.
    const truncated = blocks[blocks.length - 1].slice(0, MAX_COMMENT_OUTPUT_CHARS);
    return {
      output: `${truncated}\n\n[Output truncated: showing part of the latest comment on ${kind} #${number}.]`,
      isError: false,
    };
  }
  let output = kept.join("\n\n---\n\n");
  if (kept.length < blocks.length) {
    output += `\n\n[Output truncated: showing the last ${kept.length} of ${blocks.length} comment(s) on ${kind} #${number}.]`;
  }
  return { output, isError: false };
}

/** Validate that the gh CLI is installed and already authenticated. */
async function checkGh(host?: string): Promise<string | null> {
  const { exitCode, stderr } = await run(host ? ["auth", "status", "--hostname", host] : ["auth", "status"]);
  if (exitCode !== 0) {
    return stderr.includes("not logged")
      ? "GitHub CLI is not authenticated. Run: gh auth login"
      : "GitHub CLI (gh) is not available. Install it from https://cli.github.com";
  }
  return null;
}

export const githubTool: ToolDefinition = {
  schema: {
    name: "github",
    description:
      "Interact with GitHub via the gh CLI. Supports creating/viewing PRs and issues, listing their comments (PR listings include review summaries and inline review comments), and commenting on them. " +
      "Requires the gh CLI to be installed and authenticated.",
    // Not marked destructive — loop.ts handles non-SAFE_TOOLS confirmation.
    // This avoids blocking read-only operations like view_pr and list_prs.
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: [
            "create_pr",
            "view_pr",
            "list_prs",
            "create_issue",
            "view_issue",
            "list_issues",
            "comment_issue",
            "comment_pr",
            "list_issue_comments",
            "list_pr_comments",
          ],
          description: "The GitHub operation to perform.",
        },
        repo: {
          type: "string",
          description: "Target OWNER/REPO or HOST/OWNER/REPO. Omit to use gh repository discovery.",
        },
        title: {
          type: "string",
          description: "Title for the PR or issue (required for create operations).",
        },
        body: {
          type: "string",
          description: "Body/description for the PR or issue, or the comment text (required for comment operations).",
        },
        base: {
          type: "string",
          description: "Base branch for the PR (defaults to the repo default branch).",
        },
        number: {
          type: "number",
          description: "PR or issue number (required for view, list comments, and comment operations).",
        },
        state: {
          type: "string",
          enum: ["open", "closed", "merged", "all"],
          description: "Filter state for list_prs (open, closed, merged, all) and list_issues (open, closed, all). Defaults to open.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of items to return for list_prs and list_issues (1 to 100).",
        },
        label: {
          type: "string",
          description: "Filter list_prs and list_issues by a single label name, such as \"good first issue\".",
        },
        author: {
          type: "string",
          description: "Filter list_prs and list_issues by author login, or \"@me\" for the authenticated user.",
        },
      },
      required: ["operation"],
    },
  },

  async execute(input: Record<string, unknown>): Promise<ToolResult> {
    const op = String(input.operation ?? "");
    const state = input.state;
    if (state !== undefined) {
      if (op !== "list_prs" && op !== "list_issues") {
        return { output: `state filter is only supported for list_prs and list_issues, not ${op}.`, isError: true };
      }
      const allowedStates = op === "list_prs"
        ? ["open", "closed", "merged", "all"]
        : ["open", "closed", "all"];
      if (typeof state !== "string" || !allowedStates.includes(state)) {
        return { output: `Invalid state for ${op}: expected ${allowedStates.join(", ")}.`, isError: true };
      }
    }
    const limit = input.limit;
    if (limit !== undefined) {
      if (op !== "list_prs" && op !== "list_issues") {
        return { output: `limit is only supported for list_prs and list_issues, not ${op}.`, isError: true };
      }
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return { output: "Invalid limit: expected an integer from 1 to 100.", isError: true };
      }
    }
    const label = input.label;
    if (label !== undefined) {
      if (op !== "list_prs" && op !== "list_issues") {
        return { output: `label is only supported for list_prs and list_issues, not ${op}.`, isError: true };
      }
      if (typeof label !== "string" || !label.trim()) {
        return { output: "Invalid label: expected a nonblank string.", isError: true };
      }
      if (/[,"]/.test(label)) {
        return { output: "Invalid label: provide one label name without commas or quotes.", isError: true };
      }
    }
    const labelName = typeof label === "string" ? label.trim() : undefined;
    const author = input.author;
    if (author !== undefined) {
      if (op !== "list_prs" && op !== "list_issues") {
        return { output: `author is only supported for list_prs and list_issues, not ${op}.`, isError: true };
      }
      if (typeof author !== "string" || !author.trim()) {
        return { output: "Invalid author: expected a nonblank string.", isError: true };
      }
    }
    const authorName = typeof author === "string" ? author.trim() : undefined;
    const repo = input.repo;
    const repoMatch = typeof repo === "string"
      ? /^(?:([a-z0-9]+(?:[.-][a-z0-9]+)*)\/)?[a-z0-9]+(?:-[a-z0-9]+)*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i.exec(repo)
      : null;
    if (repo !== undefined && !repoMatch) {
      return { output: "Invalid repo: expected OWNER/REPO or HOST/OWNER/REPO.", isError: true };
    }
    const runInRepo = (args: string[]) => run(typeof repo === "string" ? [...args, "--repo", repo] : args);
    const authErr = await checkGh(repoMatch?.[1]);
    if (authErr) return { output: authErr, isError: true };

    const title = String(input.title ?? "");
    const body = String(input.body ?? "");
    const base = String(input.base ?? "");
    const number = input.number;
    const positiveNumber = typeof number === "number" && Number.isSafeInteger(number) && number > 0;

    switch (op) {
      case "create_pr": {
        if (!title) return { output: "Title is required for creating a PR.", isError: true };
        const args = ["pr", "create", "--title", title];
        if (body) args.push("--body", body);
        if (base) args.push("--base", base);
        const result = await runInRepo(args);
        return {
          output: result.stdout || result.stderr,
          isError: result.exitCode !== 0,
        };
      }

      case "view_pr": {
        if (!positiveNumber) return { output: "A positive integer PR number is required.", isError: true };
        const result = await runInRepo(["pr", "view", String(number)]);
        return {
          output: result.stdout || result.stderr,
          isError: result.exitCode !== 0,
        };
      }

      case "list_prs": {
        const args = ["pr", "list"];
        if (typeof state === "string") args.push("--state", state);
        if (typeof limit === "number") args.push("--limit", String(limit));
        if (labelName) args.push("--label", labelName);
        if (authorName) args.push("--author", authorName);
        const emptyMsg = state === "all" ? "No PRs found." : `No ${typeof state === "string" ? state : "open"} PRs.`;
        const result = await runInRepo(args);
        return {
          output: result.stdout || result.stderr || emptyMsg,
          isError: result.exitCode !== 0,
        };
      }

      case "create_issue": {
        if (!title) return { output: "Title is required for creating an issue.", isError: true };
        const args = ["issue", "create", "--title", title];
        if (body) args.push("--body", body);
        const result = await runInRepo(args);
        return {
          output: result.stdout || result.stderr,
          isError: result.exitCode !== 0,
        };
      }

      case "view_issue": {
        if (!positiveNumber) return { output: "A positive integer issue number is required.", isError: true };
        const result = await runInRepo(["issue", "view", String(number)]);
        return {
          output: result.stdout || result.stderr,
          isError: result.exitCode !== 0,
        };
      }

      case "list_issues": {
        const args = ["issue", "list"];
        if (typeof state === "string") args.push("--state", state);
        if (typeof limit === "number") args.push("--limit", String(limit));
        if (labelName) args.push("--label", labelName);
        if (authorName) args.push("--author", authorName);
        const emptyMsg = state === "all" ? "No issues found." : `No ${typeof state === "string" ? state : "open"} issues.`;
        const result = await runInRepo(args);
        return {
          output: result.stdout || result.stderr || emptyMsg,
          isError: result.exitCode !== 0,
        };
      }

      case "list_issue_comments":
      case "list_pr_comments": {
        if (!positiveNumber) return { output: "A positive integer issue or PR number is required.", isError: true };
        const kind = op === "list_pr_comments" ? "pr" : "issue";
        const fields = kind === "pr" ? "comments,reviews" : "comments";
        const result = await runInRepo([kind, "view", String(number), "--json", fields]);
        if (result.exitCode !== 0) return { output: result.stderr || result.stdout, isError: true };
        if (kind === "issue") return formatComments(kind, number as number, result.stdout);
        const inline = await run(inlineCommentArgs(typeof repo === "string" ? repo : undefined, number as number));
        if (inline.exitCode !== 0) {
          // Inline comments are supplementary: keep the comments and reviews already fetched if this call fails.
          const reason = (inline.stderr || inline.stdout).trim().split("\n")[0] || `exit code ${inline.exitCode}`;
          const listed = formatComments(kind, number as number, result.stdout);
          if (listed.isError) return listed;
          return { output: `${listed.output}\n\n[Inline review comments unavailable: ${reason}]`, isError: false };
        }
        return formatComments(kind, number as number, result.stdout, inline.stdout);
      }

      case "comment_issue":
      case "comment_pr": {
        const target = input.number;
        if (typeof target !== "number" || !Number.isSafeInteger(target) || target < 1) {
          return { output: "A positive integer issue or PR number is required.", isError: true };
        }
        if (!body.trim()) return { output: "Comment body is required.", isError: true };
        const kind = op === "comment_pr" ? "pr" : "issue";
        const result = await runInRepo([kind, "comment", String(target), "--body", body]);
        return {
          output: result.stdout || result.stderr,
          isError: result.exitCode !== 0,
        };
      }

      default:
        return { output: `Unknown operation: ${op}`, isError: true };
    }
  },
};
