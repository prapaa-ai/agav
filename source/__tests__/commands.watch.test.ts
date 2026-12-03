import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const watchers: Array<{ listener: (event: string, filename: string | null) => void; close: ReturnType<typeof vi.fn> }> = [];

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  watch: vi.fn((_dir: string, _options: unknown, listener: (event: string, filename: string | null) => void) => {
    const watcher = { listener, close: vi.fn() };
    watchers.push(watcher);
    return watcher;
  }),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

import { watch } from "node:fs";
import { execFile } from "node:child_process";
import { formatWatchReport, matchGlob, watchCommand } from "../commands/watch.js";
import type { CommandContext } from "../commands/types.js";

const DEBOUNCE_MS = 300;
const execFileMock = vi.mocked(execFile);
const watchMock = vi.mocked(watch);
const context = { showStatus: vi.fn() } as unknown as CommandContext;

const run = (args: string) => watchCommand.execute(args, context);
const latestWatcher = () => watchers[watchers.length - 1]!;
const commandsRun = () => execFileMock.mock.calls.map((call) => (call[1] as string[])[1]);

describe("/watch pending callbacks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    watchers.length = 0;
    execFileMock.mockClear();
  });

  afterEach(async () => {
    await run("stop");
    vi.useRealTimers();
  });

  it("does not run a pending callback after /watch stop", async () => {
    await run("source echo old");
    latestWatcher().listener("change", "a.ts");

    await run("stop");
    vi.advanceTimersByTime(DEBOUNCE_MS);

    expect(commandsRun()).toEqual([]);
  });

  it("does not run the replaced watcher's pending callback, and the new watcher still fires once", async () => {
    await run("source echo old");
    const first = latestWatcher();
    first.listener("change", "a.ts");

    await run("source echo new");
    expect(first.close).toHaveBeenCalled();
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(commandsRun()).toEqual([]);

    latestWatcher().listener("change", "b.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(commandsRun()).toEqual(["echo new"]);
  });

  it("cancels the old pending callback when the replacement watcher fails to start", async () => {
    await run("source echo old");
    latestWatcher().listener("change", "a.ts");

    watchMock.mockImplementationOnce(() => {
      throw new Error("ENOENT");
    });
    const result = await run("missing echo new");
    vi.advanceTimersByTime(DEBOUNCE_MS);

    expect(result).toMatchObject({ text: "Watch failed: ENOENT" });
    expect(commandsRun()).toEqual([]);
    expect(await run("")).toMatchObject({ text: expect.stringContaining("Watcher: Inactive") });
  });
});

describe("/watch status", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    watchers.length = 0;
    execFileMock.mockClear();
    watchMock.mockClear();
  });

  afterEach(async () => {
    await run("stop");
    vi.useRealTimers();
  });

  it("shows the active target and command without starting or running anything", async () => {
    await run("source/**/*.ts npm test -- --run");
    watchMock.mockClear();

    const result = await run("");
    vi.advanceTimersByTime(DEBOUNCE_MS);

    expect(result).toMatchObject({
      text: expect.stringContaining("Watcher: Active\nWatching: source/**/*.ts\nCommand: npm test -- --run\n"),
    });
    expect(watchMock).not.toHaveBeenCalled();
    expect(latestWatcher().close).not.toHaveBeenCalled();
    expect(commandsRun()).toEqual([]);
  });

  it("shows the replacement target after a successful replace", async () => {
    await run("source echo old");
    await run("docs echo new");

    const { text } = (await run("")) as { text: string };
    expect(text).toContain("Watching: docs\nCommand: echo new");
    expect(text).not.toContain("echo old");
  });

  it("does not show stale values after stop or a failed replacement", async () => {
    await run("source echo old");
    await run("stop");
    const afterStop = (await run("")) as { text: string };
    expect(afterStop.text).toContain("Watcher: Inactive");
    expect(afterStop.text).not.toContain("echo old");

    await run("source echo old");
    watchMock.mockImplementationOnce(() => {
      throw new Error("ENOENT");
    });
    await run("missing echo new");
    const afterFailure = (await run("")) as { text: string };
    expect(afterFailure.text).toContain("Watcher: Inactive");
    expect(afterFailure.text).not.toMatch(/echo (old|new)|missing/);
  });
});

