import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { PassThrough } from "node:stream";
import { promises as fs } from "node:fs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorkflowsCli } from "../cli/workflows-cli.js";
import * as config from "../config/config.js";
import * as definitions from "../workflows/definition.js";
import { consentEnvNames, parseEnvSelection, promptWorkflowConsent, type ConsentRequest } from "../workflows/consent-prompt.js";
import { buildConsent } from "../workflows/grant.js";
import { createRun } from "../workflows/runtime.js";
import { listRuns } from "../workflows/background.js";
import * as background from "../workflows/background.js";
import { jobRequestId, WorkflowStore } from "../workflows/store.js";
import { def, FakeCoordinator, registry, tempStore, testConfig } from "./helpers/workflow-fixtures.js";

let root: string, store: WorkflowStore, cleanup: () => Promise<void>;
beforeEach(async () => { ({ root, store, cleanup } = await tempStore()); });
afterEach(async () => { vi.restoreAllMocks(); await cleanup(); });

const definition = def([{ id: "a", type: "job", command: "echo hi" }]);

/** Collects writes; `isTTY` is configurable per test. */
function sink(isTTY: boolean): PassThrough & { isTTY: boolean; text: () => string } {
  const stream = new PassThrough() as PassThrough & { isTTY: boolean; text: () => string };
  let text = "";
  stream.on("data", chunk => { text += String(chunk); });
  stream.isTTY = isTTY;
  stream.text = () => text;
  return stream;
}

function captureStderr(): () => string {
  let text = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { text += String(chunk); return true; });
  return () => text;
}

describe("workflow subcommand help", () => {
  const commands = ["catalog", "validate", "run", "list", "status", "inbox", "approve", "deny", "resume", "cancel"];
  it.each(commands.flatMap(command => ["--help", "-h"].map(flag => [command, flag])))
    ("shows usage for %s %s before reading config", async (command, flag) => {
      const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const options = { get config(): never { throw new Error("config accessed"); } };
      expect(await runWorkflowsCli([command!, flag!], options)).toBe(0);
      expect(output).toHaveBeenCalledWith(expect.stringContaining("agav workflows status <run-id>"));
    });
  it.each([
    ["unknown", "--help"],
    ["status", "1234", "--help"],
    ["run", "demo", "--input", '{"message":"--help"}'],
  ])("keeps gating for non-immediate help: %j", async (...argv) => {
    const stderr = sink(false);
    expect(await runWorkflowsCli(argv, { config: testConfig({ workflowsEnabled: false }), stderr })).toBe(1);
    expect(stderr.text()).toContain("Workflows require");
  });
  it("passes help text inside an input payload to run argument parsing", async () => {
    const stderr = sink(false);
    const stdin = Object.assign(new PassThrough(), { isTTY: false });
    expect(await runWorkflowsCli(["run", "demo", "--input", '{"message":"--help"}'], {
      config: testConfig(), stdin, stderr,
    })).toBe(1);
    expect(stderr.text()).toContain("workflow run requires interactive consent");
  });
  it("still rejects an unknown command when workflows are enabled", async () => {
    const stderr = sink(false);
    expect(await runWorkflowsCli(["unknown", "--help"], { config: testConfig(), stderr })).toBe(1);
    expect(stderr.text()).toContain("Unsupported workflow command: unknown");
  });
});

