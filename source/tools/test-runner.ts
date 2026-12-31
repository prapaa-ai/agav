import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { leanFeatureEnabled } from "../agent/optimization.js";
import type { ToolDefinition, ToolResult } from "./types.js";
import { buildSandboxedCommand, executeBufferedCommand, isSandboxRequired, requireSandbox } from "../utils/sandbox.js";

interface TestFailure {
  test: string;
  error: string;
  traceback?: string;
}

interface TestResults {
  framework: string;
  passed: number;
  failed: number;
  errors: number;
  /** Only pytest reports this; a skip is neither a pass nor a failure. */
  skipped?: number;
  failures: TestFailure[];
  raw?: string;
}

type Framework = "pytest" | "vitest" | "jest" | "go" | "cargo" | "unknown";

/**
 * Section headers that mark pytest configuration in shared Python project
 * metadata files. Leading `#`/`;` comments never match because the header must
 * start the line (after optional whitespace).
 */
const PYTEST_SECTION_PATTERNS: Record<string, RegExp> = {
  "pyproject.toml": /^[ \t]*\[[ \t]*tool[ \t]*\.[ \t]*pytest(?:[ \t]*\.[ \t]*ini_options)?[ \t]*\][ \t]*(?:#.*)?$/m,
  "setup.cfg": /^[ \t]*\[tool:pytest\][ \t]*(?:[#;].*)?$/m,
};

async function hasPytestSection(file: string, path: string): Promise<boolean> {
  const pattern = PYTEST_SECTION_PATTERNS[file];
  if (!pattern) return true;
  try {
    const raw = await readFile(join(path, file), "utf-8");
    return pattern.test(raw.replace(/\r\n?/g, "\n"));
  } catch {
    return false;
  }
}

export async function detectFramework(path: string): Promise<Framework> {
  const checks: [string, Framework][] = [
    ["pytest.ini", "pytest"],
    ["setup.cfg", "pytest"],
    ["pyproject.toml", "pytest"],
    ["vitest.config.ts", "vitest"],
    ["vitest.config.js", "vitest"],
    ["vitest.config.mts", "vitest"],
    ["vitest.config.cts", "vitest"],
    ["vitest.config.mjs", "vitest"],
    ["vitest.config.cjs", "vitest"],
    ["jest.config.ts", "jest"],
    ["jest.config.js", "jest"],
    ["jest.config.cjs", "jest"],
    ["go.mod", "go"],
    ["Cargo.toml", "cargo"],
  ];

  for (const [file, fw] of checks) {
    try {
      await stat(join(path, file));
      if (fw === "pytest" && !(await hasPytestSection(file, path))) continue;
      return fw;
    } catch {}
  }

  try {
    const pkg = await stat(join(path, "package.json"));
    if (pkg.isFile()) {
      const { readFile } = await import("node:fs/promises");
      const raw = await readFile(join(path, "package.json"), "utf-8");
      const json = JSON.parse(raw);
      const deps = { ...json.dependencies, ...json.devDependencies };
      if (deps["vitest"]) return "vitest";
      if (deps["jest"]) return "jest";
    }
  } catch {}

  const pyFiles = await new Promise<boolean>((resolve) => {
    execFile("find", [path, "-maxdepth", "3", "-name", "test_*.py", "-type", "f"], { timeout: 3000 }, (err, stdout) => {
      resolve(!err && stdout.trim().length > 0);
    });
  });
  if (pyFiles) return "pytest";

  return "unknown";
}

/** Map a normalized framework name to the command used to execute it. */
function getCommand(framework: Framework, testPath?: string): { cmd: string; args: string[] } {
  switch (framework) {
    case "pytest":
      return {
        cmd: "python",
        args: ["-m", "pytest", "--tb=short", "-q", ...(testPath ? [testPath] : [])],
      };
    case "vitest":
      return {
        cmd: "npx",
        args: ["vitest", "run", "--reporter=verbose", ...(testPath ? [testPath] : [])],
      };
    case "jest":
      return {
        cmd: "npx",
        args: ["jest", "--verbose", ...(testPath ? [testPath] : [])],
      };
    case "go":
      return {
        cmd: "go",
        args: ["test", "-v", testPath ?? "./..."],
      };
    case "cargo":
      return {
        cmd: "cargo",
        args: ["test", ...(testPath ? ["--", testPath] : [])],
      };
    default:
      return { cmd: "", args: [] };
  }
}

/** The first line of the error that a pytest report ends with, and the frame that raised it. */
function pytestError(report: string[]): Pick<TestFailure, "error" | "traceback"> {
  const captured = report.findIndex((line) => /^-+ Captured .+ -+$/.test(line));
  const lines = captured < 0 ? report : report.slice(0, captured);
  const last = lines.map((line) => /^E\s/.test(line)).lastIndexOf(true);
  // Without a traceback, as after pytest.fail(pytrace=False), the report is the message.
  if (last < 0) return { error: lines.find((line) => line.trim())?.trim() ?? "Test failed" };
  let first = last;
  while (first > 0 && /^E(?:\s|$)/.test(lines[first - 1]!)) first--;
  const frame = lines.slice(0, first).map((line) => /^\S.*:\d+: in /.test(line)).lastIndexOf(true);
  return {
    // The code of a SyntaxError comes first and is indented further.
    error: (lines.slice(first, last + 1).find((line) => /^E {3}\S/.test(line)) ?? lines[first]!).slice(1).trim(),
    traceback: lines.slice(frame < 0 ? first : frame, last + 1).join("\n"),
  };
}

/**
 * The reports under the heading ERRORS or FAILURES, with the test's full name from the short
 * summary at the end. Either part can be missing, depending on the project's options.
 */
function pytestFailures(output: string, heading: string, label: string): TestFailure[] {
  const lines = output.split(/\r?\n/);
  const summaryStart = lines.map((line) => /^=+ short test summary info =+$/.test(line)).lastIndexOf(true);
  const summary = (summaryStart < 0 ? [] : lines.slice(summaryStart + 1))
    .filter((line) => line.startsWith(`${label} `)).map((line) => line.slice(label.length + 1).trim());
  const start = lines.findIndex((line) => new RegExp(`^=+ ${heading} =+$`).test(line));
  const reports: { title: string; lines: string[] }[] = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (/^=+ (?:FAILURES|PASSES|warnings summary|short test summary info|\d+ .+ in .+) =+$/.test(line)) break;
    const title = /^_+ (\S.*) _+$/.exec(line)?.[1];
    if (title) reports.push({ title, lines: [] });
    else reports.at(-1)?.lines.push(line);
  }

  const failures = reports.map(({ title, lines: report }) => {
    const [, phase, name] = /^ERROR (at \w+ of|collecting) (.+)$/.exec(title) ?? [undefined, "", title];
    // The title of `test_a.py::TestGroup::test_x[1.5]` is `TestGroup.test_x[1.5]`.
    const test = name!.replace(/^[^[]*\./, "");
    const index = summary.findIndex((line) => phase === "collecting" ? line.startsWith(name!) : line.includes(`::${test}`));
    const [line] = index < 0 ? [] : summary.splice(index, 1);
    const id = !line || phase === "collecting" ? name! : line.slice(0, line.indexOf(`::${test}`) + 2 + test.length);
    return { test: phase ? `${id} (error ${phase.replace(/ of$/, "")})` : id, ...pytestError(report) };
  });
  return [...failures, ...summary.map((line) => {
    const [test, ...reason] = line.split(" - ");
    return { test: test!, error: reason.join(" - ") || "Test failed" };
  })];
}

export function parsePytest(output: string): TestResults {
  let passed = 0;
  let failed = 0;
  let errors = 0;

  // Counts must come from pytest's result summary, not warnings or captured logs.
  const summaries = output.match(/^[ \t]*(?:=+[ \t]*)?\d+[ \t]+(?:passed|failed|errors?|skipped|deselected|warnings?|xfailed|xpassed)(?:,[ \t]*\d+[ \t]+(?:passed|failed|errors?|skipped|deselected|warnings?|xfailed|xpassed))*[ \t]+in[ \t]+\d+(?:\.\d+)?s(?:[ \t]+\([^\n]*\))?[ \t]*(?:=+)?[ \t]*$/gm);
  const summary = summaries?.at(-1) ?? "";
  passed = Number(summary.match(/(\d+)\s+passed/)?.[1] ?? 0);
  failed = Number(summary.match(/(\d+)\s+failed/)?.[1] ?? 0);
  errors = Number(summary.match(/(\d+)\s+errors?/)?.[1] ?? 0);
  const skipped = Number(summary.match(/(\d+)\s+skipped/)?.[1] ?? 0);

  const failures = [...pytestFailures(output, "ERRORS", "ERROR"), ...pytestFailures(output, "FAILURES", "FAILED")];

  return { framework: "pytest", passed, failed, errors, skipped, failures };
}

function parseJsTest(output: string, framework: string): TestResults {
  const failures: TestFailure[] = [];
  let passed = 0;
  let failed = 0;

  // Suite/file counts are not evidence that any actual tests passed.
  const testSummaries = output.match(/^\s*Tests\s*:?[ \t]+.*$/gm) ?? [];
  for (const summary of testSummaries) {
    const passMatch = summary.match(/(\d+)\s+passed/);
    if (passMatch) passed += parseInt(passMatch[1]!, 10);
    const failMatch = summary.match(/(\d+)\s+failed/);
    if (failMatch) failed += parseInt(failMatch[1]!, 10);
  }

  const failBlocks = output.split(/^[ \t]*(?:✗|✕|×|FAIL)\s+/m);
  for (let i = 1; i < failBlocks.length; i++) {
    const block = failBlocks[i]!;
    const lines = block.split("\n");
    const testName = lines[0]?.trim() ?? "unknown";
    const errorLine = lines.find((l) =>
      l.includes("Error") || l.includes("expect") || l.includes("assert"),
    );
    failures.push({
      test: testName,
      error: errorLine?.trim() ?? "Test failed",
      traceback: lines.slice(0, 6).join("\n").trim(),
    });
  }

  return { framework, passed, failed, errors: 0, failures };
}

export function parseGoTest(output: string): TestResults {
  const failures: TestFailure[] = [];
  let passed = 0;
  let failed = 0;

  const lines = output.split("\n");
  const isGoStatusLine = (l: string) =>
    /^(?:=== (?:RUN|PAUSE|CONT|NAME)\b|--- (?:PASS|FAIL|SKIP):)/.test(l.trim());
  // `go test ./...` ends each package's output with its result line, e.g.
  // "ok  \texample.com/pkg\t0.01s" or "FAIL\texample.com/pkg\t0.01s". A bare
  // "FAIL" line has no package path, so it does not end a block.
  const isPackageResultLine = (l: string) => /^(?:ok|FAIL|\?)\s+\S/.test(l);

  // Attribute diagnostics to the active test/subtest so failing siblings never borrow each other's errors.
  // Test names repeat across packages, so diagnostics are keyed by package block as well.
  const diagnosticsByTest = new Map<string, string>();
  const diagnosticKey = (block: number, test: string) => `${block}\u0000${test}`;
  let activeTest: string | undefined;
  let block = 0;
  for (const line of lines) {
    if (isPackageResultLine(line)) {
      activeTest = undefined;
      block++;
      continue;
    }
    const trimmed = line.trim();
    const runMatch = trimmed.match(/^=== (?:RUN|CONT|NAME)\s+(\S+)/);
    if (runMatch) {
      activeTest = runMatch[1];
      continue;
    }
    if (/^=== PAUSE\b/.test(trimmed) || /^--- (?:PASS|SKIP):/.test(trimmed)) {
      activeTest = undefined;
      continue;
    }
    const failStatusMatch = trimmed.match(/^--- FAIL:\s+(\S+)/);
    if (failStatusMatch) {
      activeTest = failStatusMatch[1];
      continue;
    }
    if (/^(?:FAIL|PASS|ok\s|\?\s)/.test(trimmed)) {
      activeTest = undefined;
      continue;
    }
    if (activeTest && trimmed.length > 0) {
      diagnosticsByTest.set(diagnosticKey(block, activeTest), line);
    }
  }

  block = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isPackageResultLine(line)) {
      block++;
      continue;
    }
    if (line.startsWith("--- PASS")) passed++;
    if (line.startsWith("--- FAIL")) failed++;

    const nameMatch = line.match(/^\s*--- FAIL:\s+(\S+)/);
    if (nameMatch) {
      const testName = nameMatch[1] ?? "unknown";
      let errLine = diagnosticsByTest.get(diagnosticKey(block, testName));

      // Only fall back to scanning preceding lines for top-level tests; subtests must not borrow a sibling's diagnostic.
      // The scan stays inside this package's output block.
      if (!errLine && !testName.includes("/")) {
        let chars = 0;
        for (let j = i - 1; j >= 0 && chars < 200; j--) {
          const candidate = lines[j]!;
          if (isPackageResultLine(candidate)) break;
          chars += candidate.length + 1;
          if (candidate.trim().length > 0 && !isGoStatusLine(candidate)) {
            errLine = candidate;
            break;
          }
        }
      }

      failures.push({
        test: testName,
        error: errLine ?? "Test failed",
      });
    }
  }

  return { framework: "go test", passed, failed, errors: 0, failures };
}

function parseCargoTest(output: string): TestResults {
  const failures: TestFailure[] = [];
  let passed = 0;
  let failed = 0;
  let targetStart = 0;

  for (const summaryMatch of output.matchAll(/^test result:.*?(\d+)\s+passed.*?(\d+)\s+failed[^\r\n]*/gm)) {
    const targetFailed = parseInt(summaryMatch[2]!, 10);
    passed += parseInt(summaryMatch[1]!, 10);
    failed += targetFailed;

    if (targetFailed > 0) {
      const targetOutput = output.slice(targetStart, summaryMatch.index);
      for (const test of parseCargoFailureNames(targetOutput)) {
        failures.push({ test, error: "Test failed" });
      }
    }
    targetStart = summaryMatch.index + summaryMatch[0].length;
  }

  return { framework: "cargo test", passed, failed, errors: 0, failures };
}

function parseCargoFailureNames(output: string): string[] {
  // Stop at libtest's first failures header, where captured output begins.
  const [statusOutput = "", ...failureSections] = output.split(/^failures:\r?$/m);
  const names = Array.from(statusOutput.matchAll(/^test (.+) \.\.\. FAILED\r?$/gm), (match) => match[1]!);
  if (names.length > 0) return names;

  const failureList = failureSections.at(-1) ?? "";
  return Array.from(failureList.matchAll(/^ {4}(\S[^\r\n]*)/gm), (match) => match[1]!);
}

function parseOutput(framework: Framework, output: string): TestResults {
  switch (framework) {
    case "pytest": return parsePytest(output);
    case "vitest": return parseJsTest(output, "vitest");
    case "jest": return parseJsTest(output, "jest");
    case "go": return parseGoTest(output);
    case "cargo": return parseCargoTest(output);
    default: return { framework: "unknown", passed: 0, failed: 0, errors: 0, failures: [], raw: output };
  }
}

interface LeanOutcome {
  target: string;
  skipped?: number;
  warningCount: number;
  warnings: string[];
  exitCode?: number | null;
}

const PROTECTED_EVIDENCE_LINE =
  /\b(?:warn(?:ing)?s?|deprecat\w*|exit(?:ed)?\s*(?:code|status)|skip(?:ped)?|ignored|todo|test files?|test suites?|test result:)\b/i;

const WARNING_DIAGNOSTIC_LINE =
  /(?:\b[A-Za-z]*Warning\b\s*:|\bwarning:\s|^(?:\[\w+\]\s*)?WARN(?:ING)?(?:\s|:))/i;

const WARNING_SUMMARY_ONLY_LINE =
  /^(?:=+\s*warnings summary\s*=+|warning:\s+.+\bgenerated\s+\d+\s+warnings?\b.*)$/i;

const PYTEST_SUMMARY_LINE =
  /^[ \t]*(?:=+[ \t]*)?\d+[ \t]+(?:passed|failed|errors?|skipped|deselected|warnings?|xfailed|xpassed)(?:,[ \t]*\d+[ \t]+(?:passed|failed|errors?|skipped|deselected|warnings?|xfailed|xpassed))*[ \t]+in[ \t]+\d+(?:\.\d+)?s(?:[ \t]+\([^\n]*\))?[ \t]*(?:=+)?[ \t]*$/gm;

const ROUTINE_PASSING_LINE: Partial<Record<Framework, RegExp>> = {
  pytest: /(?:\bPASSED|^\.+)(?:\s+\[\s*\d+%\])?$/,
  vitest: /^[✓✔]\s+/,
  jest: /^[✓✔]\s+/,
  go: /^(?:===\s+(?:RUN|PAUSE|CONT)\s+|---\s+PASS:\s+)/,
  cargo: /^test\s+.+\s+\.\.\.\s+ok$/,
};

function extractLeanOutcome(
  framework: Framework,
  cleanOutput: string,
  results: TestResults,
  testPath?: string,
  exitCode?: number | null,
): LeanOutcome {
  let skipped = results.skipped ?? 0;
  let summaryWarnings = 0;

  if (framework === "vitest" || framework === "jest") {
    for (const summary of cleanOutput.match(/^\s*Tests\s*:?[ \t]+.*$/gm) ?? []) {
      const skipMatch = summary.match(/(\d+)\s+skipped/);
      if (skipMatch) skipped += parseInt(skipMatch[1]!, 10);
    }
  } else if (framework === "go") {
    for (const line of cleanOutput.split("\n")) {
      if (line.startsWith("--- SKIP")) skipped++;
    }
  } else if (framework === "cargo") {
    for (const summaryMatch of cleanOutput.matchAll(/^test result:[^\r\n]*/gm)) {
      const ignoredMatch = summaryMatch[0].match(/(\d+)\s+ignored/);
      if (ignoredMatch) skipped += parseInt(ignoredMatch[1]!, 10);
    }
    for (const warnMatch of cleanOutput.matchAll(/^warning:\s+.+\bgenerated\s+(\d+)\s+warnings?\b/gim)) {
      summaryWarnings += parseInt(warnMatch[1]!, 10);
    }
  } else if (framework === "pytest") {
    const summary = cleanOutput.match(PYTEST_SUMMARY_LINE)?.at(-1) ?? "";
    summaryWarnings = Number(summary.match(/(\d+)\s+warnings?/)?.[1] ?? 0);
  }

  const passingRe = ROUTINE_PASSING_LINE[framework];
  const pytestSummaries = framework === "pytest" ? new Set((cleanOutput.match(PYTEST_SUMMARY_LINE) ?? []).map((s) => s.trim())) : undefined;
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const line of cleanOutput.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || passingRe?.test(trimmed) || WARNING_SUMMARY_ONLY_LINE.test(trimmed) || pytestSummaries?.has(trimmed)) {
      continue;
    }
    if (WARNING_DIAGNOSTIC_LINE.test(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      warnings.push(trimmed);
    }
  }

  return {
    target: testPath?.trim() || (framework === "go" ? "./..." : "all"),
    skipped: skipped || undefined,
    warningCount: Math.max(summaryWarnings, warnings.length),
    warnings,
    exitCode,
  };
}

