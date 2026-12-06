import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { runAgentLoop } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import { ToolRegistry } from "../tools/registry.js";
import { testRunnerTool } from "../tools/test-runner.js";
import { executeBufferedCommand } from "../utils/sandbox.js";
import { NEEDS_VERIFY_PROMPT, VERIFY_FAILED_PROMPT, TESTS_FAILED_PREFIX } from "../agent/internal-prompts.js";
import type { StreamEvent, LLMProvider } from "../providers/types.js";
import type { ToolResult } from "../tools/types.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
function hookOutput(stdout: string, err: Error | null = null, stderr = "") {
  vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
    (args.at(-1) as (err: Error | null, stdout: string, stderr: string) => void)(err, stdout, stderr);
    return {} as ReturnType<typeof execFile>;
  });
}
vi.mock("../utils/sandbox.js", async original => ({
  ...await original<typeof import("../utils/sandbox.js")>(),
  executeBufferedCommand: vi.fn(),
}));
function childOutput(stdout: string, err: Error | null = null, stderr = "", timedOut = false) {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const exitCode = err ? (typeof code === "number" ? code : null) : 0;
  vi.mocked(executeBufferedCommand).mockImplementation((_file, _args, _options, callback) => {
    callback(err, stdout, stderr, { exitCode, timedOut });
  });
}
const ok: ToolResult = { output: "ok", isError: false };
const passing: ToolResult = { ...ok, verification: { status: "passed", passed: 2, failed: 0, errors: 0, exitCode: 0 } };
const inconclusive: ToolResult = { ...ok, verification: { status: "inconclusive", passed: 0, failed: 0, errors: 0, exitCode: 0 } };
const failing: ToolResult = { output: "failed", isError: true, verification: { status: "failed", passed: 0, failed: 1, errors: 0, exitCode: 1 } };
type Call = { name: string; result?: ToolResult; input?: Record<string, unknown>; builtin?: boolean };
const edit = (result = ok): Call => ({ name: "edit_file", result });
const check = (result = passing): Call => ({ name: "run_tests", result });
const shell = (isError = false): Call => ({ name: "run_command", input: { command: "pnpm test" }, result: { output: "shell", isError } });
async function scenario(batches: Call[][], permissionMode: "auto-accept" | "deny-writes" = "auto-accept", hooks?: { afterEdit?: string; afterShell?: string }) {
  const tools = new ToolRegistry();
  const queues = new Map<string, Call[]>();
  for (const call of batches.flat()) {
    const queue = queues.get(call.name) ?? [];
    queue.push(call);
    queues.set(call.name, queue);
    tools.register({ schema: { name: call.name, description: "mock", inputSchema: { type: "object", properties: {} } }, execute: vi.fn(async (input) => {
      const next = queues.get(call.name)!.shift()!;
      return next.builtin ? testRunnerTool.execute(input) : { ...next.result! };
    }) });
  }
  const streams: StreamEvent[][] = batches.map((calls, batch) => [
    ...calls.flatMap((call, index): StreamEvent[] => [
      { type: "tool_call_start", toolCallId: `${batch}-${index}`, toolName: call.name },
      { type: "tool_call_delta", toolCallId: `${batch}-${index}`, argsJson: JSON.stringify(call.input ?? {}) },
    ]), { type: "message_end", stopReason: "tool_use" },
  ]);
  const stream = vi.fn(() => (async function* () {
    for (const event of streams.shift() ?? [{ type: "message_end", stopReason: "end_turn" } as StreamEvent]) yield event;
  })());
  const provider: LLMProvider = { name: "mock", stream };
  const conversation = new ConversationState();
  conversation.addUserMessage("Fix the bug");
  const events = [];
  for await (const event of runAgentLoop({ provider, conversation, toolRegistry: tools, model: "mock", permissionMode, hooks, iterationsBudget: {remaining: 50, total: 50} })) events.push(event);
  const prompts = conversation.getMessages().filter((m) => m.internal).flatMap((m) => m.content.map((b) => b.text ?? ""));
  return { requests: stream.mock.calls.length, prompts, events, tools };
}
beforeEach(() => vi.resetAllMocks());