describe("agav workflows run", () => {
  it("refuses without a TTY (exit 1) and never creates a run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agav-wf-cli-"));
    try {
      const file = join(dir, "wf.json");
      await writeFile(file, JSON.stringify(definition));
      const stderr = captureStderr();
      const stdin = Object.assign(new PassThrough(), { isTTY: false });
      const coordinator = new FakeCoordinator();
      const code = await runWorkflowsCli(["run", file], { config: testConfig(), store, stdin, stdout: sink(false), getCoordinator: async () => coordinator, cliPath: "/x/cli.js" });
      expect(code).toBe(1);
      expect(stderr()).toContain("workflow run requires interactive consent");
      expect(await store.listIds()).toEqual([]);
      expect(coordinator.starts).toHaveLength(0);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("refuses when only stdin is a TTY", async () => {
    const stderr = captureStderr();
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const code = await runWorkflowsCli(["run", "missing.json"], { config: testConfig(), store, stdin, stdout: sink(false), getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" });
    expect(code).toBe(1);
    expect(stderr()).toContain("workflow run requires interactive consent");
  });

  it("with consent, creates a background run whose consent records only the selected env names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agav-wf-cli-"));
    // The launch boundary requires the selected name in the launching process (what the coordinator resolves it from).
    const priorBbb = process.env.BBB;
    process.env.BBB = "secret-b";
    try {
      await mkdir(join(dir, "w"), { recursive: true });
      const file = join(dir, "w", "wf.json");
      await writeFile(file, JSON.stringify(definition));
      const stdin = Object.assign(new PassThrough(), { isTTY: true });
      const stdout = sink(true);
      stdin.end("2\ny\n");
      const coordinator = new FakeCoordinator();
      const code = await runWorkflowsCli(["run", file], { config: testConfig({ permissionMode: "ask", maxConcurrentWorkflowRuns: 2 }), store, stdin, stdout, env: { AAA: "secret-a", BBB: "secret-b", "bad-name": "x" }, getCoordinator: async () => coordinator, cliPath: "/x/cli.js" });
      expect(code).toBe(0);
      const [id] = await store.listIds();
      const run = await store.read(id!, registry);
      expect(run.host).toBe("background");
      expect(run.consent?.envNames).toEqual(["BBB"]);
      expect(run.consent?.capabilities.jobCommands).toEqual(["echo hi"]);
      expect(JSON.stringify(run)).not.toContain("secret-b");
      expect(coordinator.starts).toHaveLength(1);
      expect(coordinator.starts[0]!.envInherit).toEqual(["BBB"]);
      expect(stdout.text()).toContain("echo hi");
      expect(stdout.text()).toMatch(new RegExp(`Workflow run ${id} \\(test\\) started`));
      expect(stdout.text()).toContain(`agav workflows cancel ${id!.slice(0, 8)}`);
    } finally { if (priorBbb === undefined) delete process.env.BBB; else process.env.BBB = priorBbb; await rm(dir, { recursive: true, force: true }); }
  });
});

