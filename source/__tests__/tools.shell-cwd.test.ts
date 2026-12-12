import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/sandbox.js", async original => ({
  ...await original<typeof import("../utils/sandbox.js")>(),
  runInSandbox: vi.fn(),
  detectSandboxBackend: vi.fn(() => "none"),
  getAvailableSandboxOverrides: vi.fn(() => []),
}));
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { runInSandbox } from "../utils/sandbox.js";
import { resolveShellCwd } from "../utils/shell-cwd.js";
import { shellTool } from "../tools/shell.js";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(runInSandbox).mockResolvedValue({ stdout: "", stderr: "", error: null, backend: "none" });
});
afterEach(() => vi.restoreAllMocks());

describe("shell cwd option", () => {
  it("runs in the current directory when cwd is omitted", async () => {
    await shellTool.execute({ command: "echo harmless" });
    expect(runInSandbox).toHaveBeenCalledWith(expect.objectContaining({ cwd: process.cwd(), workdir: process.cwd() }));
  });

  it("resolves a relative existing directory against the current directory", async () => {
    await shellTool.execute({ command: "echo harmless", cwd: "source" });
    expect(runInSandbox).toHaveBeenCalledWith(expect.objectContaining({ workdir: realpathSync(resolve(process.cwd(), "source")) }));
  });

  it("keeps the sandbox writable root at the workspace when cwd points elsewhere", async () => {
    await shellTool.execute({ command: "echo harmless", cwd: ".." });
    expect(runInSandbox).toHaveBeenCalledWith(expect.objectContaining({
      cwd: process.cwd(),
      workdir: realpathSync(resolve(process.cwd(), "..")),
    }));
  });

  it("reports whether a resolved cwd lies outside the workspace", () => {
    expect(resolveShellCwd("source").outside).toBe(false);
    expect(resolveShellCwd("..").outside).toBe(true);
    expect(resolveShellCwd("no-such-dir-778").outside).toBe(false);
  });

  it("rejects a missing directory without running", async () => {
    const result = await shellTool.execute({ command: "echo harmless", cwd: "no-such-dir-778" });
    expect(result.output).toMatch(/Invalid cwd: directory does not exist/);
    expect(result.isError).toBe(true);
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it("rejects a path that is not a directory without running", async () => {
    const result = await shellTool.execute({ command: "echo harmless", cwd: "package.json" });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/Invalid cwd: not a directory/);
    expect(runInSandbox).not.toHaveBeenCalled();
  });
});
