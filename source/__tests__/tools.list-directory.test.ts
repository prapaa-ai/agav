import { readdir, stat } from "node:fs/promises";
import { basename } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listDirectoryTool } from "../tools/list-directory.js";

vi.mock("node:fs/promises", () => ({ readdir: vi.fn(), stat: vi.fn() }));
const mockRead = vi.mocked(readdir);
const mockStat = vi.mocked(stat);

function entries(names: string[]) {
  mockRead.mockImplementation(async (_path, options) => {
    if (typeof options !== "object" || !options?.withFileTypes) return names as never;
    return names.map((name) => ({
      name,
      isDirectory: () => name.endsWith("-dir") || /^d\d+$/.test(name),
      isFile: () => name.endsWith("-file"),
      isSymbolicLink: () => name.endsWith("-link") || name === "y-unclassified",
    })) as never;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  entries(["z-dir", "y-unclassified", "x-other", "w-file", "a-dir-link", ".hidden"]);
  mockStat.mockImplementation(async (path) => {
    const name = basename(String(path));
    if (name === "y-unclassified") throw new Error("broken link");
    return {
      isDirectory: () => name === "z-dir" || name === "a-dir-link",
      isFile: () => name === "w-file",
      size: 7,
    } as Awaited<ReturnType<typeof stat>>;
  });
});

describe("list_directory entry type", () => {
  it("overlaps size reads within a bound, preserving order without statting directories", async () => {
    const names = Array.from({ length: 64 }, (_, i) => `${i}-file`);
    entries(["z-dir", ...names]);
    let running = 0;
    let peak = 0;
    mockStat.mockImplementation(async () => {
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      return { isDirectory: () => false, isFile: () => true, size: 1024 } as Awaited<ReturnType<typeof stat>>;
    });
    const result = await listDirectoryTool.execute({});
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(names.length);
    expect(mockStat).toHaveBeenCalledTimes(names.length);
    expect(result.output.split("\n")).toEqual([...names.sort().map((name) => `${name}  1.0K`), "z-dir/"]);
  });

  it("skips size reads for regular files beyond the display limit", async () => {
    entries(["a-file", "b-file", "z-dir"]);
    expect((await listDirectoryTool.execute({ directories_first: true, max_entries: 1 })).output)
      .toBe("z-dir/\n... 2 more entries omitted (max_entries: 1)");
    expect(mockStat).not.toHaveBeenCalled();
  });

  it.each([undefined, "all"])("retains normal output for %s", async (type) => {
    const result = await listDirectoryTool.execute({ type });
    expect(result.output).toBe("a-dir-link/\nw-file  7B\nx-other  7B\ny-unclassified\nz-dir/");
    expect(mockStat.mock.calls.some(([path]) => basename(String(path)) === ".hidden")).toBe(false);
  });

  it("includes only stat-classified regular files in files mode", async () => {
    expect(await listDirectoryTool.execute({ type: "files" })).toEqual({ output: "w-file  7B", isError: false });
  });

  it("includes directories and follows directory symlinks in directories mode", async () => {
    expect(await listDirectoryTool.execute({ type: "directories" })).toEqual({
      output: "a-dir-link/\nz-dir/",
      isError: false,
    });
  });

  it("reports when the selected type has no matches", async () => {
    entries(["z-dir"]);
    const result = await listDirectoryTool.execute({ type: "files" });
    expect(result.isError).toBe(false);
    expect(result.output).toMatch(/no.*files/i);
  });

  it.each(["file", true, null])("rejects %s before reading the directory", async (type) => {
    expect((await listDirectoryTool.execute({ type })).isError).toBe(true);
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("includes hidden entries only when requested and applies the type filter", async () => {
    entries(["z-dir", ".hidden-dir", "w-file", ".hidden-file"]);
    mockStat.mockImplementation(async (path) => {
      const name = basename(String(path));
      return { isDirectory: () => name.endsWith("-dir"), isFile: () => name.endsWith("-file"), size: 7 } as Awaited<ReturnType<typeof stat>>;
    });

    expect((await listDirectoryTool.execute({ include_hidden: false })).output).toBe("w-file  7B\nz-dir/");
    expect((await listDirectoryTool.execute({ include_hidden: true })).output).toBe(
      ".hidden-dir/\n.hidden-file  7B\nw-file  7B\nz-dir/",
    );
    expect((await listDirectoryTool.execute({ include_hidden: true, type: "files" })).output).toBe(".hidden-file  7B\nw-file  7B");
    expect((await listDirectoryTool.execute({ include_hidden: true, type: "directories" })).output).toBe(".hidden-dir/\nz-dir/");
  });

  it.each([null, 1, "true"])("rejects include_hidden %s before reading", async (include_hidden) => {
    const result = await listDirectoryTool.execute({ include_hidden });
    expect(result).toEqual({ output: "include_hidden must be a boolean", isError: true });
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("lists directories first only when directories_first is true", async () => {
    expect((await listDirectoryTool.execute({ directories_first: true })).output).toBe(
      "a-dir-link/\nz-dir/\nw-file  7B\nx-other  7B\ny-unclassified",
    );
    expect((await listDirectoryTool.execute({ directories_first: false })).output).toBe(
      "a-dir-link/\nw-file  7B\nx-other  7B\ny-unclassified\nz-dir/",
    );
    expect((await listDirectoryTool.execute({ directories_first: true, type: "files" })).output).toBe("w-file  7B");
    expect((await listDirectoryTool.execute({ directories_first: true, type: "directories" })).output).toBe("a-dir-link/\nz-dir/");
  });

  it("keeps hidden directories in the directory group when both options are set", async () => {
    entries(["z-dir", ".hidden-dir", "w-file", ".hidden-file"]);
    mockStat.mockImplementation(async (path) => {
      const name = basename(String(path));
      return { isDirectory: () => name.endsWith("-dir"), isFile: () => name.endsWith("-file"), size: 7 } as Awaited<ReturnType<typeof stat>>;
    });

    expect((await listDirectoryTool.execute({ include_hidden: true, directories_first: true })).output).toBe(
      ".hidden-dir/\nz-dir/\n.hidden-file  7B\nw-file  7B",
    );
  });

  it("lists directories first in a directory too large to spread into one call", async () => {
    const count = 250_000;
    const names = Array.from({ length: count }, (_, i) => `d${String(i).padStart(6, "0")}`);
    entries([...names, "z-file"]);
    mockStat.mockImplementation(async (path) => {
      const isDir = basename(String(path)) !== "z-file";
      return { isDirectory: () => isDir, isFile: () => !isDir, size: 7 } as Awaited<ReturnType<typeof stat>>;
    });

    const result = await listDirectoryTool.execute({ directories_first: true });
    expect(result.isError).toBe(false);
    const lines = result.output.split("\n");
    expect(lines).toHaveLength(count + 1);
    expect(lines[0]).toBe("d000000/");
    expect(lines.at(-1)).toBe("z-file  7B");
  });

  it.each([null, 1, "true"])("rejects directories_first %s before reading", async (directories_first) => {
    const result = await listDirectoryTool.execute({ directories_first });
    expect(result).toEqual({ output: "directories_first must be a boolean", isError: true });
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("caps entries after filtering and sorting and reports the omitted count", async () => {
    expect((await listDirectoryTool.execute({ max_entries: 2 })).output).toBe(
      "a-dir-link/\nw-file  7B\n... 3 more entries omitted (max_entries: 2)",
    );
    expect((await listDirectoryTool.execute({ max_entries: 5 })).output).toBe(
      "a-dir-link/\nw-file  7B\nx-other  7B\ny-unclassified\nz-dir/",
    );
    expect((await listDirectoryTool.execute({ max_entries: 1, type: "files" })).output).toBe("w-file  7B");
  });

  it("applies max_entries after directories_first sorting", async () => {
    expect((await listDirectoryTool.execute({ directories_first: true, max_entries: 2 })).output).toBe(
      "a-dir-link/\nz-dir/\n... 3 more entries omitted (max_entries: 2)",
    );
    expect((await listDirectoryTool.execute({ directories_first: true, max_entries: 4 })).output).toBe(
      "a-dir-link/\nz-dir/\nw-file  7B\nx-other  7B\n... 1 more entry omitted (max_entries: 4)",
    );
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "2"])("rejects max_entries %s before reading", async (max_entries) => {
    const result = await listDirectoryTool.execute({ max_entries });
    expect(result).toEqual({ output: "max_entries must be a positive safe integer", isError: true });
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("preserves directory read errors", async () => {
    mockRead.mockRejectedValue(new Error("permission denied"));
    const result = await listDirectoryTool.execute({ type: "files", path: "missing" });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/^Failed to list .*: permission denied$/);
  });
});