describe("/watch glob matching", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    watchers.length = 0;
    execFileMock.mockClear();
  });

  afterEach(async () => {
    await run("stop");
    vi.useRealTimers();
  });

  it("matches recursive **/ globs at root, one-level, and deep directory depths while skipping other extensions", async () => {
    await run("source/**/*.ts echo matched");

    for (const file of ["top.ts", "sub/nested.ts", "a/b/c/deep.ts"]) {
      latestWatcher().listener("change", file);
      vi.advanceTimersByTime(DEBOUNCE_MS);
    }
    expect(commandsRun()).toEqual(["echo matched", "echo matched", "echo matched"]);

    execFileMock.mockClear();
    latestWatcher().listener("change", "sub/nested.js");
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(commandsRun()).toEqual([]);
  });

  it("matches leading **/ globs at root and nested levels", async () => {
    await run("**/*.ts echo root-or-nested");

    for (const file of ["index.ts", "src/app.ts", "src/nested/util.ts"]) {
      latestWatcher().listener("change", file);
      vi.advanceTimersByTime(DEBOUNCE_MS);
    }
    expect(commandsRun()).toEqual([
      "echo root-or-nested",
      "echo root-or-nested",
      "echo root-or-nested",
    ]);
  });

  it("keeps single * within a single path segment", async () => {
    await run("source/*.ts echo shallow");

    latestWatcher().listener("change", "sub/nested.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(commandsRun()).toEqual([]);

    latestWatcher().listener("change", "top.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(commandsRun()).toEqual(["echo shallow"]);
  });

  it("matches patterns ending in /** at root and nested depths without matching sibling prefixes", async () => {
    await run("source/** echo tree");

    for (const file of ["top.ts", "sub/nested.ts", "a/b/c/deep.ts"]) {
      latestWatcher().listener("change", file);
      vi.advanceTimersByTime(DEBOUNCE_MS);
    }
    expect(commandsRun()).toEqual(["echo tree", "echo tree", "echo tree"]);
    expect(matchGlob("source/**", "source2/top.ts", "linux")).toBe(false);
  });

  it("treats escaped literals like \\* and \\? literally without wildcard expansion", () => {
    expect(matchGlob("source/\\*.ts", "source/*.ts", "linux")).toBe(true);
    expect(matchGlob("source/\\*.ts", "source/foo.ts", "linux")).toBe(false);
    expect(matchGlob("source/\\*.ts", "source/\\*.ts", "linux")).toBe(false);
    expect(matchGlob("source/\\?.ts", "source/?.ts", "linux")).toBe(true);
    expect(matchGlob("source/\\?.ts", "source/a.ts", "linux")).toBe(false);
  });

  it("preserves literal backslashes within one path segment on POSIX while treating them as separators on Windows", async () => {
    expect(matchGlob("source/*.ts", "source/part\\name.ts", "darwin")).toBe(true);
    expect(matchGlob("source/*.ts", "source/part\\name.ts", "linux")).toBe(true);
    expect(matchGlob("source/*.ts", "source/part\\name.ts", "win32")).toBe(false);
    expect(matchGlob("source/**/*.ts", "source/part\\name.ts", "win32")).toBe(true);

    if (process.platform !== "win32") {
      await run("source/*.ts echo posix-backslash");
      latestWatcher().listener("change", "part\\name.ts");
      vi.advanceTimersByTime(DEBOUNCE_MS);
      expect(commandsRun()).toEqual(["echo posix-backslash"]);
    }
  });
});

describe("/watch command failures", () => {
  let stderrWrite: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    watchers.length = 0;
    execFileMock.mockReset();
    stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    await run("stop");
    stderrWrite.mockRestore();
    vi.useRealTimers();
  });

  const finishWith = (error: unknown, stdout: string, stderr: string) => {
    execFileMock.mockImplementation(((_file: unknown, _args: unknown, _options: unknown, callback: (...a: unknown[]) => void) => {
      callback(error, stdout, stderr);
    }) as unknown as typeof execFile);
  };

  it("reports the exit code of a failing command that wrote nothing, and keeps watching", async () => {
    finishWith(Object.assign(new Error("Command failed"), { code: 2 }), "", "");
    await run("source false");
    latestWatcher().listener("change", "a.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);

    const written = (stderrWrite.mock.calls as unknown[][]).map((call) => String(call[0])).join("");
    expect(written).toContain("a.ts changed → false");
    expect(written).toContain("exit code 2");

    latestWatcher().listener("change", "b.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(latestWatcher().close).not.toHaveBeenCalled();
  });

  it("reports a timeout and keeps captured output", async () => {
    finishWith(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM", code: null }), "partial\n", "");
    await run("source sleep 99");
    latestWatcher().listener("change", "a.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);

    const written = (stderrWrite.mock.calls as unknown[][]).map((call) => String(call[0])).join("");
    expect(written).toContain("timed out after 30s");
    expect(written).toContain("partial");
  });

  it("stays quiet when a command succeeds without output", async () => {
    finishWith(null, "", "");
    await run("source true");
    latestWatcher().listener("change", "a.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(stderrWrite).not.toHaveBeenCalled();
  });

  it("formats a failure together with the captured output", () => {
    const report = formatWatchReport("a.ts", "npm test", Object.assign(new Error("x"), { code: 1 }), "out\n", "err\n");
    expect(report).toBe("\n[AUTOMATION /watch] a.ts changed → npm test\n/watch command failed with exit code 1\nout\nerr\n");
    expect(formatWatchReport("a.ts", "true", null, "", "")).toBeNull();
  });
});
