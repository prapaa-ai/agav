import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";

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
import stringWidth from "string-width";
import { getWatchStatusLine, matchGlob, watchCommand } from "../commands/watch.js";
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

describe("/watch command failures", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    watchers.length = 0;
    execFileMock.mockClear();
  });

  afterEach(async () => {
    await run("stop");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reports a nonzero exit with no output and keeps the watcher active", async () => {
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    execFileMock.mockImplementationOnce(((_file: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(Object.assign(new Error("Command failed"), { code: 2 }), "", "");
    }) as any);

    await run("source false-cmd");
    latestWatcher().listener("change", "a.ts");
    vi.advanceTimersByTime(DEBOUNCE_MS);

    const written = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
    expect(written).toContain("a.ts changed → false-cmd failed with exit code 2");
    expect(latestWatcher().close).not.toHaveBeenCalled();
    expect(await run("")).toMatchObject({ text: expect.stringContaining("Watcher: Active") });
  });
});

describe("/watch results in the interactive transcript", () => {
  type ExecCallback = (err: (Error & { code?: number; killed?: boolean }) | null, stdout: string, stderr: string) => void;
  const addDisplayMessage = vi.fn();
  const uiContext = { showStatus: vi.fn(), addDisplayMessage } as unknown as CommandContext;
  let stderrWrite: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    vi.useFakeTimers();
    watchers.length = 0;
    execFileMock.mockReset();
    addDisplayMessage.mockClear();
    stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });

  afterEach(async () => {
    await run("stop");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const triggerRun = (file = "a.ts"): ExecCallback => {
    latestWatcher().listener("change", file);
    vi.advanceTimersByTime(DEBOUNCE_MS);
    return execFileMock.mock.calls.at(-1)![3] as unknown as ExecCallback;
  };

  it("adds a failed run as a tool entry with the file, command, exit status and output, not stderr", async () => {
    await watchCommand.execute("source npm test", uiContext);
    triggerRun()(Object.assign(new Error("Command failed"), { code: 2 }), "line 1\nline 2\n", "boom\n");

    expect(addDisplayMessage).toHaveBeenCalledTimes(1);
    expect(addDisplayMessage.mock.calls[0]![0]).toMatchObject({
      role: "tool",
      toolName: "watch",
      toolDisplayName: "/watch · a.ts changed → npm test",
      content: "failed with exit code 2\nline 1\nline 2\nboom",
      isError: true,
    });
    expect(stderrWrite).not.toHaveBeenCalled();
  });

  it("reports a timeout and a successful run with output, each with its own id", async () => {
    await watchCommand.execute("source npm test", uiContext);
    triggerRun()(Object.assign(new Error("timeout"), { killed: true }), "", "");
    triggerRun("b.ts")(null, "all good\n", "");

    const [timedOut, succeeded] = addDisplayMessage.mock.calls.map((call) => call[0]);
    expect(timedOut).toMatchObject({ toolDisplayName: "/watch · a.ts changed → npm test", content: "timed out", isError: true });
    expect(succeeded).toMatchObject({ toolDisplayName: "/watch · b.ts changed → npm test", content: "exited with code 0\nall good", isError: false });
    expect(timedOut.id).not.toBe(succeeded.id);
    expect(stderrWrite).not.toHaveBeenCalled();
  });

  it("stays quiet for a successful run with no output", async () => {
    await watchCommand.execute("source npm test", uiContext);
    triggerRun()(null, "", "");

    expect(addDisplayMessage).not.toHaveBeenCalled();
    expect(stderrWrite).not.toHaveBeenCalled();
  });

  it("does not send watch output to the model", async () => {
    const submit = vi.fn();
    const handleSubmit = vi.fn();
    await watchCommand.execute("source npm test", { ...uiContext, submit, handleSubmit } as unknown as CommandContext);
    triggerRun()(Object.assign(new Error("Command failed"), { code: 1 }), "error", "");

    expect(addDisplayMessage).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(handleSubmit).not.toHaveBeenCalled();
  });

  it("writes to stderr in headless mode, where no transcript exists", async () => {
    await run("source npm test");
    triggerRun()(Object.assign(new Error("Command failed"), { code: 1 }), "error output", "");

    const written = stderrWrite.mock.calls.map((c) => String(c[0])).join("");
    expect(written).toBe("\n[AUTOMATION /watch] a.ts changed → npm test failed with exit code 1\nerror output\n");
    expect(addDisplayMessage).not.toHaveBeenCalled();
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

describe("/watch footer line", () => {
  type ExecCallback = (err: (Error & { code?: number; killed?: boolean }) | null, stdout: string, stderr: string) => void;
  const NOW = new Date("2026-12-09T10:00:00.000Z").getTime();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    watchers.length = 0;
    execFileMock.mockReset();
  });

  afterEach(async () => {
    await run("stop");
    vi.useRealTimers();
  });

  /** Fires a change and returns the callback execFile was handed, to finish the run by hand. */
  const triggerRun = (file = "a.ts"): ExecCallback => {
    latestWatcher().listener("change", file);
    vi.advanceTimersByTime(DEBOUNCE_MS);
    return execFileMock.mock.calls.at(-1)![3] as unknown as ExecCallback;
  };

  it("has no line without an active watcher", async () => {
    expect(getWatchStatusLine(Date.now(), 80)).toBeUndefined();
    await run("source echo hi");
    await run("stop");
    expect(getWatchStatusLine(Date.now(), 80)).toBeUndefined();
  });

  it("shows the target and command before the first run", async () => {
    await run("source/**/*.ts npm test");
    expect(getWatchStatusLine(Date.now(), 80)).toBe("👁 Watching source/**/*.ts → npm test · no runs yet");
  });

  it("shows running while the command executes", async () => {
    await run("source npm test");
    triggerRun();
    expect(getWatchStatusLine(Date.now(), 80)).toBe("👁 Watching source → npm test · running…");
  });

  it("shows a successful run and its age", async () => {
    await run("source npm test");
    triggerRun()(null, "ok", "");
    expect(getWatchStatusLine(Date.now(), 80)).toBe("👁 Watching source → npm test · last run ✓ 0s ago");

    vi.setSystemTime(NOW + DEBOUNCE_MS + 12_000);
    expect(getWatchStatusLine(Date.now(), 80)).toBe("👁 Watching source → npm test · last run ✓ 12s ago");
    vi.setSystemTime(NOW + DEBOUNCE_MS + 185_000);
    expect(getWatchStatusLine(Date.now(), 80)).toContain("last run ✓ 3m ago");
    vi.setSystemTime(NOW + DEBOUNCE_MS + 2 * 3_600_000 + 5_000);
    expect(getWatchStatusLine(Date.now(), 80)).toContain("last run ✓ 2h ago");
  });

  it("shows a failed run, including a timeout and a command that prints nothing", async () => {
    await run("source npm test");
    triggerRun()(Object.assign(new Error("boom"), { code: 1 }), "", "");
    expect(getWatchStatusLine(Date.now(), 80)).toContain("last run ✗ 0s ago");

    triggerRun("b.ts")(Object.assign(new Error("timeout"), { killed: true }), "", "");
    expect(getWatchStatusLine(Date.now(), 80)).toContain("last run ✗");

    triggerRun("c.ts")(null, "", "");
    expect(getWatchStatusLine(Date.now(), 80)).toContain("last run ✓");
  });

  it("drops the previous result when the watcher is replaced", async () => {
    await run("source echo old");
    triggerRun()(null, "", "");
    await run("docs echo new");
    expect(getWatchStatusLine(Date.now(), 80)).toBe("👁 Watching docs → echo new · no runs yet");
  });

  it("ignores a run that finishes after stop or replacement", async () => {
    await run("source echo old");
    const finishOld = triggerRun();

    await run("docs echo new");
    finishOld(Object.assign(new Error("late"), { code: 1 }), "", "");
    expect(getWatchStatusLine(Date.now(), 80)).toBe("👁 Watching docs → echo new · no runs yet");

    await run("stop");
    finishOld(null, "", "");
    expect(getWatchStatusLine(Date.now(), 80)).toBeUndefined();
  });

  it("is not stuck on running after the replacement starts", async () => {
    await run("source echo old");
    triggerRun();
    await run("docs echo new");
    expect(getWatchStatusLine(Date.now(), 80)).toContain("no runs yet");
  });

  it("collapses whitespace and line breaks into one row", async () => {
    await run("source echo   a\tb");
    expect(getWatchStatusLine(Date.now(), 80)).toBe("👁 Watching source → echo a b · no runs yet");
  });

  /** Display width as a terminal draws it: the eye counts as two cells. */
  const cells = (line: string) => stringWidth(line) + 1;
  const OUTCOME = / · (no runs yet|running…|last run [✓✗] \d+[smh] ago)$/;

  it("truncates the command, never the outcome, in narrow terminals", async () => {
    await run("source npm run test -- --coverage --reporter=verbose");
    for (const columns of [40, 50, 60]) {
      const line = getWatchStatusLine(Date.now(), columns)!;
      expect(cells(line)).toBeLessThan(columns);
      expect(line).toMatch(OUTCOME);
      expect(line).toContain("…");
    }
    expect(getWatchStatusLine(Date.now(), 200)).toBe(
      "👁 Watching source → npm run test -- --coverage --reporter=verbose · no runs yet",
    );
  });

  it("keeps the outcome when a long glob alone overflows (cols=60)", async () => {
    await run("packages/very-long-package-name/src/components/**/*.ts npm test");
    triggerRun()(null, "", "");
    const line = getWatchStatusLine(Date.now(), 60)!;
    expect(cells(line)).toBeLessThan(60);
    expect(line).toMatch(/ · last run ✓ 0s ago$/);
    expect(line.startsWith("👁 Watching packages/")).toBe(true);
    expect(line).toContain("→ …");
  });

  it("keeps the outcome with a CJK command, measured in cells", async () => {
    await run("docs/**/*.md 运行测试并生成报告然后部署到预发布环境");
    for (const columns of [30, 40, 60, 80]) {
      const line = getWatchStatusLine(Date.now(), columns)!;
      expect(cells(line)).toBeLessThan(columns);
      expect(line).toMatch(OUTCOME);
    }
    const wide = getWatchStatusLine(Date.now(), 60)!;
    expect(wide).toContain("运行测试");
    expect(wide).toContain("…");
  });

  it("keeps the outcome with wide and emoji characters in the glob", async () => {
    await run("文档/目录/**/*.md 🚀deploy🚀now");
    for (const columns of [30, 40, 60]) {
      const line = getWatchStatusLine(Date.now(), columns)!;
      expect(cells(line)).toBeLessThan(columns);
      expect(line).toMatch(OUTCOME);
    }
  });

  it("keeps the outcome at every width from 30 columns up, for long targets and commands", async () => {
    await run("a/very/long/directory/name/**/*.{ts,tsx,js} npm run some-extremely-long-script-name --flag");
    for (let columns = 30; columns <= 140; columns++) {
      const line = getWatchStatusLine(Date.now(), columns)!;
      expect(cells(line), `cols=${columns}`).toBeLessThan(columns);
      expect(line, `cols=${columns}`).toMatch(OUTCOME);
    }
  });

  it("does not throw or go negative when the terminal is tiny", async () => {
    await run("source npm test");
    for (const columns of [0, 1, 5, 12, 20]) {
      expect(getWatchStatusLine(Date.now(), columns)).toMatch(OUTCOME);
    }
  });
});