function trimLeanRawTail(framework: Framework, raw: string, results: TestResults): string {
  const displayed = new Set<string>();
  for (const f of results.failures.slice(0, 10)) {
    for (const line of f.error.split("\n")) {
      const t = line.trim();
      if (t && t !== "Test failed") displayed.add(t);
    }
    for (const line of (f.traceback ?? "").split("\n").slice(0, 5)) {
      const t = line.trim();
      if (t) displayed.add(t);
    }
    for (const prefix of [`FAILED ${f.error}`, `FAILED ${f.test} - ${f.error}`, `✗ ${f.test}`, `✕ ${f.test}`, `× ${f.test}`]) {
      displayed.add(prefix);
    }
  }
  const passingRe = ROUTINE_PASSING_LINE[framework];
  return raw
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (PROTECTED_EVIDENCE_LINE.test(trimmed)) return true;
      return !(passingRe?.test(trimmed) || displayed.has(trimmed));
    })
    .join("\n")
    .trim();
}

function formatResults(results: TestResults, lean?: LeanOutcome): string {
  const lines: string[] = [];
  lines.push(`Framework: ${results.framework}${lean ? ` | Target: ${lean.target}` : ""}`);
  const skipped = lean?.skipped ?? results.skipped;
  lines.push(
    `Passed: ${results.passed} | Failed: ${results.failed}` +
    `${results.errors ? ` | Errors: ${results.errors}` : ""}` +
    `${skipped ? ` | Skipped: ${skipped}` : ""}` +
    `${lean?.warningCount ? ` | Warnings: ${lean.warningCount}` : ""}`,
  );
  if (lean?.exitCode !== undefined && lean.exitCode !== null && lean.exitCode !== 0) {
    lines.push(`Exit code: ${lean.exitCode}`);
  }

  if (results.failures.length > 0) {
    lines.push("");
    lines.push("Failures:");
    for (const f of results.failures.slice(0, 10)) {
      lines.push(`  ✗ ${f.test}`);
      lines.push(`    ${f.error}`);
      if (f.traceback) {
        const tbLines = f.traceback.split("\n").slice(0, 5);
        for (const tl of tbLines) {
          lines.push(`    ${tl}`);
        }
      }
      lines.push("");
    }
    if (results.failures.length > 10) {
      lines.push(`  ... and ${results.failures.length - 10} more failures`);
    }
  }

  const truncatedRaw = results.raw
    ? (results.raw.length > 2000 ? results.raw.slice(-2000) : results.raw)
    : undefined;
  const warnings = lean?.warnings.filter((w) => !truncatedRaw?.includes(w)) ?? [];
  if (warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of warnings.slice(0, 10)) {
      lines.push(`  ${warning}`);
    }
    if (warnings.length > 10) {
      lines.push(`  ... and ${warnings.length - 10} more warnings`);
    }
  }

  if (truncatedRaw) {
    lines.push("");
    lines.push("Raw output:");
    lines.push(truncatedRaw);
  }

  return lines.join("\n");
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

