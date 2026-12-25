import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSandboxedCommand, executeBufferedCommand } from "../utils/sandbox.js";
import { detectFramework, testRunnerTool } from "../tools/test-runner.js";

vi.mock("../utils/sandbox.js", async importOriginal => ({
  ...await importOriginal<typeof import("../utils/sandbox.js")>(),
  buildSandboxedCommand: vi.fn(),
  executeBufferedCommand: vi.fn(),
  isSandboxRequired: () => false,
}));

describe("test-runner framework detection", () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    tempDir = await mkdtemp(join(tmpdir(), "agav-test-runner-detect-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it.each([
    "vitest.config.ts",
    "vitest.config.js",
    "vitest.config.mts",
    "vitest.config.cts",
    "vitest.config.mjs",
    "vitest.config.cjs",
  ])("detects vitest from %s without a local package.json dependency", async (configFile) => {
    await writeFile(join(tempDir, configFile), "export default {};\n", "utf8");
    await expect(detectFramework(tempDir)).resolves.toBe("vitest");
  });

  it.each([
    ["pyproject.toml", "[project]\nname = \"demo\"\n\n[tool.ruff]\nline-length = 100\n"],
    ["pyproject.toml", "# [tool.pytest.ini_options]\n# testpaths = [\"tests\"]\n"],
    ["setup.cfg", "[metadata]\nname = demo\n\n[flake8]\nmax-line-length = 100\n"],
    ["setup.cfg", "; [tool:pytest]\n# [tool:pytest]\n"],
  ])("ignores %s without an active pytest section in favor of a configured JS runner", async (file, content) => {
    await writeFile(join(tempDir, file), content, "utf8");
    await writeFile(join(tempDir, "vitest.config.ts"), "export default {};\n", "utf8");
    await expect(detectFramework(tempDir)).resolves.toBe("vitest");
  });

  it.each([
    ["pyproject.toml", "[project]\nname = \"demo\"\n\n[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n"],
    ["pyproject.toml", "[tool.pytest]\ntestpaths = [\"tests\"]\n"],
    ["setup.cfg", "[metadata]\nname = demo\r\n\r\n[tool:pytest]\r\ntestpaths = tests\r\n"],
    ["pytest.ini", ""],
  ])("detects pytest from %s with a pytest section", async (file, content) => {
    await writeFile(join(tempDir, file), content, "utf8");
    await writeFile(join(tempDir, "vitest.config.ts"), "export default {};\n", "utf8");
    await expect(detectFramework(tempDir)).resolves.toBe("pytest");
  });

  it("runs vitest when a workspace has only vitest.config.mts and honors explicit framework override", async () => {
    await writeFile(join(tempDir, "vitest.config.mts"), "export default {};\n", "utf8");
    vi.spyOn(process, "cwd").mockReturnValue(tempDir);

    vi.mocked(buildSandboxedCommand).mockImplementation(({ cmd, args }) => ({
      file: cmd,
      args,
      env: {},
      backend: "none",
      cleanup: vi.fn(),
    }));
    vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
      callback(null, " Tests  1 passed (1)\n", "", { exitCode: 0, timedOut: false });
    });

    const detected = await testRunnerTool.execute({ path: "src/sample.test.ts" });
    expect(detected.isError).toBe(false);
    expect(buildSandboxedCommand).toHaveBeenLastCalledWith({
      cmd: "npx",
      args: ["vitest", "run", "--reporter=verbose", "src/sample.test.ts"],
      cwd: tempDir,
    });

    const overridden = await testRunnerTool.execute({ framework: "jest", path: "src/sample.test.ts" });
    expect(overridden.isError).toBe(false);
    expect(buildSandboxedCommand).toHaveBeenLastCalledWith({
      cmd: "npx",
      args: ["jest", "--verbose", "src/sample.test.ts"],
      cwd: tempDir,
    });
  });

  it("C04: trims only routine passing progress and duplicate displayed diagnostics in Lean mode while preserving warnings, stack, exit code, suite/skip evidence, and baseline modes", async () => {
    vi.mocked(buildSandboxedCommand).mockImplementation(({ cmd, args }) => ({
      file: cmd,
      args,
      env: {},
      backend: "none",
      cleanup: vi.fn(),
    }));
    const rawStdout = [
      " ✓ src/a.test.ts > passes one 2ms",
      " ✓ src/a.test.ts > passes two 1ms",
      "(node:1234) DeprecationWarning: legacy helper",
      " × breaks on bad input",
      "   AssertionError: expected 1 to be 2",
      "   line 2",
      "   line 3",
      "   line 4",
      "   line 5",
      "   at src/b.test.ts:14:5",
      " Test Files  1 failed | 1 passed (2)",
      " Tests  1 failed | 2 passed | 1 skipped (4)",
    ].join("\n");
    vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
      callback(new Error("tests failed"), rawStdout, "", { exitCode: 1, timedOut: false });
    });

    const lean = await testRunnerTool.execute(
      { framework: "vitest" },
      { optimizationPolicy: { version: 1, mode: "lean", source: "session" } },
    );
    expect(buildSandboxedCommand).toHaveBeenLastCalledWith({
      cmd: "npx",
      args: ["vitest", "run", "--reporter=verbose"],
      cwd: process.cwd(),
    });
    expect(lean.isError).toBe(true);
    expect(lean.verification).toMatchObject({ status: "failed", passed: 2, failed: 1, exitCode: 1 });
    expect(lean.output).toContain("Framework: vitest | Target: all");
    expect(lean.output).toContain("Passed: 2 | Failed: 1 | Skipped: 1 | Warnings: 1");
    expect(lean.output).toContain("Exit code: 1");
    expect(lean.output).toContain("DeprecationWarning: legacy helper");
    expect(lean.output).not.toContain("\nWarnings:\n");
    expect(lean.output).toContain("at src/b.test.ts:14:5");
    expect(lean.output).toContain("Test Files  1 failed | 1 passed (2)");
    expect(lean.output).toContain("1 skipped");
    expect(lean.output).not.toContain("passes one");
    expect(lean.output).not.toContain("passes two");
    // Duplicate diagnostic already shown under Failures: is not repeated in Raw output:
    const rawSection = lean.output.split("Raw output:\n")[1] ?? "";
    expect(rawSection).not.toContain("AssertionError: expected 1 to be 2");
    expect(rawSection).toContain("at src/b.test.ts:14:5");

    // Baseline modes (unset) retain routine passing progress verbatim
    const unset = await testRunnerTool.execute({ framework: "vitest" });
    expect(unset.output).toContain("passes one");
    expect(unset.output).not.toContain("Exit code: 1");
    expect(unset.output).not.toContain("Target:");
    expect(unset.output).not.toContain("Warnings:");

    // Arbitrary unstructured failure output is preserved verbatim even in Lean mode
    vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
      callback(new Error("boom"), "custom build diagnostic\n ✓ unrelated line", "", { exitCode: 2, timedOut: false });
    });
    const unstructured = await testRunnerTool.execute(
      { framework: "vitest" },
      { optimizationPolicy: { version: 1, mode: "lean", source: "session" } },
    );
    expect(unstructured.output).toContain("custom build diagnostic");
    expect(unstructured.output).toContain("✓ unrelated line");
  });

  it("C04: retains compact target, skips, warnings, and diagnostics for recognized passing suites in Lean without changing baseline", async () => {
    vi.mocked(buildSandboxedCommand).mockImplementation(({ cmd, args }) => ({
      file: cmd,
      args,
      env: {},
      backend: "none",
      cleanup: vi.fn(),
    }));
    const passingVitest = [
      " ✓ src/sample.test.ts > passes one 2ms",
      " ✓ src/sample.test.ts > warns when empty 1ms",
      "(node:1234) DeprecationWarning: legacy helper",
      " Test Files  1 passed (1)",
      " Tests  2 passed | 1 skipped (3)",
    ].join("\n");
    vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
      callback(null, passingVitest, "", { exitCode: 0, timedOut: false });
    });

    const lean = await testRunnerTool.execute(
      { framework: "vitest", path: "src/sample.test.ts" },
      { optimizationPolicy: { version: 1, mode: "lean", source: "session" } },
    );
    expect(buildSandboxedCommand).toHaveBeenLastCalledWith({
      cmd: "npx",
      args: ["vitest", "run", "--reporter=verbose", "src/sample.test.ts"],
      cwd: process.cwd(),
    });
    expect(lean.isError).toBe(false);
    expect(lean.verification).toEqual({ status: "passed", passed: 2, failed: 0, errors: 0, exitCode: 0 });
    expect(lean.output).toContain("Framework: vitest | Target: src/sample.test.ts");
    expect(lean.output).toContain("Passed: 2 | Failed: 0 | Skipped: 1 | Warnings: 1");
    expect(lean.output).toContain("Warnings:\n  (node:1234) DeprecationWarning: legacy helper");
    expect(lean.output).not.toContain("passes one");
    expect(lean.output).not.toContain("warns when empty");

    const unset = await testRunnerTool.execute({ framework: "vitest", path: "src/sample.test.ts" });
    const testsDisabled = await testRunnerTool.execute(
      { framework: "vitest", path: "src/sample.test.ts" },
      { optimizationPolicy: { version: 1, mode: "lean", source: "session", disabledLeanFeatures: ["tests"] } },
    );
    expect(testsDisabled).toEqual(unset);
    expect(unset.output).toBe("Framework: vitest\nPassed: 2 | Failed: 0");
    expect(unset.verification).toEqual(lean.verification);

    // Recognizes skips and warning counts across pytest, cargo, and go in Lean mode
    vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
      callback(null, [
        "tests/test_a.py::test_one PASSED [100%]",
        "=== warnings summary ===",
        "tests/test_a.py:12: DeprecationWarning: old api",
        "=== 1 passed, 2 skipped, 3 warnings in 0.05s ===",
      ].join("\n"), "", { exitCode: 0, timedOut: false });
    });
    const pytestLean = await testRunnerTool.execute(
      { framework: "pytest", path: "tests/test_a.py" },
      { optimizationPolicy: { version: 1, mode: "lean", source: "session" } },
    );
    expect(pytestLean.output).toContain("Framework: pytest | Target: tests/test_a.py");
    expect(pytestLean.output).toContain("Passed: 1 | Failed: 0 | Skipped: 2 | Warnings: 3");
    expect(pytestLean.output).toContain("tests/test_a.py:12: DeprecationWarning: old api");

    vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
      callback(null, [
        "warning: unused variable: `x`",
        "warning: `demo` (lib test) generated 1 warning",
        "test a ... ok",
        "test b ... ignored",
        "test result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s",
      ].join("\n"), "", { exitCode: 0, timedOut: false });
    });
    const cargoLean = await testRunnerTool.execute(
      { framework: "cargo" },
      { optimizationPolicy: { version: 1, mode: "lean", source: "session" } },
    );
    expect(cargoLean.output).toContain("Framework: cargo test | Target: all");
    expect(cargoLean.output).toContain("Passed: 1 | Failed: 0 | Skipped: 1 | Warnings: 1");
    expect(cargoLean.output).toContain("warning: unused variable: `x`");

    vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
      callback(null, [
        "=== RUN   TestOk",
        "--- PASS: TestOk (0.00s)",
        "=== RUN   TestSkip",
        "--- SKIP: TestSkip (0.00s)",
        "PASS",
        "ok  \texample.com/pkg\t0.01s",
      ].join("\n"), "", { exitCode: 0, timedOut: false });
    });
    const goLean = await testRunnerTool.execute(
      { framework: "go" },
      { optimizationPolicy: { version: 1, mode: "lean", source: "session" } },
    );
    expect(goLean.output).toContain("Framework: go test | Target: ./...");
    expect(goLean.output).toContain("Passed: 1 | Failed: 0 | Skipped: 1");
  });
});
