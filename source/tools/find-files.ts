import { execFile } from "node:child_process";
import { lstat, readdir, stat } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { platform } from "node:os";
import { leanFeatureEnabled } from "../agent/optimization.js";
import type { ToolDefinition, ToolResult } from "./types.js";
import { FILE_SCAN_SKIP_DIRS } from "../utils/file-scan-directories.js";
const DEFAULT_MAX_RESULTS = 200;
const LEAN_BROAD_MAX_RESULTS = 50;
const LEAN_INCOMPLETE_HINT = " (results incomplete; narrow path/pattern or increase max_results before concluding absence)";

/**
 * Convert a glob to a RegExp. `*` and `?` stay inside one path segment, `**` crosses
 * segments and `{a,b}` lists alternatives. Brackets are literal, as in `app/[id]/page.tsx`.
 */
function globToRegex(glob: string, ignoreCase = true): RegExp {
  const translate = (part: string): string =>
    part.replace(/\{([^{}]*,[^{}]*)\}|(?<![^/])(?:\*\*\/)+|\*+|[?.+^${}()|[\]\\]/g, (token, list?: string) => {
      if (list !== undefined) return `(?:${list.split(",").map(translate).join("|")})`;
      if (token.endsWith("/")) return "(?:.*/)?";
      if (token.startsWith("*")) return token === "*" ? "[^/]*" : ".*";
      return token === "?" ? "[^/]" : `\\${token}`;
    });
  return new RegExp(`^${translate(glob)}$`, ignoreCase ? "is" : "s");
}

/** Native `find -name` only sees the file name and has no `{a,b}`, so it finds nothing for these. */
function needsJsMatcher(pattern: string): boolean {
  return pattern.includes("/") || /\{[^{}]*,[^{}]*\}/.test(pattern);
}

/** Pure Node.js recursive find implementation for platforms without find. */
async function nodeFind(searchPath: string, pattern: RegExp, limit: number, matchPath: boolean): Promise<string[]> {
  const results: string[] = [];

  async function walkDir(dir: string): Promise<void> {
    if (results.length > limit) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length > limit) return;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!FILE_SCAN_SKIP_DIRS.has(entry.name)) {
          await walkDir(fullPath);
        }
      } else if (entry.isFile()) {
        const subject = matchPath ? relative(searchPath, fullPath).split(sep).join("/") : entry.name;
        if (pattern.test(subject)) {
          results.push(fullPath);
        }
      }
    }
  }

  await walkDir(searchPath);
  return results;
}

