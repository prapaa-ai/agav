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
});