describe("structured verification loop", () => {
  it("finishes edit + passing run_tests in 3 requests, not 5", async () => {
    const result = await scenario([[edit()], [check()]]);
    expect(result.requests).toBe(3);
    expect(result.prompts).toEqual([]);
  });
  it.each([ok, inconclusive, { output: "Passed: 10 | Failed: 0", isError: false }])("does not credit missing/inconclusive metadata or output text", async (result) => {
    expect((await scenario([[edit()], [check(result)]])).requests).toBe(5);
  });
  it.each([shell(), check()])("failed tests invalidate prior verification", async (prior) => {
    const result = await scenario([[edit()], [prior], [check(failing)]]);
    expect(result.prompts.filter((p) => p === VERIFY_FAILED_PROMPT)).toHaveLength(2);
    expect(result.prompts.some((p) => p.startsWith(TESTS_FAILED_PREFIX))).toBe(true);
  });
  it("inconclusive tests do not overwrite failed state", async () => {
    const result = await scenario([[edit()], [check(failing)], [check(inconclusive)]]);
    expect(result.prompts.filter((p) => p === VERIFY_FAILED_PROMPT)).toHaveLength(2);
  });
  it.each([true, false])("parallel edits cannot be verified in either order (%s)", async (editFirst) => {
    for (const verification of [check(), shell()]) {
      const batch = editFirst ? [edit(), verification] : [verification, edit()];
      expect((await scenario([batch])).prompts).toEqual([NEEDS_VERIFY_PROMPT, NEEDS_VERIFY_PROMPT]);
    }
  });
  it.each([true, false])("failure wins across checks in either order (%s)", async (failureFirst) => {
    for (const [failure, success] of [[shell(true), check()], [check(failing), shell()], [check(failing), check()], [shell(true), shell()]]) {
      const batch = failureFirst ? [failure!, success!] : [success!, failure!];
      const result = await scenario([[edit()], batch]);
      expect(result.prompts.filter((p) => p === VERIFY_FAILED_PROMPT)).toHaveLength(2);
    }
  });
  it("later passing batch can reverify", async () => {
    const result = await scenario([[edit()], [check(failing), shell()], [check()]]);
    expect(result.requests).toBe(4);
    expect(result.prompts).not.toContain(VERIFY_FAILED_PROMPT);
  });
  it("new edits invalidate prior verification", async () => {
    expect((await scenario([[edit()], [check()], [edit()]])).prompts).toEqual([NEEDS_VERIFY_PROMPT, NEEDS_VERIFY_PROMPT]);
  });
  it("failed edits alone do not trigger verification or invalidate old success", async () => {
    const failedEdit = edit({ output: "not found", isError: true });
    expect((await scenario([[failedEdit]])).requests).toBe(2);
    expect((await scenario([[edit()], [shell()], [failedEdit]])).requests).toBe(4);
    expect((await scenario([[failedEdit, check()]])).requests).toBe(2);
  });
  it("preserves shell verification and read-only behavior", async () => {
    expect((await scenario([[edit()], [shell()]])).requests).toBe(3);
    expect((await scenario([[{ name: "read_file", result: ok }]])).requests).toBe(2);
  });
  it("does not change permission behavior", async () => {
    const result = await scenario([[edit()], [check()]], "deny-writes");
    expect(result.requests).toBe(3);
    expect(result.events.some((e) => e.type === "tool_result" && e.isError)).toBe(true);
  });
  it("preserves hooks without letting hook output verify an edit", async () => {
    hookOutput("hook ok");
    const result = await scenario([[edit()], [shell()]], "auto-accept", { afterEdit: "echo edit", afterShell: "echo shell" });
    expect(result.requests).toBe(3);
    const outputs = result.events.filter((e) => e.type === "tool_result").map((e) => e.output);
    expect(outputs.every((output) => output.includes("[Hook output]: hook ok"))).toBe(true);
    expect(execFile).toHaveBeenCalledTimes(2);
    expect((await scenario([[edit()]], "auto-accept", { afterEdit: "echo edit" })).requests).toBe(4);
  });
  it("write_file follows the same edit invalidation rules", async () => {
    const write: Call = { name: "write_file", result: ok };
    expect((await scenario([[write], [check()]])).requests).toBe(3);
    expect((await scenario([[check(), write]])).prompts).toEqual([NEEDS_VERIFY_PROMPT, NEEDS_VERIFY_PROMPT]);
  });
  it("keeps test-repair attempts capped at three", async () => {
    const result = await scenario([[edit()], ...Array.from({ length: 4 }, () => [check(failing)])]);
    expect(result.prompts.filter((p) => p.startsWith(TESTS_FAILED_PREFIX))).toHaveLength(3);
    expect(result.prompts.filter((p) => p === VERIFY_FAILED_PROMPT)).toHaveLength(2);
  });
  it("does not inject code-repair guidance for an unavailable pytest runner", async () => {
    childOutput("", Object.assign(new Error("python failed"), { code: 1 }), "/usr/local/bin/python: No module named pytest\n");
    const result = await scenario([[edit()], [{ name: "run_tests", builtin: true, input: { framework: "pytest" } }]]);
    expect(result.prompts.some(prompt => prompt.startsWith(TESTS_FAILED_PREFIX))).toBe(false);
    expect(result.prompts.filter(prompt => prompt === VERIFY_FAILED_PROMPT)).toHaveLength(2);
    expect(result.events.some(event => event.type === "tool_result" && event.isError)).toBe(true);
  });

  it("does not reset or consume code-repair attempts on unavailable-runner results", async () => {
    const unavailable: ToolResult = { ...failing, verification: { status: "failed", failureKind: "runner_unavailable", passed: 0, failed: 0, errors: 0, exitCode: 1 } };
    const result = await scenario([[edit()], [check(failing)], [check(unavailable)], [check(failing)], [check(failing)], [check(failing)]]);
    expect(result.prompts.filter(prompt => prompt.startsWith(TESTS_FAILED_PREFIX)).map(prompt => prompt.slice(0, 27)))
      .toEqual([1, 2, 3].map(attempt => `${TESTS_FAILED_PREFIX}${attempt}/3). `.slice(0, 27)));
  });

  it("retains repair guidance for genuine failures batched with an unavailable runner", async () => {
    const unavailable: ToolResult = { ...failing, verification: { status: "failed", failureKind: "runner_unavailable", passed: 0, failed: 0, errors: 0, exitCode: 1 } };
    const result = await scenario([[edit()], [check(unavailable), check(failing)]]);
    expect(result.prompts.filter(prompt => prompt.startsWith(TESTS_FAILED_PREFIX))).toHaveLength(1);
  });

  it("integrates real built-in metadata into loop", async () => {
    childOutput(" Tests  2 passed (2)\n");
    const result = await scenario([[edit()], [{ name: "run_tests", builtin: true, input: { framework: "vitest" } }]]);
    expect(result.requests).toBe(3);
    expect(result.prompts).toEqual([]);
  });
});