/** Run native find and return output. Rejects if find is not found or not Unix find. */
function nativeFind(pattern: string, searchPath: string): Promise<{ stdout: string; stderr: string; maxBufferExceeded?: boolean }> {
  // -path uses glob matching on both BSD and GNU find. Exempt only the
  // literal starting root, even when it is itself an excluded directory.
  const rootPattern = searchPath.replace(/[\[\]*?\\]/g, (char) => "\\" + char);
  const excludedNames = Array.from(FILE_SCAN_SKIP_DIRS).flatMap((dir, i) =>
    i === 0 ? ["-name", dir] : ["-o", "-name", dir]);
  const args = [
    searchPath,
    "(", "-type", "d", "!", "-path", rootPattern,
    "(", ...excludedNames, ")", "-prune", ")",
    "-o", "(", "-type", "f", "-name", pattern, "-print", ")",
  ];

  return new Promise((resolve, reject) => {
    execFile("find", args, { maxBuffer: 200_000, timeout: 15_000 }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
        reject(error);
      } else if (error) {
        // On Windows, `find` exists but is a completely different command
        // (string search, not file search). It will error with unexpected args.
        // Detect this and reject so we fall through to the Node.js impl.
        if (stderr && /parameter format/i.test(stderr)) {
          reject(new Error("Windows find.exe is not Unix find"));
        }
        resolve({ stdout: stdout || "", stderr: stderr || error.message, maxBufferExceeded: (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      } else {
        resolve({ stdout: stdout || "", stderr: "" });
      }
    });
  });
}

export const findFilesTool: ToolDefinition = {
  schema: {
    name: "find_files",
    description:
      "Find files matching a glob pattern. Returns absolute paths by default, or paths relative to the search root when relative_paths is true. " +
      "Useful for discovering project structure or locating specific file types.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Glob for the file name (e.g. '*.tsx', 'config*', '*.{js,ts}'), or for the path below the search directory when it contains '/' (e.g. 'src/**/*.ts')",
        },
        path: {
          type: "string",
          description: "Directory or file to search (default: current directory)",
        },
        relative_paths: {
          type: "boolean",
          description: "Show paths relative to the search directory; a matching file used as the root is shown by its name",
        },
        ignore_case: {
          type: "boolean",
          description: "Ignore case when matching file names (default: false on Unix, true on Windows or without native find)",
        },
        max_results: {
          type: "integer",
          minimum: 1,
          description: `Maximum number of file paths to return (default: ${DEFAULT_MAX_RESULTS})`,
        },
      },
      required: ["pattern"],
    },
  },

  async execute(input, context): Promise<ToolResult> {
    const relativePaths = input.relative_paths;
    if (relativePaths !== undefined && typeof relativePaths !== "boolean") {
      return { output: "relative_paths must be a boolean", isError: true };
    }
    const ignoreCase = input.ignore_case;
    if (ignoreCase !== undefined && typeof ignoreCase !== "boolean") {
      return { output: "ignore_case must be a boolean", isError: true };
    }
    const requestedLimit = input.max_results;
    if (requestedLimit !== undefined && (
      typeof requestedLimit !== "number" || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1
    )) {
      return { output: "max_results must be a positive safe integer", isError: true };
    }
    // A backslash cannot be part of a file name on Windows, so there it separates directories.
    const rawPattern = platform() === "win32" ? String(input.pattern).replaceAll("\\", "/") : String(input.pattern);
    const pattern = rawPattern.replace(/\/{2,}/g, "/").replace(/^(?:\.\/)+/, "");
    const jsMatcher = needsJsMatcher(pattern);
    const searchPath = resolve(String(input.path ?? "."));
    const policy = context?.optimizationPolicy;
    const useLeanCap = policy?.mode === "lean"
      && leanFeatureEnabled(policy, "search")
      && requestedLimit === undefined
      && await stat(searchPath).then((info) => info.isDirectory(), () => false);
    const limit = requestedLimit ?? (useLeanCap ? LEAN_BROAD_MAX_RESULTS : DEFAULT_MAX_RESULTS);
    const leanHint = useLeanCap ? LEAN_INCOMPLETE_HINT : "";
    const displayPath = (path: string) => relativePaths
      ? relative(searchPath, path) || basename(path)
      : path;

    // On Windows, always use the Node.js fallback since Unix find is not available.
    // On Unix, try native find first for speed, fall back to Node.js if not found.
    // An explicit ignore_case promises the same matching on every platform, but native
    // `find -name/-iname` matches by locale: `-iname` folds some non-ASCII file names
    // (K.js with a Kelvin sign matches "k.js" under UTF-8) and none under LC_ALL=C. So an
    // explicit ignore_case always uses the shared JS matcher below; omitting it keeps the
    // native default.
    if (platform() !== "win32" && ignoreCase === undefined && !jsMatcher) {
      try {
        const result = await nativeFind(pattern, searchPath);
        if (result.stdout) {
          const lines = result.stdout.split("\n").filter(Boolean);
          if ((requestedLimit !== undefined || useLeanCap) && result.stderr) {
            const completeLines = result.stdout.endsWith("\n") ? lines : lines.slice(0, -1);
            if (result.maxBufferExceeded && completeLines.length >= limit) {
              return { output: completeLines.slice(0, limit).map(displayPath).join("\n") + `\n... results truncated${leanHint}`, isError: false };
            }
            return {
              output: completeLines.slice(0, limit).map(displayPath).join("\n") + "\nSearch incomplete: " + result.stderr,
              isError: true,
            };
          }
          const omitted = lines.length - limit;
          const truncated = omitted > 0
            ? lines.slice(0, limit).map(displayPath).join("\n") + `\n... ${omitted} more file${omitted === 1 ? "" : "s"}${leanHint}`
            : relativePaths ? lines.map(displayPath).join("\n") : result.stdout.trimEnd();
          return { output: truncated, isError: false };
        }
        if (result.stderr) {
          return { output: result.stderr, isError: true };
        }
        return { output: "No files found.", isError: false };
      } catch {
        // find not found — fall through to Node.js implementation
      }
    }

    // Node.js fallback (always used on Windows)
    try {
      const regex = globToRegex(pattern, ignoreCase ?? (platform() === "win32" || !jsMatcher));
      const results = await nodeFind(searchPath, regex, limit, pattern.includes("/"));
      if (results.length === 0) {
        const info = await lstat(searchPath);
        if (info.isFile() && regex.test(basename(searchPath))) results.push(searchPath);
      }
      if (results.length === 0) {
        return { output: "No files found.", isError: false };
      }
      const listing = results.slice(0, limit).map(displayPath).join("\n");
      const output = results.length > limit
        ? listing + `\n... results truncated at ${limit} file${limit === 1 ? "" : "s"}${leanHint}`
        : listing;
      return { output, isError: false };
    } catch (err) {
      return { output: `Search failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};