describe("agav workflows run --json", () => {
  let dir: string, file: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agav-wf-json-"));
    file = join(dir, "wf.json");
    await writeFile(file, JSON.stringify(definition));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it.each([false, true])("keeps stdout parseable with stdout.isTTY=%s", async isTTY => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const stdout = sink(isTTY), stderr = sink(true);
    const coordinator = new FakeCoordinator();
    stdin.end("y\n");
    const code = await runWorkflowsCli(["run", file, "--json"], {
      config: testConfig(), store, stdin, stdout, stderr, env: {},
      getCoordinator: async () => coordinator, cliPath: "/x/cli.js",
    });
    expect(code).toBe(0);
    const [id] = await store.listIds();
    expect(JSON.parse(stdout.text())).toMatchObject({ status: "started", run: { id } });
    expect(stderr.text()).toContain("$ echo hi");
    expect(stderr.text()).toContain("Approve this background run? [y/N]: ");
    expect(coordinator.starts).toHaveLength(1);
  });

  it.each([
    [true, "passed", 0], [true, "failed", 1], [true, "waiting_approval", 0], [true, "interrupted", 1],
    [false, "passed", 0], [false, "failed", 1], [false, "waiting_approval", 0], [false, "interrupted", 1],
  ] as const)("preserves --wait output and exit codes (json=%s, status=%s)", async (asJson, status, exitCode) => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const stdout = sink(!asJson), stderr = sink(true);
    stdin.end("y\n");
    vi.spyOn(background, "reconcileQuietly").mockImplementation(async (_store, id) => {
      await store.lock(id!, async () => {
        const run = await store.read(id!, registry);
        run.status = status;
        run.nodes[0]!.status = status === "passed" ? "passed" : "failed";
        run.nodes[0]!.job = { requestId: jobRequestId(run.id, "a") };
        run.nodes[0]!.error = "test progress detail";
        await store.save(run);
      });
    });
    const code = await runWorkflowsCli(["run", file, "--wait", ...(asJson ? ["--json"] : [])], {
      config: testConfig(), store, stdin, stdout, stderr, env: {}, pollIntervalMs: 1,
      getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js",
    });
    expect(code).toBe(exitCode);
    const [id] = await store.listIds();
    if (asJson) {
      expect(JSON.parse(stdout.text())).toMatchObject({ status: "started", run: { id, status: "queued" } });
    } else {
      expect(stdout.text()).toContain("Approve this background run? [y/N]: ");
      expect(stdout.text()).toContain(`Workflow run ${id} (test) started`);
      expect(stderr.text()).toBe("");
    }
    const progress = asJson ? stderr.text() : stdout.text();
    expect(progress).toContain("test progress detail");
    expect(progress).toContain(status);
    if (status === "waiting_approval") expect(progress).toContain("Waiting for approval:");
    if (status === "interrupted") expect(progress).toContain("Run is interrupted and was not relaunched:");
  });

  it("sends --wait detach guidance to stderr", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const stdout = sink(false), stderr = sink(true);
    stdin.end("y\n");
    const listenerCount = process.listenerCount("SIGINT");
    let detachTimer: ReturnType<typeof setTimeout> | undefined;
    stdout.once("data", () => {
      detachTimer = setTimeout(() => { process.emit("SIGINT"); }, 0);
    });
    try {
      const code = await runWorkflowsCli(["run", file, "--json", "--wait"], {
        config: testConfig(), store, stdin, stdout, stderr, env: {}, pollIntervalMs: 100,
        getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js",
      });
      expect(code).toBe(0);
      const [id] = await store.listIds();
      expect(JSON.parse(stdout.text())).toMatchObject({ status: "started", run: { id } });
      expect(stderr.text()).toContain(`Detached; workflow run ${id} continues in the background.`);
      expect(process.listenerCount("SIGINT")).toBe(listenerCount);
    } finally { clearTimeout(detachTimer); }
  });

  it.each(["n\n", "", "yes please\n"])("creates no run without explicit approval (%j)", async answer => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const stdout = sink(true), stderr = sink(true);
    const coordinator = new FakeCoordinator();
    stdin.end(answer);
    const code = await runWorkflowsCli(["run", file, "--json"], {
      config: testConfig(), store, stdin, stdout, stderr, env: {},
      getCoordinator: async () => coordinator, cliPath: "/x/cli.js",
    });
    expect(code).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("Workflow run not approved.\n");
    expect(await store.listIds()).toEqual([]);
    expect(coordinator.starts).toHaveLength(0);
  });

  it.each([[false, true], [true, false], [false, false]])(
    "requires interactive stdin=%s and stderr=%s even with auto-accept",
    async (inputTTY, promptTTY) => {
      const stdin = Object.assign(new PassThrough(), { isTTY: inputTTY });
      const stdout = sink(true), stderr = sink(promptTTY);
      const coordinator = new FakeCoordinator();
      stdin.end("y\n");
      const code = await runWorkflowsCli(["run", file, "--json"], {
        config: testConfig(), store, stdin, stdout, stderr, env: {},
        getCoordinator: async () => coordinator, cliPath: "/x/cli.js",
      });
      expect(code).toBe(1);
      expect(stdout.text()).toBe("");
      expect(stderr.text()).toContain("workflow run requires interactive consent");
      expect(await store.listIds()).toEqual([]);
      expect(coordinator.starts).toHaveLength(0);
    },
  );
});

describe("promptWorkflowConsent", () => {
  const request: ConsentRequest = { workflowName: "wf", cwd: "/work", permissionMode: "ask", capabilities: { tools: ["write_file"], jobCommands: ["npm test"] }, envNames: ["HOME", "OPENAI_API_KEY", "PATH"] };

  it("returns only the selected names, never values", async () => {
    const input = new PassThrough(); const output = sink(true);
    input.end("1,3\ny\n");
    const names = await promptWorkflowConsent(request, input, output);
    expect(names).toEqual(["HOME", "PATH"]);
    expect(output.text()).toContain("write_file");
    expect(output.text()).toContain("$ npm test");
    expect(output.text()).toContain("Permission mode: ask");
  });

  it("re-asks after an invalid selection and denies on anything but y", async () => {
    const input = new PassThrough(); const output = sink(true);
    input.end("9\nall\nn\n");
    expect(await promptWorkflowConsent(request, input, output)).toBeUndefined();
    expect(output.text()).toContain("out of range");
  });

  it("denies on end of input", async () => {
    const input = new PassThrough();
    input.end("");
    expect(await promptWorkflowConsent(request, input, sink(true))).toBeUndefined();
  });
});

