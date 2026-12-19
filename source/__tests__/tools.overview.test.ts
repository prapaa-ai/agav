import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir), open: vi.fn(actual.open) };
});

import { open, readdir } from "node:fs/promises";
import { formatTree, overviewTool } from "../tools/overview.js";
import { FILE_SCAN_SKIP_DIRS } from "../utils/file-scan-directories.js";

let directory: string;
let path: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "agav-overview-test-"));
  path = relative(process.cwd(), directory);
  vi.clearAllMocks();
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
async function file(name: string, content = "export function example() {}") {
  const target = join(directory, name);
  const parent = name.split("/").slice(0, -1).join("/");
  if (parent) await mkdir(join(directory, parent), { recursive: true });
  await writeFile(target, content);
}
async function nestedFixture() {
  await file("root.ts", "export function rootSymbol() {}");
  await file("child/child.ts", "export class ChildSymbol {}");
  await file("child/deep/deep.ts", "export interface DeepSymbol {}");
  await file("child/deep/deeper/deeper.ts", "export type DeeperSymbol = string;");
}

describe("overview paths", () => {
  it.each([0, 1, undefined])("matches relative output for an external absolute directory at depth %s", async (depth) => {
    await nestedFixture();
    const relativeResult = await overviewTool.execute({ path, depth });
    expect(relativeResult.isError).toBe(false);
    expect(relativeResult.output).toContain("rootSymbol()");
    expect(await overviewTool.execute({ path: directory, depth })).toEqual(relativeResult);
  });

  it("resolves omitted, dot, and relative paths from the session working directory", async () => {
    await file("root.ts");
    await file("child/child.ts");
    const originalDirectory = process.cwd();
    try {
      process.chdir(directory);
      const expected = { output: "1 files, 1 symbols\n\n./\n  root.ts — example()", isError: false };
      expect(await overviewTool.execute({ depth: 0 })).toEqual(expected);
      expect(await overviewTool.execute({ path: ".", depth: 0 })).toEqual(expected);
      expect(await overviewTool.execute({ path: "child", depth: 0 })).toEqual({
        output: "1 files, 1 symbols\n\n./\n  child.ts — example()", isError: false,
      });
    } finally {
      process.chdir(originalDirectory);
    }
  });

  it("preserves the supplied absolute path in missing directory errors", async () => {
    const missing = join(directory, "missing");
    expect(await overviewTool.execute({ path: missing })).toEqual({ output: `Directory not found: ${missing}`, isError: true });
  });
});