export const testRunnerTool: ToolDefinition = {
  schema: {
    name: "run_tests",
    description:
      "Run tests and get structured results. Auto-detects the test framework " +
      "(pytest, vitest, jest, go test, cargo test). Returns pass/fail counts and " +
      "detailed failure information with tracebacks. Use this after making code changes " +
      "to verify correctness. Much more useful than running tests via run_command because " +
      "the output is parsed and only failures are highlighted.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Test file or directory to run (e.g. 'tests/test_auth.py', 'src/__tests__'). Defaults to running all tests.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TIMEOUT_MS,
          description: "Test process timeout in milliseconds (default: 120000, maximum: 600000).",
        },
        framework: {
          type: "string",
          enum: ["pytest", "vitest", "jest", "go", "cargo"],
          description: "Override auto-detection with a specific framework.",
        },
      },
    },
  },

  async execute(input, context): Promise<ToolResult> {
    const requestedTimeout = input.timeout_ms;
    if (requestedTimeout !== undefined && (typeof requestedTimeout !== "number" ||
        !Number.isSafeInteger(requestedTimeout) || requestedTimeout < 1 || requestedTimeout > MAX_TIMEOUT_MS)) {
      return { output: "Invalid timeout_ms: expected an integer from 1 to 600000.", isError: true };
    }
    const timeout = requestedTimeout ?? DEFAULT_TIMEOUT_MS;
    const testPath = input.path ? String(input.path) : undefined;
    const cwd = process.cwd();

    let framework: Framework;
    if (input.framework) {
      framework = String(input.framework) as Framework;
    } else {
      framework = await detectFramework(cwd);
    }

    if (framework === "unknown") {
      return {
        output: "Could not detect test framework. Specify one with the 'framework' parameter, or run tests directly with run_command.",
        isError: true,
      };
    }

    const { cmd, args } = getCommand(framework, testPath);

    // Test runners execute arbitrary repository code (config files, fixtures,
    // build scripts), so they must run under the same OS sandbox and credential
    // filtering as run_command. Refuse to run unsandboxed when sandboxRequired
    // is set, mirroring the shell tool.
    if (isSandboxRequired()) {
      try {
        requireSandbox();
      } catch (cause) {
        return { output: `Tests refused: ${cause instanceof Error ? cause.message : String(cause)}`, isError: true };
      }
    }

    // Wrap the argv under the detected sandbox. Missing inner executables have
    // wrapper diagnostics rather than a spawn ENOENT; classify those below.
    let sandboxed: ReturnType<typeof buildSandboxedCommand>;
    try { sandboxed = buildSandboxedCommand({ cmd, args, cwd }); }
    catch (cause) {
      return { output: `Tests refused: ${cause instanceof Error ? cause.message : String(cause)}`, isError: true };
    }

    const output = await new Promise<{ stdout: string; stderr: string; exitCode: number | null; diagnostic?: string; errorCode?: string; timedOut?: boolean }>((resolve) => {
      try {
        executeBufferedCommand(sandboxed.file, sandboxed.args, { timeout, maxBuffer: 1024 * 1024, cwd, env: sandboxed.env }, (err, stdout, stderr, outcome) => {
          const cancelled = context?.signal?.aborted;
          const { timedOut } = outcome;
          if (cancelled && !timedOut) err ??= new Error("Command cancelled.");
          let cleanupDiagnostic: string | undefined;
          try {
            if (!err && !timedOut && !cancelled && outcome.exitCode === 0) sandboxed.publish?.();
          } catch (cause) {
            err = cause instanceof Error ? cause : new Error(String(cause));
          } finally {
            try { sandboxed.cleanup(); }
            catch (cause) {
              cleanupDiagnostic = `Cleanup failed: ${cause instanceof Error ? cause.message : String(cause)}`;
            }
          }
          const postRunFailure = outcome.exitCode === 0 && (err || cleanupDiagnostic);
          resolve({
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            exitCode: timedOut || cancelled || postRunFailure ? null : outcome.exitCode,
            diagnostic: [timedOut ? undefined : err?.message, cleanupDiagnostic].filter(Boolean).join("; ") || undefined,
            timedOut,
            errorCode: timedOut || cancelled ? undefined : (err as NodeJS.ErrnoException | null)?.code,
          });
        }, context?.signal);
      } catch (err) {
        let diagnostic = err instanceof Error ? err.message : String(err);
        try { sandboxed.cleanup(); }
        catch (cause) { diagnostic += `; cleanup failed: ${cause instanceof Error ? cause.message : String(cause)}`; }
        resolve({ stdout: "", stderr: "", exitCode: null, diagnostic });
      }
    });

    const combined = output.stdout + "\n" + output.stderr;
    const cleanCombined = combined.replace(/\u001b\[[0-9;]*m/g, "");
    const results = parseOutput(framework, cleanCombined);
    const isError = output.timedOut === true || output.exitCode !== 0 || !!output.diagnostic || results.failed > 0 || results.errors > 0 || results.failures.length > 0;
    const noTestEvidence = results.passed === 0 && results.failed === 0 && results.errors === 0 && results.failures.length === 0;
    // Match only the selected wrapper's complete execvp diagnostic for this
    // runner, with no workload output. A numeric exit alone could be a real
    // test failure; cancellation and additional diagnostics stay unclassified.
    const missingRunnerDiagnostic = sandboxed.backend === "seatbelt"
      ? `sandbox-exec: execvp() of '${cmd}' failed: No such file or directory`
      : sandboxed.backend === "bubblewrap" ? `bwrap: execvp ${cmd}: No such file or directory` : undefined;
    const wrappedRunnerUnavailable = missingRunnerDiagnostic !== undefined
      && output.exitCode !== null && output.exitCode !== 0 && !output.stdout.trim()
      && output.stderr.trim() === missingRunnerDiagnostic;
    const runnerUnavailable = isError && noTestEvidence && (output.errorCode === "ENOENT" || wrappedRunnerUnavailable
      || (framework === "pytest" && output.exitCode === 1 && !output.stdout.trim()
        && /^(?:[^\r\n]*[/\\])?python(?:\d+(?:\.\d+)*)?(?:\.exe)?: No module named (?:pytest|'pytest'|"pytest")$/.test(output.stderr.trim())));
    const status = isError ? "failed" : results.passed > 0 ? "passed" : "inconclusive";
    const policy = context?.optimizationPolicy;
    const lean = policy?.mode === "lean"
      && leanFeatureEnabled(policy, "tests");
    // Keep process diagnostics even when the framework parser finds no failures.
    if (isError || status === "inconclusive") {
      const rawTail = combined.length > 2000 ? combined.slice(-2000) : combined;
      results.raw = lean && isError && results.failures.length > 0
        ? trimLeanRawTail(framework, rawTail, results) || undefined
        : combined;
    }
    const leanOutcome = lean
      ? extractLeanOutcome(framework, cleanCombined, results, testPath, isError ? output.exitCode : undefined)
      : undefined;
    const formatted = formatResults(results, leanOutcome);

    return {
      output: formatted + (runnerUnavailable
        ? "\n\nTest runner could not start. Use an available relevant check or report the blocker and what remains unverified. Do not modify source code merely to resolve a missing runner."
        : "") + (output.timedOut ? `\n\nTest process timed out after ${timeout} ms.` : "") + (output.diagnostic ? `\n\nProcess error: ${output.diagnostic}` : ""),
      isError,
      verification: {
        status,
        ...(runnerUnavailable ? { failureKind: "runner_unavailable" as const } : {}),
        passed: results.passed,
        failed: results.failed,
        errors: results.errors,
        exitCode: output.exitCode,
      },
    };
  },
};