describe("parseEnvSelection", () => {
  const names = ["A", "B", "C", "D"];
  it("parses all, none and empty", () => {
    expect(parseEnvSelection("all", names)).toEqual(names);
    expect(parseEnvSelection(" NONE ", names)).toEqual([]);
    expect(parseEnvSelection("", names)).toEqual([]);
  });
  it("parses numbers, commas and ranges into ordered unique names", () => {
    expect(parseEnvSelection("3 1,1", names)).toEqual(["A", "C"]);
    expect(parseEnvSelection("2-4", names)).toEqual(["B", "C", "D"]);
  });
  it("rejects invalid or out-of-range input", () => {
    expect(() => parseEnvSelection("0", names)).toThrow(/out of range/);
    expect(() => parseEnvSelection("5", names)).toThrow(/out of range/);
    expect(() => parseEnvSelection("a", names)).toThrow(/Invalid selection/);
  });
  it("consentEnvNames keeps only valid names, sorted", () => {
    expect(consentEnvNames({ Z: "1", A: "2", "x-y": "3" })).toEqual(["A", "Z"]);
  });
});

describe("agav workflows catalog", () => {
  beforeEach(() => {
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.spyOn(config, "getAgavDir").mockReturnValue(join(root, "home", ".agav"));
  });

  it.each([{ workflowsEnabled: false }, { backgroundJobsEnabled: false }])("requires both flags: %j", async overrides => {
    const stdout = sink(false), stderr = sink(false);
    expect(await runWorkflowsCli(["catalog", "--json"], { config: testConfig(overrides), stdout, stderr })).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("Workflows require");
  });

  it("lists effective definitions without loading them or reconciling runs", async () => {
    const project = join(root, ".agav", "workflows"), user = join(root, "home", ".agav", "workflows");
    await mkdir(project, { recursive: true });
    await mkdir(user, { recursive: true });
    await writeFile(join(user, "deploy.json"), JSON.stringify(definition));
    await writeFile(join(project, "deploy.yaml"), "not a valid workflow");
    await writeFile(join(user, "review-pr.json"), JSON.stringify(definition));
    const getCoordinator = vi.fn(async () => new FakeCoordinator());
    const reconcile = vi.spyOn(background, "reconcileQuietly");
    const load = vi.spyOn(definitions, "loadDefinition");
    const options = { config: testConfig(), store, getCoordinator };

    const text = sink(false);
    expect(await runWorkflowsCli(["catalog"], { ...options, stdout: text })).toBe(0);
    expect(text.text().trim().split("\n")).toEqual([
      `deploy     project  ${join(project, "deploy.yaml")}`,
      `review-pr  user     ${join(user, "review-pr.json")}`,
    ]);
    const json = sink(false);
    expect(await runWorkflowsCli(["catalog", "--json"], { ...options, stdout: json })).toBe(0);
    expect(JSON.parse(json.text())).toEqual([
      { name: "deploy", origin: "project", path: join(project, "deploy.yaml") },
      { name: "review-pr", origin: "user", path: join(user, "review-pr.json") },
    ]);
    expect(getCoordinator).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(await store.listIds()).toEqual([]);
  });

  it.each([
    ["project", "EACCES", "user"],
    ["user", "EIO", "project"],
  ] as const)("warns about an unreadable %s directory without dropping readable definitions", async (blocked, code, origin) => {
    const dirs = { project: join(root, ".agav", "workflows"), user: join(root, "home", ".agav", "workflows") };
    const path = join(dirs[origin], "deploy.json");
    await mkdir(dirs[origin], { recursive: true });
    await writeFile(path, JSON.stringify(definition));
    const readdir = fs.readdir;
    const error = Object.assign(new Error("directory read failed"), { code });
    vi.spyOn(fs, "readdir").mockImplementation((...args) =>
      args[0] === dirs[blocked] ? Promise.reject(error) : readdir(...args));

    const stdout = sink(false), stderr = sink(false);
    expect(await runWorkflowsCli(["catalog", "--json"], { config: testConfig(), stdout, stderr })).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual([{ name: "deploy", origin, path }]);
    expect(stderr.text()).toBe(`warning: cannot read ${dirs[blocked]}: ${code}\n`);

    const validationError = sink(false);
    expect(await runWorkflowsCli(["validate", "deploy"], { config: testConfig(), stderr: validationError })).toBe(1);
    expect(validationError.text()).toContain(error.message);
  });

  it("quietly skips missing directories and non-directory paths", async () => {
    await mkdir(join(root, ".agav"));
    await writeFile(join(root, ".agav", "workflows"), "");
    const text = sink(false), json = sink(false), stderr = sink(false);
    expect(await runWorkflowsCli(["catalog"], { config: testConfig(), stdout: text, stderr })).toBe(0);
    expect(text.text()).toBe("No workflow definitions found.\n");
    expect(await runWorkflowsCli(["catalog", "--json"], { config: testConfig(), stdout: json, stderr })).toBe(0);
    expect(JSON.parse(json.text())).toEqual([]);
    expect(stderr.text()).toBe("");
  });

  it.each(["deploy", "--status=failed"])("rejects unexpected argument %s", async arg => {
    const stderr = sink(false);
    expect(await runWorkflowsCli(["catalog", arg], { config: testConfig(), stderr })).toBe(1);
    expect(stderr.text()).toContain(`Unexpected argument for workflows catalog: ${arg}`);
  });
});

