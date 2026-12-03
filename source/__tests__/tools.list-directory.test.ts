import { readdir, stat } from "node:fs/promises";
import { basename } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listDirectoryTool } from "../tools/list-directory.js";

vi.mock("node:fs/promises", () => ({ readdir: vi.fn(), stat: vi.fn() }));
const mockRead = vi.mocked(readdir);
const mockStat = vi.mocked(stat);

beforeEach(() => {
  vi.resetAllMocks();
  mockRead.mockResolvedValue(["z-dir", "y-unclassified", "x-other", "w-file", "a-dir-link", ".hidden"] as never);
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
    mockRead.mockResolvedValue(["z-dir"] as never);
    const result = await listDirectoryTool.execute({ type: "files" });
    expect(result.isError).toBe(false);
    expect(result.output).toMatch(/no.*files/i);
  });

  it.each(["file", true, null])("rejects %s before reading the directory", async (type) => {
    expect((await listDirectoryTool.execute({ type })).isError).toBe(true);
    expect(mockRead).not.toHaveBeenCalled();
  });

  it("includes hidden entries only when requested and applies the type filter", async () => {
    mockRead.mockResolvedValue(["z-dir", ".hidden-dir", "w-file", ".hidden-file"] as never);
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

  it("preserves directory read errors", async () => {
    mockRead.mockRejectedValue(new Error("permission denied"));
    const result = await listDirectoryTool.execute({ type: "files", path: "missing" });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/^Failed to list .*: permission denied$/);
  });
});

describe("list_directory directories_first", () => {
  it("groups directories first and keeps alphabetical order within each group", async () => {
    const result = await listDirectoryTool.execute({ directories_first: true });
    expect(result).toEqual({
      output: "a-dir-link/\nz-dir/\nw-file  7B\nx-other  7B\ny-unclassified",
      isError: false,
    });
  });

  it.each([undefined, false])("keeps the existing ordering when it is %s", async (directories_first) => {
    const result = await listDirectoryTool.execute({ directories_first });
    expect(result.output).toBe("a-dir-link/\nw-file  7B\nx-other  7B\ny-unclassified\nz-dir/");
  });

  it("keeps the type and hidden filters", async () => {
    expect((await listDirectoryTool.execute({ directories_first: true, type: "files" })).output).toBe("w-file  7B");
    expect((await listDirectoryTool.execute({ directories_first: true, type: "directories" })).output).toBe(
      "a-dir-link/\nz-dir/",
    );
    mockRead.mockResolvedValue([".a-hidden-dir", "b-file", "c-dir"] as never);
    mockStat.mockImplementation(async (path) => {
      const name = basename(String(path));
      return { isDirectory: () => name.endsWith("dir"), isFile: () => name === "b-file", size: 1 } as Awaited<
        ReturnType<typeof stat>
      >;
    });
    expect((await listDirectoryTool.execute({ directories_first: true })).output).toBe("c-dir/\nb-file  1B");
    expect((await listDirectoryTool.execute({ directories_first: true, include_hidden: true })).output).toBe(
      ".a-hidden-dir/\nc-dir/\nb-file  1B",
    );
  });

  it("rejects a non-boolean value before reading the directory", async () => {
    const result = await listDirectoryTool.execute({ directories_first: "yes" });
    expect(result).toEqual({ output: "directories_first must be a boolean", isError: true });
    expect(mockRead).not.toHaveBeenCalled();
  });
});
