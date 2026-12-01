import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, extname, resolve, sep } from "node:path";
import type { ToolDefinition, ToolResult } from "./types.js";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "build", "dist", ".next", ".agav",
  ".agav-worktrees", "coverage", "__pycache__", ".venv", "venv",
  "target", ".cache", ".turbo",
]);

const SOURCE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi",
  ".go",
  ".rs",
  ".java", ".kt",
  ".c", ".cpp", ".h", ".hpp",
  ".rb",
  ".swift",
  ".vue", ".svelte",
]);

interface FileSymbols {
  path: string;
  symbols: string[];
}

const SYMBOL_PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^export\s+(?:async\s+)?function\s+(\w+)/gm, (m) => `${m[1]}()`],
  [/^export\s+(?:default\s+)?class\s+(\w+)/gm, (m) => `${m[1]} (class)`],
  [/^export\s+(?:default\s+)?interface\s+(\w+)/gm, (m) => `${m[1]} (interface)`],
  [/^export\s+type\s+(\w+)/gm, (m) => `${m[1]} (type)`],
  [/^export\s+const\s+(\w+)/gm, (m) => m[1]!],
  [/^export\s+enum\s+(\w+)/gm, (m) => `${m[1]} (enum)`],
  [/^def\s+(\w+)\s*\(/gm, (m) => `${m[1]}()`],
  [/^class\s+(\w+)[\s:(]/gm, (m) => `${m[1]} (class)`],
  [/^func\s+(\w+)\s*\(/gm, (m) => `${m[1]}()`],
  [/^type\s+(\w+)\s+struct/gm, (m) => `${m[1]} (struct)`],
  [/^type\s+(\w+)\s+interface/gm, (m) => `${m[1]} (interface)`],
  [/^pub\s+(?:async\s+)?fn\s+(\w+)/gm, (m) => `${m[1]}()`],
  [/^pub\s+struct\s+(\w+)/gm, (m) => `${m[1]} (struct)`],
  [/^pub\s+enum\s+(\w+)/gm, (m) => `${m[1]} (enum)`],
  [/^pub\s+trait\s+(\w+)/gm, (m) => `${m[1]} (trait)`],
];

/** Collect lightweight symbol names from a source file without parsing full syntax trees. */
function extractSymbols(content: string): string[] {
  const symbols: string[] = [];
  for (const [pattern, format] of SYMBOL_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(content)) !== null) {
      const sym = format(match);
      if (sym && !symbols.includes(sym)) {
        symbols.push(sym);
      }
    }
  }
  return symbols;
}

async function walkDir(
  dir: string,
  basePath: string,
  results: FileSymbols[],
  maxFiles: number,
  maxDepth: number,
  includeSymbols: boolean,
  includeHidden: boolean,
  depth = 0,
): Promise<void> {
  if (results.length >= maxFiles) return;

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });

  for (const entry of entries) {
    if (results.length >= maxFiles) return;

    if (!includeHidden && entry.name.startsWith(".")) continue;

    if (entry.isDirectory()) {
      if (depth >= maxDepth || SKIP_DIRS.has(entry.name)) continue;
      await walkDir(join(dir, entry.name), basePath, results, maxFiles, maxDepth, includeSymbols, includeHidden, depth + 1);
    } else if (SOURCE_EXTS.has(extname(entry.name))) {
      const filePath = relative(basePath, join(dir, entry.name));
      if (!includeSymbols) {
        results.push({ path: filePath, symbols: [] });
        continue;
      }
      try {
        const content = await readFile(join(dir, entry.name), "utf-8");
        const symbols = extractSymbols(content);
        results.push({ path: filePath, symbols });
      } catch {
        results.push({ path: filePath, symbols: [] });
      }
    }
  }
}

export function formatTree(files: FileSymbols[], pathSep: string = sep): string {
  const tree = new Map<string, FileSymbols[]>();

  for (const file of files) {
    const parts = file.path.split(pathSep);
    const dir = parts.length > 1 ? parts.slice(0, -1).join("/") : ".";
    if (!tree.has(dir)) tree.set(dir, []);
    tree.get(dir)!.push(file);
  }

  const lines: string[] = [];

  for (const [dir, dirFiles] of tree) {
    lines.push(`${dir}/`);
    for (const file of dirFiles) {
      const parts = file.path.split(pathSep);
      const fileName = parts[parts.length - 1]!;
      if (file.symbols.length > 0) {
        lines.push(`  ${fileName} — ${file.symbols.join(", ")}`);
      } else {
        lines.push(`  ${fileName}`);
      }
    }
  }

  return lines.join("\n");
}

export const overviewTool: ToolDefinition = {
  schema: {
    name: "overview",
    description:
      "Get a high-level map of the codebase showing file structure and key symbols " +
      "(functions, classes, types, interfaces) per file. Use this first to understand " +
      "a project's layout before diving into specific files with read_file or grep_search. " +
      "Set include_symbols to false for a structure-only map. " +
      "Returns a condensed tree — not file contents, just the skeleton.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory to map (default: current directory). Use a subdirectory to focus on a specific area.",
        },
        include_symbols: {
          type: "boolean",
          description: "Read files to show symbols (default: true). Set to false for a structure-only map.",
        },
        include_hidden: {
          type: "boolean",
          description: "Include hidden source files and directories (default: false). Generated directories remain excluded.",
        },
        depth: {
          type: "integer",
          minimum: 0,
          description: "Max subdirectory depth: 0 reads root files only, 1 includes immediate subdirectories. Omit for unrestricted depth (up to 200 files).",
        },
      },
    },
  },

  async execute(input): Promise<ToolResult> {
    if (input.depth !== undefined &&
        (typeof input.depth !== "number" || !Number.isSafeInteger(input.depth) || input.depth < 0)) {
      return { output: "Depth must be a non-negative safe integer.", isError: true };
    }
    if (input.include_symbols !== undefined && typeof input.include_symbols !== "boolean") {
      return { output: "Invalid include_symbols: expected a boolean.", isError: true };
    }
    if (input.include_hidden !== undefined && typeof input.include_hidden !== "boolean") {
      return { output: "Invalid include_hidden: expected a boolean.", isError: true };
    }
    const includeSymbols = input.include_symbols !== false;
    const maxDepth = input.depth === undefined ? Infinity : input.depth as number;
    const searchPath = String(input.path ?? ".");
    const maxFiles = 200;
    const results: FileSymbols[] = [];

    const absPath = resolve(searchPath);

    try {
      await stat(absPath);
    } catch {
      return { output: `Directory not found: ${searchPath}`, isError: true };
    }

    await walkDir(absPath, absPath, results, maxFiles, maxDepth, includeSymbols, input.include_hidden === true);

    if (results.length === 0) {
      return { output: "No source files found.", isError: false };
    }

    const tree = formatTree(results);
    const summary = includeSymbols
      ? `${results.length} files, ${results.reduce((n, f) => n + f.symbols.length, 0)} symbols`
      : `${results.length} files mapped`;

    const notice = results.length >= maxFiles
      ? `\n\n[File limit reached (${maxFiles}); this map may be incomplete. Use overview with a narrower path or depth to focus the map.]`
      : "";

    return {
      output: `${summary}\n\n${tree}${notice}`,
      isError: false,
    };
  },
};
