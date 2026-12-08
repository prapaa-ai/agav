import { describe, expect, it } from "vitest";
import { parseGoTest } from "../tools/test-runner.js";

describe("tools/test-runner — parseGoTest", () => {
  it("includes failing Go subtest names without double-counting parent and child failures", () => {
    const output = [
      "=== RUN   TestParse",
      "=== RUN   TestParse/valid_input",
      "=== RUN   TestParse/invalid_input",
      "    parse_test.go:24: unexpected nil",
      "--- FAIL: TestParse (0.01s)",
      "    --- PASS: TestParse/valid_input (0.00s)",
      "    --- FAIL: TestParse/invalid_input (0.01s)",
      "=== RUN   TestFormat",
      "--- PASS: TestFormat (0.00s)",
      "FAIL",
    ].join("\n");

    const results = parseGoTest(output);

    expect(results.framework).toBe("go test");
    expect(results.passed).toBe(1);
    expect(results.failed).toBe(1);
    expect(results.failures.map((f) => f.test)).toEqual([
      "TestParse",
      "TestParse/invalid_input",
    ]);
    for (const failure of results.failures) {
      expect(failure.error).toContain("parse_test.go:24: unexpected nil");
      expect(failure.error).not.toContain("--- PASS:");
    }
  });

  it("handles deeply nested failing subtests while keeping top-level counts", () => {
    const output = [
      "--- FAIL: TestSuite (0.02s)",
      "    --- FAIL: TestSuite/group (0.01s)",
      "        --- FAIL: TestSuite/group/edge_case (0.01s)",
    ].join("\n");

    const results = parseGoTest(output);

    expect(results.passed).toBe(0);
    expect(results.failed).toBe(1);
    expect(results.failures).toEqual([
      { test: "TestSuite", error: "Test failed" },
      { test: "TestSuite/group", error: "Test failed" },
      { test: "TestSuite/group/edge_case", error: "Test failed" },
    ]);
  });

  it("attributes distinct diagnostics to failing sibling subtests without cross-contamination", () => {
    const output = [
      "=== RUN   TestFoo",
      "=== RUN   TestFoo/A",
      "    foo_test.go:7: first",
      "=== RUN   TestFoo/B",
      "    foo_test.go:8: second",
      "=== RUN   TestFoo/C",
      "--- FAIL: TestFoo (0.01s)",
      "    --- FAIL: TestFoo/A (0.00s)",
      "    --- FAIL: TestFoo/B (0.00s)",
      "    --- FAIL: TestFoo/C (0.00s)",
      "FAIL",
    ].join("\n");

    const results = parseGoTest(output);

    expect(results.passed).toBe(0);
    expect(results.failed).toBe(1);
    const byName = Object.fromEntries(results.failures.map((f) => [f.test, f.error]));
    expect(byName["TestFoo/A"]).toContain("foo_test.go:7: first");
    expect(byName["TestFoo/A"]).not.toContain("second");
    expect(byName["TestFoo/B"]).toContain("foo_test.go:8: second");
    expect(byName["TestFoo/B"]).not.toContain("first");
    expect(byName["TestFoo/C"]).toBe("Test failed");
  });

  it("keeps diagnostics of identically named subtests in different packages apart", () => {
    // `go test -v ./...` prints each package's tests, then that package's result line.
    const output = [
      "=== RUN   TestParse",
      "=== RUN   TestParse/invalid",
      "    parse_test.go:10: alpha error",
      "--- FAIL: TestParse (0.00s)",
      "    --- FAIL: TestParse/invalid (0.00s)",
      "FAIL",
      "FAIL\texample.com/alpha\t0.01s",
      "=== RUN   TestParse",
      "=== RUN   TestParse/invalid",
      "    parse_test.go:20: beta error",
      "--- FAIL: TestParse (0.00s)",
      "    --- FAIL: TestParse/invalid (0.00s)",
      "FAIL",
      "FAIL\texample.com/beta\t0.01s",
      "FAIL",
    ].join("\n");

    const results = parseGoTest(output);

    expect(results.passed).toBe(0);
    expect(results.failed).toBe(2);
    expect(results.failures.map((f) => f.test)).toEqual([
      "TestParse", "TestParse/invalid", "TestParse", "TestParse/invalid",
    ]);
    const [alphaParent, alphaSub, betaParent, betaSub] = results.failures.map((f) => f.error);
    expect(alphaSub).toContain("alpha error");
    expect(alphaSub).not.toContain("beta error");
    expect(betaSub).toContain("beta error");
    expect(betaSub).not.toContain("alpha error");
    expect(alphaParent).toContain("alpha error");
    expect(betaParent).toContain("beta error");
  });

  it("never takes another package's output as a failing test's error", () => {
    // run_tests runs `go test -v ./...`: a passing package, then a test that fails without logging.
    const output = [
      "=== RUN   TestA",
      "--- PASS: TestA (0.00s)",
      "PASS",
      "ok  \texample.com/alpha\t0.01s",
      "=== RUN   TestQuiet",
      "--- FAIL: TestQuiet (0.00s)",
      "FAIL",
      "FAIL\texample.com/beta\t0.01s",
      "FAIL",
    ].join("\n");

    const results = parseGoTest(output);

    expect(results.passed).toBe(1);
    expect(results.failed).toBe(1);
    expect(results.failures).toEqual([{ test: "TestQuiet", error: "Test failed" }]);
  });
});
