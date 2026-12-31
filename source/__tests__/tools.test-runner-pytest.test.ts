import { describe, expect, it } from "vitest";
import { parsePytest } from "../tools/test-runner.js";

/** Output of `python -m pytest --tb=short -q` (pytest 9.2). */
const OUTPUT = `
FFF.EFE                                                                  [100%]
==================================== ERRORS ====================================
________________________ ERROR at setup of test_fixture ________________________
test_a.py:14: in broken
    raise RuntimeError("no database")
E   RuntimeError: no database
______________________ ERROR at teardown of test_teardown ______________________
test_a.py:19: in down
    assert 1 == 2
E   assert 1 == 2
=================================== FAILURES ===================================
____________________________ test_param[two words] _____________________________
test_a.py:6: in test_param
    assert value == 3, "wrong total"
E   AssertionError: wrong total
E   assert 4 == 3
__________________________________ test_chain __________________________________
test_a.py:24: in load
    {}["key"]
E   KeyError: 'key'

The above exception was the direct cause of the following exception:
test_a.py:30: in test_chain
    load()
test_a.py:26: in load
    raise ValueError("no config - key missing") from e
E   ValueError: no config - key missing
----------------------------- Captured stdout call -----------------------------
=== Step 1 ===
FAILED to connect
_________________________________ test_syntax __________________________________
test_a.py:33: in test_syntax
    exec("a b")
E     File "<string>", line 1
E       a b
E         ^
E   SyntaxError: invalid syntax
_____________________________ TestGroup.test_diff ______________________________
test_a.py:36: in test_diff
    assert {"a": 1, "b": [1, 2, 3]} == {"a": 1, "b": [1, 2, 4]}
E   AssertionError: assert {'a': 1, 'b': [1, 2, 3]} == {'a': 1, 'b': [1, 2, 4]}
E     
E     Omitting 1 identical items, use -vv to show
=========================== short test summary info ============================
FAILED test_a.py::test_param[two words] - AssertionError: wrong total
FAILED test_a.py::test_chain - ValueError: no config - key missing
FAILED test_a.py::test_syntax -   File "<string>", line 1
FAILED test_a.py::TestGroup::test_diff - AssertionError: assert {'a': 1, 'b':...
ERROR test_a.py::test_fixture - RuntimeError: no database
ERROR test_a.py::test_teardown - assert 1 == 2
4 failed, 1 passed, 2 errors in 0.02s
`;

describe("tools/test-runner: parsePytest", () => {
  it("takes the name, the error and the place of each failure", () => {
    const { passed, failed, errors, failures } = parsePytest(OUTPUT);

    expect({ passed, failed, errors }).toEqual({ passed: 1, failed: 4, errors: 2 });
    expect(failures.map(({ test, error }) => `${test}: ${error}`)).toEqual([
      "test_a.py::test_fixture (error at setup): RuntimeError: no database",
      "test_a.py::test_teardown (error at teardown): assert 1 == 2",
      "test_a.py::test_param[two words]: AssertionError: wrong total",
      "test_a.py::test_chain: ValueError: no config - key missing",
      "test_a.py::test_syntax: SyntaxError: invalid syntax",
      "test_a.py::TestGroup::test_diff: AssertionError: assert {'a': 1, 'b': [1, 2, 3]} == {'a': 1, 'b': [1, 2, 4]}",
    ]);
    expect(failures[3]!.traceback).toBe([
      "test_a.py:26: in load",
      "    raise ValueError(\"no config - key missing\") from e",
      "E   ValueError: no config - key missing",
    ].join("\n"));
  });

  it("lists a file that can't be imported", () => {
    const { failures } = parsePytest(`
==================================== ERRORS ====================================
__________________________ ERROR collecting test_b.py __________________________
ImportError while importing test module '/work/test_b.py'.
Hint: make sure your test modules/packages have valid Python names.
Traceback:
test_b.py:1: in <module>
    import not_there
E   ModuleNotFoundError: No module named 'not_there'
=========================== short test summary info ============================
ERROR test_b.py
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
1 error in 0.04s
`);

    expect(failures).toEqual([{
      test: "test_b.py (error collecting)",
      error: "ModuleNotFoundError: No module named 'not_there'",
      traceback: "test_b.py:1: in <module>\n    import not_there\nE   ModuleNotFoundError: No module named 'not_there'",
    }]);
  });

  it("works with only the reports or only the summary", () => {
    const [reports, summary] = OUTPUT.split(/^=+ short test summary info =+$/m) as [string, string];

    expect(parsePytest(reports).failures.map(({ test }) => test)).toEqual([
      "test_fixture (error at setup)", "test_teardown (error at teardown)",
      "test_param[two words]", "test_chain", "test_syntax", "TestGroup.test_diff",
    ]);
    expect(parsePytest(`= short test summary info =\n${summary}`).failures[3]).toEqual({
      test: "test_a.py::test_chain", error: "ValueError: no config - key missing",
    });
  });

  it("takes no failures from what a test prints", () => {
    expect(parsePytest("FAILED to connect\nERROR in the log\n1 passed in 0.01s\n").failures).toEqual([]);
  });
});