describe("structure-only overview", () => {
  it("maps the selected files without reading source or showing a symbol count", async () => {
    await nestedFixture();
    await file("node_modules/package/ignored.ts");
    await file("readme.txt");
    const detailed = await overviewTool.execute({ path, depth: 1 });
    const tree = detailed.output.split("\n\n")[1]!.replace(/ — .*$/gm, "");
    vi.clearAllMocks();
    const result = await overviewTool.execute({ path, depth: 1, include_symbols: false });
    expect(result).toEqual({ output: `2 files mapped\n\n${tree}`, isError: false });
    expect(tree).toContain("child.ts");
    expect(tree).toContain("root.ts");
    expect(tree).not.toMatch(/deep\.ts|ignored\.ts|readme\.txt/);
    expect(open).not.toHaveBeenCalled();
    expect(readdir).toHaveBeenCalledTimes(2);
  });

  it.each(["false", null])("rejects non-boolean include_symbols before traversal: %j", async (include_symbols) => {
    expect(await overviewTool.execute({ path, include_symbols })).toEqual({
      output: "Invalid include_symbols: expected a boolean.", isError: true,
    });
    expect(readdir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("keeps explicit true equivalent to the default", async () => {
    await nestedFixture();
    expect(await overviewTool.execute({ path, include_symbols: true }))
      .toEqual(await overviewTool.execute({ path }));
  });

  it("preserves the empty map and the file cap without reading source", async () => {
    expect(await overviewTool.execute({ path, include_symbols: false })).toEqual({
      output: "No source files found.", isError: false,
    });
    await Promise.all(Array.from({ length: 201 }, (_, i) => file(`file-${String(i).padStart(3, "0")}.ts`)));
    const result = await overviewTool.execute({ path, include_symbols: false });
    expect(result.output).toContain("200 files mapped");
    expect(result.output).toContain("File limit reached (200)");
    expect(result.output).toContain("file-199.ts");
    expect(result.output).not.toContain("file-200.ts");
    expect(open).not.toHaveBeenCalled();
  });
});

describe("overview depth", () => {
  it("reads root files only at depth 0, without traversing children", async () => {
    await nestedFixture();
    const result = await overviewTool.execute({ path, depth: 0 });
    expect(result.isError).toBe(false);
    expect(result.output).toBe("1 files, 1 symbols\n\n./\n  root.ts — rootSymbol()");
    expect(readdir).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("includes immediate subdirectories at depth 1, not grandchildren", async () => {
    await nestedFixture();
    const result = await overviewTool.execute({ path, depth: 1 });
    expect(result.output).toContain("2 files, 2 symbols");
    expect(result.output).toContain("ChildSymbol (class)");
    expect(result.output).toContain("rootSymbol()");
    expect(result.output).not.toContain("DeepSymbol");
    expect(readdir).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("includes files at the requested boundary and excludes deeper files", async () => {
    await nestedFixture();
    const result = await overviewTool.execute({ path, depth: 2 });
    expect(result.output).toContain("3 files, 3 symbols");
    expect(result.output).toContain("DeepSymbol (interface)");
    expect(result.output).not.toContain("DeeperSymbol");
    expect(readdir).toHaveBeenCalledTimes(3);
  });

  it("preserves unrestricted traversal and symbol formatting when omitted", async () => {
    await nestedFixture();
    await file("child/deep/deeper/four/five/six/seven/far.py", "def far_symbol():\n    pass\n");
    const result = await overviewTool.execute({ path });
    expect(result.isError).toBe(false);
    expect(result.output).toContain("5 files, 5 symbols");
    expect(result.output).toContain("DeeperSymbol (type)");
    expect(result.output).toContain("far.py — far_symbol()");
    expect(result.output).not.toContain("File limit reached");
  });

  it.each([-1, 1.5, NaN, Infinity, -Infinity, "1", null, true, {}, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid depth %s before scanning", async (depth) => {
      const result = await overviewTool.execute({ path, depth });
      expect(result).toEqual({ output: "Depth must be a non-negative safe integer.", isError: true });
      expect(readdir).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("documents depth semantics and the unchanged omitted-depth behavior", () => {
    const schema = overviewTool.schema.inputSchema as any;
    expect(schema.properties.depth.type).toBe("integer");
    expect(schema.properties.depth.minimum).toBe(0);
    expect(schema.properties.depth.description).toContain("0 reads root files only");
    expect(schema.properties.depth.description).toContain("Omit for unrestricted depth");
  });

  it("preserves excluded directories and unsupported file handling", async () => {
    await file("visible.ts");
    for (const excluded of ["node_modules", ".git", "build", "dist", ".agav-worktrees", "coverage", ".hidden", "__pycache__", ".venv", "target"]) {
      await file(`${excluded}/hidden.ts`, "export function excludedSymbol() {}");
    }
    await file("notes.txt", "export function unsupportedSymbol() {}");
    const result = await overviewTool.execute({ path, depth: 3 });
    expect(result.output).toBe("1 files, 1 symbols\n\n./\n  visible.ts — example()");
    expect(readdir).toHaveBeenCalledTimes(1);
  });

  it("handles a root with no source files within the requested depth", async () => {
    await file("child/example.ts");
    expect(await overviewTool.execute({ path, depth: 0 })).toEqual({ output: "No source files found.", isError: false });
    expect((await overviewTool.execute({ path, depth: 1 })).output).toContain("example.ts");
  });

  it("preserves missing directory errors", async () => {
    const missing = join(path, "missing");
    expect(await overviewTool.execute({ path: missing })).toEqual({ output: `Directory not found: ${missing}`, isError: true });
  });

  it("stops recursive traversal before later siblings when a child reaches the cap", async () => {
    await Promise.all(Array.from({ length: 200 }, (_, i) => file(`a-first/file-${String(i).padStart(3, "0")}.ts`)));
    await file("z-later/omitted.ts");
    await file("root.ts");
    const result = await overviewTool.execute({ path });
    expect(result.output).toContain("200 files, 200 symbols");
    expect(result.output).toContain("File limit reached (200)");
    expect(result.output).not.toContain("omitted.ts");
    expect(result.output).not.toContain("root.ts");
    expect(readdir).toHaveBeenCalledTimes(2);
    expect(readdir).not.toHaveBeenCalledWith(join(process.cwd(), path, "z-later"), expect.anything());
    expect(open).toHaveBeenCalledTimes(200);
  });

  it.each([199, 200, 201])("reports the cap conservatively for %s source files", async (count) => {
    await Promise.all(Array.from({ length: count }, (_, i) => file(`file-${String(i).padStart(3, "0")}.ts`)));
    const result = await overviewTool.execute({ path, depth: 0 });
    expect(result.isError).toBe(false);
    expect(result.output).toContain(`${Math.min(count, 200)} files, ${Math.min(count, 200)} symbols`);
    expect(open).toHaveBeenCalledTimes(Math.min(count, 200));
    expect(result.output.includes("File limit reached (200)")).toBe(count >= 200);
    if (count >= 200) {
      expect(result.output).toContain("may be incomplete");
      expect(result.output).toContain("narrower path or depth");
    }
    expect(result.output).not.toContain("file-200.ts");
  });
});

describe("hidden overview entries", () => {
  it("includes hidden source files and directories on request while excluding generated directories", async () => {
    await file(".local/tool.ts");
    await file(".local/.nested/hidden.ts");
    await file(".git/ignored.ts");
    await file(".agav/cache.ts");
    await file(".root.ts");

    const standard = await overviewTool.execute({ path, include_symbols: false });
    expect(standard.output).not.toContain(".root.ts");
    expect(standard.output).not.toContain("tool.ts");

    const expanded = await overviewTool.execute({ path, depth: 1, include_symbols: false, include_hidden: true });
    expect(expanded.output).toContain("2 files mapped");
    expect(expanded.output).toContain(".root.ts");
    expect(expanded.output).toContain("tool.ts");
    expect(expanded.output).not.toMatch(/hidden\.ts|ignored\.ts|cache\.ts/);
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects invalid flags before traversal", async () => {
    expect(await overviewTool.execute({ path, include_hidden: "true" })).toEqual({
      output: "Invalid include_hidden: expected a boolean.", isError: true,
    });
    expect(readdir).not.toHaveBeenCalled();
  });
});

describe("platform-aware tree grouping", () => {
  it("groups Windows backslash relative paths under their directories in symbol and structure-only modes", () => {
    const withSymbols = formatTree(
      [
        { path: "root.ts", symbols: ["rootSymbol()"] },
        { path: "src\\child.ts", symbols: ["ChildSymbol (class)"] },
        { path: "src\\deep\\leaf.ts", symbols: ["leaf()"] },
      ],
      "\\",
    );
    expect(withSymbols).toBe(
      [
        "./",
        "  root.ts — rootSymbol()",
        "src/",
        "  child.ts — ChildSymbol (class)",
        "src/deep/",
        "  leaf.ts — leaf()",
      ].join("\n"),
    );

    const structureOnly = formatTree(
      [
        { path: "root.ts", symbols: [] },
        { path: "src\\child.ts", symbols: [] },
        { path: "src\\deep\\leaf.ts", symbols: [] },
      ],
      "\\",
    );
    expect(structureOnly).toBe(
      ["./", "  root.ts", "src/", "  child.ts", "src/deep/", "  leaf.ts"].join("\n"),
    );
  });

  it("keeps literal backslashes in Unix filenames under their actual directory", () => {
    const unixTree = formatTree(
      [
        { path: "a\\b.ts", symbols: ["ok()"] },
        { path: "src/weird\\file.ts", symbols: [] },
      ],
      "/",
    );
    expect(unixTree).toBe(["./", "  a\\b.ts — ok()", "src/", "  weird\\file.ts"].join("\n"));
  });
});

describe("overview performance and safety guards", () => {
  it("skips reading files larger than 512 KB and marks them with a skip reason", async () => {
    const hugeLine = "export function hugeSymbol() {}\n";
    const hugeContent = hugeLine + "// " + "x".repeat(512 * 1024);
    await file("huge.ts", hugeContent);
    await file("small.ts", "export function smallSymbol() {}");

    const actualOpen = vi.mocked(open).getMockImplementation()!;
    const readPaths: string[] = [];
    vi.mocked(open).mockImplementation((async (filePath: any, flags: any, mode: any) => {
      const handle = await actualOpen(filePath, flags, mode);
      const origRead = handle.read.bind(handle);
      handle.read = (async (...args: any[]) => {
        readPaths.push(String(filePath));
        return (origRead as any)(...args);
      }) as typeof handle.read;
      return handle;
    }) as typeof open);

    try {
      const result = await overviewTool.execute({ path });
      expect(result.isError).toBe(false);
      expect(result.output).toBe(
        "2 files, 1 symbols\n\n./\n  huge.ts (symbols skipped: >512 KB)\n  small.ts — smallSymbol()",
      );
      expect(readPaths.some((p) => p.endsWith("huge.ts"))).toBe(false);
      expect(readPaths.some((p) => p.endsWith("small.ts"))).toBe(true);
    } finally {
      vi.mocked(open).mockImplementation(actualOpen);
    }
  });

  it("skips minified bundles while preserving symbols in normal files with a single long line", async () => {
    // Real >20 KB minified bundle
    const minified = `export function minFn() {}\nconst bundle = "${"a".repeat(25 * 1024)}";`;
    // Ordinary hand-written file with a single ~1.4k regex literal
    const normalWithLongRegex = [
      "export function realApi() {}",
      `const pattern = /${"a|".repeat(700)}z/;`,
      "export const version = 1;",
    ].join("\n");
    // Larger >20 KB hand-written file with many normal lines and one long inline string
    const largeHandWritten = [
      "export function largeHandWrittenFn() {}",
      ...Array.from({ length: 400 }, (_, i) => `const line_${i} = "ordinary code line ${i} with normal length";`),
      `const inlineSvg = "${"s".repeat(1500)}";`,
    ].join("\n");
    // Hand-written >20 KB file with three 1.1k inline data URLs (still normal code)
    const handWrittenWithAssets = [
      "export function assetsFn() {}",
      ...Array.from({ length: 500 }, (_, i) => `const v${i} = "ordinary hand-written line ${i}";`),
      ...[1, 2, 3].map((k) => `const img${k} = "data:image/png;base64,${"A".repeat(1100)}";`),
    ].join("\n");

    await file("vendor.min.js", minified);
    await file("normal-regex.ts", normalWithLongRegex);
    await file("large-handwritten.ts", largeHandWritten);
    await file("hand-written-assets.ts", handWrittenWithAssets);

    const result = await overviewTool.execute({ path });
    expect(result.isError).toBe(false);
    expect(result.output).toBe(
      [
        "4 files, 4 symbols",
        "",
        "./",
        "  hand-written-assets.ts — assetsFn()",
        "  large-handwritten.ts — largeHandWrittenFn()",
        "  normal-regex.ts — realApi(), version",
        "  vendor.min.js (symbols skipped: minified)",
      ].join("\n"),
    );
  });

  it("reads files concurrently up to the concurrency cap while preserving deterministic order", async () => {
    await file("a-dir/first.ts", "export function firstFn() {}");
    await file("b-dir/second.ts", "export function secondFn() {}");
    for (let i = 0; i < 24; i++) {
      await file(`file-${String(i).padStart(2, "0")}.ts`, `export function fn${i}() {}`);
    }

    const actualOpen = vi.mocked(open).getMockImplementation()!;
    let inFlight = 0;
    let maxInFlight = 0;

    vi.mocked(open).mockImplementation((async (filePath: any, flags: any, mode: any) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      // Delay earlier files longer than later files to prove ordering is preserved
      const name = String(filePath);
      const delayMs = name.includes("first.ts") ? 25 : name.includes("second.ts") ? 15 : 5;
      await new Promise((r) => setTimeout(r, delayMs));
      try {
        return await actualOpen(filePath, flags, mode);
      } finally {
        inFlight--;
      }
    }) as typeof open);

    try {
      const result = await overviewTool.execute({ path });
      expect(result.isError).toBe(false);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(16);

      const lines = result.output.split("\n");
      const aDirIdx = lines.indexOf("a-dir/");
      const bDirIdx = lines.indexOf("b-dir/");
      const rootDirIdx = lines.indexOf("./");
      expect(aDirIdx).toBeGreaterThan(0);
      expect(bDirIdx).toBeGreaterThan(aDirIdx);
      expect(rootDirIdx).toBeGreaterThan(bDirIdx);
      expect(lines[aDirIdx + 1]).toBe("  first.ts — firstFn()");
      expect(lines[bDirIdx + 1]).toBe("  second.ts — secondFn()");
      expect(lines[rootDirIdx + 1]).toBe("  file-00.ts — fn0()");
      expect(lines[rootDirIdx + 24]).toBe("  file-23.ts — fn23()");
    } finally {
      vi.mocked(open).mockImplementation(actualOpen);
    }
  });

  it("skips every directory in FILE_SCAN_SKIP_DIRS even with include_hidden enabled", async () => {
    await file("kept.ts", "export function keptFn() {}");
    for (const dir of FILE_SCAN_SKIP_DIRS) {
      await file(`${dir}/ignored.ts`, "export function ignoredFn() {}");
    }

    const result = await overviewTool.execute({ path, include_hidden: true });
    expect(result.isError).toBe(false);
    expect(result.output).toBe("1 files, 1 symbols\n\n./\n  kept.ts — keptFn()");
  });
});
