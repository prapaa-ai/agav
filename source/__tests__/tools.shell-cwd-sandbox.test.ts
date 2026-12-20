import { realpathSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: execFileMock,
}));

import { bubblewrapArgv, bubblewrapHiddenScratch, runInSandbox, seatbeltArgv } from "../utils/sandbox.js";

const workspace = realpathSync(process.cwd());
const sibling = realpathSync(join(workspace, ".."));
const emptyPolicy = { protectedPaths: [], gitDirectories: [], gitWritablePaths: [] };

/** Values bound writable by `--bind source target` in a bwrap argv. */
function writableBinds(args: string[]): Array<[string, string]> {
  const binds: Array<[string, string]> = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--bind") binds.push([args[i + 1]!, args[i + 2]!]);
  }
  return binds;
}

describe("sandbox writable root is independent of the start directory", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    execFileMock.mockImplementation((_file: string, _args: string[], _options: unknown, callback: (...a: unknown[]) => void) => {
      callback(null, "", "");
    });
  });

  it("bubblewrap binds only the workspace writable and starts in the requested directory", () => {
    const args = bubblewrapArgv(workspace, ["/bin/sh", "-c", "true"], "allow", "/tmp/snapshot-778", [], sibling).args;
    expect(writableBinds(args)).toEqual([["/tmp/snapshot-778", workspace]]);
    expect(args[args.indexOf("--chdir") + 1]).toBe(sibling);
  });

  it("bubblewrap defaults the start directory to the workspace", () => {
    const args = bubblewrapArgv(workspace, ["/bin/sh", "-c", "true"], "allow", "/tmp/snapshot-778").args;
    expect(args[args.indexOf("--chdir") + 1]).toBe(workspace);
  });

  it("seatbelt keeps the CWD write parameter on the workspace", () => {
    const args = seatbeltArgv("/tmp/agav-778.sb", workspace, ["/bin/sh", "-c", "true"], emptyPolicy).args;
    expect(args).toContain(`CWD=${workspace}`);
    expect(args).not.toContain(`CWD=${sibling}`);
  });

  it("docker refuses a start directory outside the workspace without launching a container", async () => {
    const result = await runInSandbox({
      command: "true", cwd: workspace, workdir: sibling, timeout: 5000, maxBuffer: 1 << 20, forceBackend: "docker",
    });
    expect(result.error?.message).toMatch(/only run commands inside the workspace/);
    expect(execFileMock.mock.calls.some(([, args]) => Array.isArray(args) && args[0] === "run")).toBe(false);
  });

  it("docker mounts the workspace writable and starts in the matching container path", async () => {
    const subdir = join(workspace, "source");
    await runInSandbox({
      command: "true", cwd: workspace, workdir: subdir, timeout: 5000, maxBuffer: 1 << 20, forceBackend: "docker",
    });
    const run = execFileMock.mock.calls.find(([file, args]) => file === "docker" && Array.isArray(args) && args[0] === "run");
    expect(run).toBeDefined();
    const args = run![1] as string[];
    expect(args[args.indexOf("-v") + 1]).toBe(`${workspace}:/workspace`);
    expect(args[args.indexOf("-w") + 1]).toBe("/workspace/source");
  });
});

describe("bubblewrap start directories hidden by scratch mounts", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    execFileMock.mockImplementation((_file: string, _args: string[], _options: unknown, callback: (...a: unknown[]) => void) => {
      callback(null, "", "");
    });
  });

  it("finds the scratch mount that hides an outside start directory only", async () => {
    expect(bubblewrapHiddenScratch(workspace, "/tmp/repro-778")).toBe("/tmp");
    expect(bubblewrapHiddenScratch(workspace, sibling)).toBeNull();
    expect(bubblewrapHiddenScratch(workspace, workspace)).toBeNull();
    expect(bubblewrapHiddenScratch(workspace, join(workspace, "src"))).toBeNull();
  });

  it("refuses before launching bwrap when the start directory is under /tmp outside the workspace", async () => {
    const result = await runInSandbox({
      command: "true", cwd: workspace, workdir: "/tmp/repro-778", timeout: 5000, maxBuffer: 1 << 20, forceBackend: "bubblewrap",
    });
    expect(result.error?.message).toMatch(/not visible inside the bubblewrap sandbox/);
    expect(execFileMock.mock.calls.some(([file]) => file === "bwrap")).toBe(false);
  });
});
