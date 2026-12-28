import { describe, expect, it } from "vitest";
import { parseJsTest } from "../tools/test-runner.js";

/** Output of `vitest run --reporter=verbose` (Vitest 3). */
const VITEST = `
 RUN  v3.2.7 /work

stdout | a.test.js > sum > works
FAIL is only a word here
Tests  7 passed

 × a.test.js > sum > adds 4ms
   → expected 2 to be 3 // Object.is equality
 × a.test.js > sum > each 1 0ms
   → too small
 × a.test.js > sum > each 2 0ms
   → too small
 ✓ a.test.js > sum > works 0ms

⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  b.test.js [ b.test.js ]
Error: Cannot find module './missing.js' imported from '/work/b.test.js'
 ❯ b.test.js:1:1
      1| import "./missing.js";
       | ^
      2|

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  a.test.js > sum > adds
AssertionError: expected 2 to be 3 // Object.is equality

- Expected
+ Received

- 3
+ 2

 ❯ a.test.js:4:36
      2| const check = (value) => { if (value < 3) throw new Error("too small"); };
      3| describe("sum", () => {
      4|   it("adds", () => { expect(1 + 1).toBe(3); });
       |                                    ^
      5|   it.each([1, 2])("each %i", (n) => { check(n); });

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯

 FAIL  a.test.js > sum > each 1
 FAIL  a.test.js > sum > each 2
Error: too small
 ❯ helper node_modules/helper/index.js:3:9
 ❯ check a.test.js:2:49
      1| import { describe, expect, it } from "vitest";
      2| const check = (value) => { if (value < 3) throw new Error("too small"); };
       |                                                 ^
 ❯ a.test.js:5:39

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/3]⎯


 Test Files  2 failed (2)
      Tests  3 failed | 1 passed (4)
   Duration  286ms
`;

/** Output of `jest --verbose` (Jest 30). */
const JEST = `  console.log
    FAIL is only a word here
    Tests:  7 passed, 7 total
      ● not a test

      at Object.log (a.test.js:5:35)

FAIL ./a.test.js (5.123 s)
  ✕ top level (2 ms)
  sum
    ✕ throws
    ✓ works (1 ms)

  ● sum › throws

    TypeError: no list

      1 | describe("sum", () => {
    > 2 |   it("throws", () => { throw new TypeError("no list"); });
        |                              ^
      3 |   it("works", () => {});

      at Object.<anonymous> (a.test.js:2:30)

  ● top level

    expect(received).toBe(expected) // Object.is equality

    Expected: 3
    Received: 2

      4 | });
    > 5 | it("top level", () => { expect(1 + 1).toBe(3); });
        |                                       ^

      at Object.toBe (node_modules/helper/index.js:3:9)
      at Object.<anonymous> (a.test.js:5:39)

FAIL ./b.test.js
  ● Test suite failed to run

    Cannot find module './missing.js' from 'b.test.js'

    > 1 | require("./missing.js"); it("x", () => {});
        | ^

      at Object.require (b.test.js:1:1)

Summary of all failing tests
FAIL ./b.test.js
  ● Test suite failed to run

    Cannot find module './missing.js' from 'b.test.js'

Test Suites: 2 failed, 2 total
Tests:       2 failed, 1 passed, 3 total
`;

describe("tools/test-runner: parseJsTest", () => {
  it("lists each Vitest failure once, with its error and its place", () => {
    const { passed, failed, failures } = parseJsTest(VITEST, "vitest");
    const check = [
      "❯ check a.test.js:2:49",
      "     1| import { describe, expect, it } from \"vitest\";",
      "     2| const check = (value) => { if (value < 3) throw new Error(\"too small\"); };",
      "      |                                                 ^",
      "❯ a.test.js:5:39",
    ].join("\n");

    expect({ passed, failed }).toEqual({ passed: 1, failed: 3 });
    expect(failures).toEqual([
      {
        test: "b.test.js [ b.test.js ]",
        error: "Error: Cannot find module './missing.js' imported from '/work/b.test.js'",
        traceback: "❯ b.test.js:1:1\n     1| import \"./missing.js\";\n      | ^\n     2|",
      },
      {
        test: "a.test.js > sum > adds",
        error: "AssertionError: expected 2 to be 3 // Object.is equality",
        traceback: expect.stringMatching(/^❯ a\.test\.js:4:36\n/),
      },
      { test: "a.test.js > sum > each 1", error: "Error: too small", traceback: check },
      { test: "a.test.js > sum > each 2", error: "Error: too small", traceback: check },
    ]);
  });

  it("lists each Jest failure once, with its error and its place", () => {
    const { passed, failed, failures } = parseJsTest(JEST, "jest");

    expect({ passed, failed }).toEqual({ passed: 1, failed: 2 });
    expect(failures).toEqual([
      {
        test: "./a.test.js › sum › throws",
        error: "TypeError: no list",
        traceback: [
          "at Object.<anonymous> (a.test.js:2:30)",
          "> 2 |   it(\"throws\", () => { throw new TypeError(\"no list\"); });",
          "    |                              ^",
          "  3 |   it(\"works\", () => {});",
        ].join("\n"),
      },
      {
        test: "./a.test.js › top level",
        error: "expect(received).toBe(expected) // Object.is equality",
        traceback: [
          "at Object.<anonymous> (a.test.js:5:39)",
          "Expected: 3",
          "Received: 2",
          "> 5 | it(\"top level\", () => { expect(1 + 1).toBe(3); });",
          "    |                                       ^",
        ].join("\n"),
      },
      {
        test: "./b.test.js › Test suite failed to run",
        error: "Cannot find module './missing.js' from 'b.test.js'",
        traceback: "at Object.require (b.test.js:1:1)\n> 1 | require(\"./missing.js\"); it(\"x\", () => {});\n    | ^",
      },
    ]);
  });

  it("falls back to the list of tests when a run was stopped", () => {
    const [vitest] = VITEST.split("⎯⎯⎯⎯⎯⎯ Failed Suites") as [string];

    expect(parseJsTest(vitest, "vitest").failures).toEqual([
      { test: "a.test.js > sum > adds", error: "expected 2 to be 3 // Object.is equality" },
      { test: "a.test.js > sum > each 1", error: "too small" },
      { test: "a.test.js > sum > each 2", error: "too small" },
    ]);
  });
});