describe("agav workflows list", () => {
  it("lists newest first after reconciling", async () => {
    const first = await createRun(store, definition, {});
    await new Promise(resolve => setTimeout(resolve, 5));
    const second = await createRun(store, definition, {});
    await new Promise(resolve => setTimeout(resolve, 5));
    const third = await createRun(store, definition, {});
    expect((await listRuns(store, registry)).map(run => run.id)).toEqual([third.id, second.id, first.id]);
    const stdout = sink(false);
    const code = await runWorkflowsCli(["list"], { config: testConfig(), store, stdout, getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" });
    expect(code).toBe(0);
    const lines = stdout.text().trim().split("\n");
    expect(lines.map(line => line.split(/\s+/)[1])).toEqual([third, second, first].map(run => run.id.slice(0, 8)));
    expect(lines[0]).toMatch(/^… [a-f0-9]{8} {2}test {2}pending {2}started \S+ ago$/);
    expect(stdout.text()).not.toContain("{");
  });

  describe("list --status", () => {
    const deps = () => ({ config: testConfig(), store, getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" });

    async function runsWithStatuses() {
      const a = await createRun(store, definition, {});
      await new Promise(resolve => setTimeout(resolve, 5));
      const b = await createRun(store, definition, {});
      await new Promise(resolve => setTimeout(resolve, 5));
      const c = await createRun(store, definition, {});
      for (const [run, status] of [[a, "failed"], [b, "timed_out"], [c, "failed"]] as const) {
        const saved = await store.read(run.id, registry);
        saved.status = status;
        await store.lock(run.id, () => store.save(saved));
      }
      return { a, b, c };
    }

    it("shows only the runs in that state, newest first, in text and --json", async () => {
      const { a, b, c } = await runsWithStatuses();
      const text = sink(false);
      expect(await runWorkflowsCli(["list", "--status", "failed"], { ...deps(), stdout: text })).toBe(0);
      expect(text.text().trim().split("\n").map(line => line.split(/\s+/)[1])).toEqual([c.id.slice(0, 8), a.id.slice(0, 8)]);

      const json = sink(false);
      expect(await runWorkflowsCli(["list", "--json", "--status=timed_out"], { ...deps(), stdout: json })).toBe(0);
      expect((JSON.parse(json.text()) as Array<{ id: string }>).map(run => run.id)).toEqual([b.id]);
    });

    it("prints a clear message in text mode and [] in JSON mode when nothing matches", async () => {
      await runsWithStatuses();
      const text = sink(false);
      expect(await runWorkflowsCli(["list", "--status", "cancelled"], { ...deps(), stdout: text })).toBe(0);
      expect(text.text()).toBe("No workflow runs with status cancelled.\n");
      const json = sink(false);
      expect(await runWorkflowsCli(["list", "--status", "cancelled", "--json"], { ...deps(), stdout: json })).toBe(0);
      expect(JSON.parse(json.text())).toEqual([]);
    });

    it.each([[["list", "--status"]], [["list", "--status", "done"]], [["list", "--status", "failed", "--status", "passed"]], [["list", "--status="]]])(
      "rejects %j",
      async (argv) => {
        const stderr = captureStderr();
        const stdout = sink(false);
        expect(await runWorkflowsCli(argv, { ...deps(), stdout })).toBe(1);
        expect(stdout.text()).toBe("");
        expect(stderr()).toMatch(/--status/);
      },
    );

    it("keeps the unfiltered default and does not accept --status on other commands", async () => {
      const { a } = await runsWithStatuses();
      const all = sink(false);
      expect(await runWorkflowsCli(["list"], { ...deps(), stdout: all })).toBe(0);
      expect(all.text().trim().split("\n")).toHaveLength(3);
      const stderr = captureStderr();
      expect(await runWorkflowsCli(["status", a.id, "--status", "failed"], { ...deps(), stdout: sink(false) })).toBe(1);
      expect(stderr()).not.toBe("");
    });
  });

  it("list --json keeps the script-friendly shape", async () => {
    const run = await createRun(store, definition, {});
    const stdout = sink(false);
    expect(await runWorkflowsCli(["list", "--json"], { config: testConfig(), store, stdout, getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" })).toBe(0);
    const parsed = JSON.parse(stdout.text()) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(Object.keys(parsed[0]!).sort()).toEqual(["createdAt", "id", "status", "updatedAt", "workflow"]);
    expect(parsed[0]).toMatchObject({ id: run.id, status: "pending", workflow: "test" });
  });

  it("status prints a tree by default, the full checkpoint with --json, and accepts a short id", async () => {
    const run = await createRun(store, definition, {});
    const tree = sink(false);
    expect(await runWorkflowsCli(["status", run.id.slice(0, 6)], { config: testConfig(), store, stdout: tree, getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" })).toBe(0);
    expect(tree.text()).toContain(`Workflow run ${run.id} (test): … pending`);
    expect(tree.text()).toContain("  … a: pending");
    expect(tree.text()).not.toContain("{");
    const json = sink(false);
    expect(await runWorkflowsCli(["status", run.id, "--json"], { config: testConfig(), store, stdout: json, getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" })).toBe(0);
    expect(JSON.parse(json.text())).toMatchObject({ id: run.id, status: "pending", nodes: [{ id: "a", status: "pending" }] });
  });

  it("rejects a too-short run id prefix", async () => {
    const stderr = captureStderr();
    const run = await createRun(store, definition, {});
    expect(await runWorkflowsCli(["status", run.id.slice(0, 3)], { config: testConfig(), store, stdout: sink(false), getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" })).toBe(1);
    expect(stderr()).toContain("too short");
  });

  it("inbox --json keeps the pending decision records", async () => {
    const stdout = sink(false);
    expect(await runWorkflowsCli(["inbox", "--json"], { config: testConfig(), store, stdout, getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" })).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual([]);
    const text = sink(false);
    expect(await runWorkflowsCli(["inbox"], { config: testConfig(), store, stdout: text, getCoordinator: async () => new FakeCoordinator(), cliPath: "/x/cli.js" })).toBe(0);
    expect(text.text()).toBe("No pending workflow decisions.\n");
  });

  it("status reconciles a queued run (admits it)", async () => {
    const run = await createRun(store, definition, {}, { host: "background" });
    run.consent = buildConsent(definition, run.cwd, "ask", []);
    run.status = "queued";
    run.runner = { attempt: 1, requestId: `wf-run-${run.id}-1`, relaunches: 0 };
    await store.lock(run.id, () => store.save(run));
    const coordinator = new FakeCoordinator();
    const stdout = sink(false);
    expect(await runWorkflowsCli(["status", run.id], { config: testConfig(), store, stdout, getCoordinator: async () => coordinator, cliPath: "/x/cli.js" })).toBe(0);
    expect(coordinator.starts).toHaveLength(1);
    expect(stdout.text()).toContain(`Workflow run ${run.id}`);
  });

  it("cancel stops a live runner via the run's consent", async () => {
    const run = await createRun(store, definition, {}, { host: "background" });
    run.consent = buildConsent(definition, run.cwd, "ask", []);
    await store.lock(run.id, () => store.save(run));
    const coordinator = new FakeCoordinator();
    const { launchRun } = await import("../workflows/launch.js");
    await launchRun(store, run.id, { coordinator, cliPath: "/x/cli.js", registry });
    const stdout = sink(false);
    expect(await runWorkflowsCli(["cancel", run.id.slice(0, 8)], { config: testConfig(), store, stdout, getCoordinator: async () => coordinator, cliPath: "/x/cli.js" })).toBe(0);
    expect(coordinator.stops).toEqual(["job-1"]);
    expect(stdout.text()).toContain("cancelled");
  });
});