describe("built-in test runner", () => {
  it("forwards the turn cancellation signal to the test subprocess", async () => {
    childOutput(" Tests  2 passed (2)");
    const controller = new AbortController();
    await testRunnerTool.execute({ framework: "vitest" }, { signal: controller.signal });
    expect(executeBufferedCommand).toHaveBeenCalledWith("npx", expect.any(Array), expect.any(Object), expect.any(Function), controller.signal);
  });
  it("does not credit pytest warning text when the actual summary is skipped-only", async () => {
    childOutput("s [100%]\n================ warnings summary ================\ntest_value.py:3: UserWarning: previously 2 passed\n  warnings.warn('previously 2 passed')\n1 skipped, 1 warning in 0.01s\n");
    const result = await testRunnerTool.execute({ framework: "pytest" });
    expect(result.isError).toBe(false);
    expect(result.verification).toMatchObject({ status: "inconclusive", passed: 0, exitCode: 0 });
  });
  it.each([
    "2 passed, 1 warning in 0.03s",
    "================ 2 passed in 0.03s ================",
    "2 passed in 61.23s (0:01:01)",
  ])("recognizes pytest summary %s", async (summary) => {
    childOutput(summary);
    const result = await testRunnerTool.execute({ framework: "pytest" });
    expect(result.verification).toMatchObject({ status: "passed", passed: 2 });
  });
  it("reports pytest's skipped count without counting skips as passes", async () => {
    childOutput("..sss [100%]\n2 passed, 3 skipped in 0.04s\n");
    const result = await testRunnerTool.execute({ framework: "pytest" });
    expect(result.output).toContain("Passed: 2 | Failed: 0 | Skipped: 3");
    expect(result.verification).toMatchObject({ status: "passed", passed: 2, failed: 0, errors: 0 });
  });
  it("reports the skipped count of a skipped-only pytest run, which stays inconclusive", async () => {
    childOutput("ssss [100%]\n================ 4 skipped in 0.02s ================\n");
    const result = await testRunnerTool.execute({ framework: "pytest" });
    expect(result.output).toContain("Skipped: 4");
    expect(result.verification).toMatchObject({ status: "inconclusive", passed: 0 });
  });
  it("leaves the skipped count out when pytest skipped nothing", async () => {
    childOutput("2 passed in 0.1s");
    const result = await testRunnerTool.execute({ framework: "pytest" });
    expect(result.output).not.toContain("Skipped");
  });
  it("takes the skipped count only from pytest's final summary, not captured logs", async () => {
    childOutput("..F [100%]\n---- Captured log call ----\nINFO run: 9 skipped in 0.5s\nFAILED test_x.py::test_a - assert 0\n1 failed, 2 passed in 0.2s\n", Object.assign(new Error("failed"), { code: 1 }));
    const result = await testRunnerTool.execute({ framework: "pytest" });
    expect(result.output).toContain("Passed: 2 | Failed: 1");
    expect(result.output).not.toContain("Skipped:");
  });
  it("does not change how other frameworks report skips", async () => {
    childOutput(" Tests  2 passed | 1 skipped (3)");
    const result = await testRunnerTool.execute({ framework: "vitest" });
    expect(result.output).not.toContain("Skipped:");
    expect(result.verification).toMatchObject({ status: "passed", passed: 2 });
  });
  it("does not interpret FAIL inside a passing test title as a failure", async () => {
    childOutput(" ✓ example.test.ts > returns FAIL for invalid input\n Tests  1 passed (1)\n");
    const result = await testRunnerTool.execute({ framework: "vitest" });
    expect(result.isError).toBe(false);
    expect(result.verification?.status).toBe("passed");
    expect(result.output).not.toContain("Failures:");
  });
  it("includes failing Go subtest names in results", async () => {
    childOutput(`=== RUN   TestFoo
=== RUN   TestFoo/Subtest1
=== RUN   TestFoo/Subtest2
    main_test.go:7: boom
=== RUN   TestFoo/Subtest3
    main_test.go:8: kaboom
--- FAIL: TestFoo (0.00s)
    --- PASS: TestFoo/Subtest1 (0.00s)
    --- FAIL: TestFoo/Subtest2 (0.00s)
    --- FAIL: TestFoo/Subtest3 (0.00s)
FAIL
FAIL\tgotest\t0.026s
FAIL`);
    const result = await testRunnerTool.execute({ framework: "go" });
    expect(result.isError).toBe(true);
    // Totals stay top-level (#984): the parent is 1 failed, indented subtests
    // are listed by name but must not inflate the counters.
    expect(result.verification).toMatchObject({ status: "failed", passed: 0, failed: 1 });
    expect(result.output).toContain("TestFoo/Subtest2");
    expect(result.output).toContain("TestFoo/Subtest3");
    expect(result.output).toContain("TestFoo");
    // Each subtest keeps its own diagnostic: Subtest2 logged `boom`,
    // Subtest3 logged `kaboom` — a sibling's error must not leak over.
    expect(result.output).toMatch(/TestFoo\/Subtest2[\s\S]{0,60}?boom/);
    expect(result.output).toMatch(/TestFoo\/Subtest3[\s\S]{0,60}?kaboom/);
    expect(result.output).not.toMatch(/TestFoo\/Subtest2[\s\S]{0,60}?kaboom/);
  });
  it.each([
    ["vitest", " Test Files  9 passed (9)\n Tests  2 passed (2)", 2],
    ["jest", "Test Suites: 9 passed, 9 total\nTests: 2 passed, 2 total", 2],
    ["pytest", "2 passed in 0.1s", 2],
    ["go", "--- PASS: TestThing (0.00s)\nPASS\nok pkg", 1],
    ["cargo", "test result: ok. 2 passed; 0 failed\ntest result: ok. 3 passed; 0 failed", 5],
  ])("credits actual positive passing tests for %s", async (framework, output, passed) => {
    childOutput(String(output));
    const result = await testRunnerTool.execute({ framework });
    expect(result.isError).toBe(false);
    expect(result.verification).toMatchObject({ status: "passed", passed, exitCode: 0 });
    expect(result.output).toContain(`Passed: ${passed}`);
  });
  it.each(["", "No tests found", " Test Files  1 passed (1)", "Tests: 0 passed, 0 total", "unrecognized output"])("does not verify zero/unparsed output: %s", async (output) => {
    childOutput(output);
    const result = await testRunnerTool.execute({ framework: "vitest" });
    expect(result.isError).toBe(false);
    expect(result.verification).toMatchObject({ status: "inconclusive", passed: 0 });
    if (output) expect(result.output).toContain(output);
  });
  it.each([
    Object.assign(new Error("command failed"), { code: 2 }),
    Object.assign(new Error("spawn npx ENOENT"), { code: "ENOENT" }),
    Object.assign(new Error("signal terminated"), { signal: "SIGINT" }),
  ])("reports process failures despite passing stdout: %s", async (err) => {
    childOutput(" Tests  2 passed (2)", err, "raw diagnostic");
    const result = await testRunnerTool.execute({ framework: "vitest" });
    expect(result.isError).toBe(true);
    expect(result.verification?.status).toBe("failed");
    expect(result.output).toContain(err.message);
    expect(result.output).toContain("raw diagnostic");
  });
  it("reports a timeout despite passing stdout", async () => {
    childOutput(" Tests  2 passed (2)", new Error("Command timed out"), "raw diagnostic", true);
    const result = await testRunnerTool.execute({ framework: "vitest", timeout_ms: 123 });
    expect(result.isError).toBe(true);
    expect(result.verification).toMatchObject({ status: "failed", passed: 2, exitCode: null });
    expect(result.output).toContain("timed out after 123 ms");
    expect(result.output).toContain("raw diagnostic");
  });
  it.each([
    ["pytest", Object.assign(new Error("python failed"), { code: 1 }), "/usr/local/bin/python: No module named pytest\n"],
    ["pytest", Object.assign(new Error("python failed"), { code: 1 }), "python: No module named 'pytest'\n"],
    ["go", Object.assign(new Error("spawn go ENOENT"), { code: "ENOENT" }), ""],
  ])("classifies unambiguous runner startup failures: %s", async (framework, error, stderr) => {
    childOutput("", error as Error, String(stderr));
    const result = await testRunnerTool.execute({ framework });
    expect(result.isError).toBe(true);
    expect(result.verification).toMatchObject({ status: "failed", failureKind: "runner_unavailable", passed: 0, failed: 0 });
    expect(result.output).toContain("Test runner could not start");
    expect(result.output).toContain("report the blocker");
  });

  it.each([
    ["pytest", "", "ModuleNotFoundError: No module named 'project_module'"],
    ["pytest", "", "E   ModuleNotFoundError: No module named 'pytest'"],
    ["pytest", "1 failed in 0.1s", "python: No module named pytest"],
    ["vitest", "", "npx: network request failed"],
  ])("does not misclassify ambiguous or actual failures: %s", async (framework, stdout, stderr) => {
    childOutput(stdout, Object.assign(new Error("command failed"), { code: 1 }), stderr);
    const result = await testRunnerTool.execute({ framework });
    expect(result.verification?.status).toBe("failed");
    expect(result.verification).not.toHaveProperty("failureKind");
  });

  it("handles synchronous startup exceptions", async () => {
    vi.mocked(executeBufferedCommand).mockImplementation(() => { throw new Error("startup exception"); });
    const result = await testRunnerTool.execute({ framework: "vitest" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("startup exception");
    expect(result.verification?.status).toBe("failed");
  });
  it("keeps recognized failures and counts", async () => {
    childOutput(" Tests  1 failed | 2 passed (3)\n × example\n AssertionError: expected true");
    const result = await testRunnerTool.execute({ framework: "vitest" });
    expect(result.isError).toBe(true);
    expect(result.verification).toMatchObject({ status: "failed", passed: 2, failed: 1 });
    expect(result.output).toContain("example");
    expect(result.output).toContain("AssertionError");
  });
  it("does not drop failures in later cargo suites", async () => {
    childOutput("test result: ok. 2 passed; 0 failed\ntest result: FAILED. 0 passed; 1 failed");
    const result = await testRunnerTool.execute({ framework: "cargo" });
    expect(result.isError).toBe(true);
    expect(result.verification).toMatchObject({ status: "failed", passed: 2, failed: 1 });
  });
});
