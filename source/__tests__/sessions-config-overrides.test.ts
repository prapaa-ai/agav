import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const channel = "AGAV_SESSION_CONFIG_OVERRIDES";
const mocks = vi.hoisted(() => ({ root: "", provider: vi.fn(), start: vi.fn(), org: {} }));
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: () => mocks.root }));
vi.mock("../config/org-config.js", async original => ({ ...await original<typeof import("../config/org-config.js")>(), loadOrgPolicy: async () => mocks.org }));
vi.mock("../utils/temp-output.js", () => ({ tempOutputManager: { pruneStale: vi.fn() } }));
vi.mock("../providers/registry.js", () => ({ createProvider: mocks.provider }));
vi.mock("../background-jobs-integration.js", () => ({ getSharedCoordinator: async () => ({ start: mocks.start, findByRequestId: async () => undefined }) }));
let cwd: string;
beforeEach(async () => {
	vi.resetModules(); vi.clearAllMocks(); mocks.org = {};
	cwd = process.cwd(); mocks.root = await mkdtemp(join(tmpdir(), "agav-worker-config-"));
	process.chdir(mocks.root);
	await mkdir(join(mocks.root, ".agav"));
	for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "AGAV_HOME", "AGAV_ORG_CONFIG", channel]) vi.stubEnv(key, undefined);
	mocks.start.mockImplementation(async request => ({ jobId: "test-job", requestId: request.requestId, state: "running", stopState: "none" }));
	mocks.provider.mockImplementation(() => { throw new Error("provider captured"); });
});
afterEach(async () => { process.chdir(cwd); vi.unstubAllEnvs(); await rm(mocks.root, { recursive: true, force: true }); });
async function setup(entries: string[], saved: Record<string, unknown> = {}, dedicated: Record<string, unknown> = {}, project?: Record<string, unknown>) {
	await writeFile(join(mocks.root, ".agav", "config.json"), JSON.stringify({ provider: "anthropic", model: "mock", permissionMode: "ask", backgroundJobsEnabled: true, anthropicApiKey: "stored-account", ...saved }));
	if (project) {
		const projectRoot = join(mocks.root, "project");
		await mkdir(join(projectRoot, ".agav"), { recursive: true });
		await writeFile(join(projectRoot, ".agav", "config.json"), JSON.stringify(project));
		process.chdir(projectRoot);
	}
	const configModule = await import("../config/config.js");
	const { parseConfigOverride, applyConfigOverrides } = await import("../config/cli-overrides.js");
	const parsed = entries.map(parseConfigOverride);
	configModule.setSessionConfigOverrides({ entries: parsed, apply: config => applyConfigOverrides(config, parsed) });
	const config = Object.assign(await configModule.loadConfig(), dedicated);
	const { ConversationState } = await import("../agent/conversation.js");
	const conversation = new ConversationState(); conversation.addUserMessage("hello");
	const { startInteractiveSessionWorker } = await import("../sessions/interactive.js");
	const record = await startInteractiveSessionWorker(config, conversation, { permissionMode: "ask", iterationsBudget: { total: 2, remaining: 2 }, signal: new AbortController().signal });
	expect(mocks.start).toHaveBeenCalledOnce();
	// Reexecute with only the private host environment, not the parent's module state.
	expect(process.env[channel]).toBeUndefined();
	const [request, policy] = mocks.start.mock.calls[0]!;
	configModule.setSessionConfigOverrides(undefined);
	if (policy.inheritedEnv?.[channel] !== undefined) {
		expect(request.envInherit).toContain(channel);
		vi.stubEnv(channel, policy.inheritedEnv[channel]);
	}
	return { config, record, request, configModule, run: (await import("../sessions/runner.js")).runSessionRunner };
}
it.each([
	{ entries: ["providerIdleTimeout=off"], saved: { providerIdleTimeout: 100 }, expected: { providerIdleTimeout: undefined } },
	{ entries: ["providerIdleTimeout=disabled"], saved: { providerIdleTimeout: 100 }, expected: { providerIdleTimeout: undefined } },
	{ entries: ["providerIdleTimeout=off"], saved: { providerIdleTimeout: 100 }, dedicated: { providerIdleTimeout: 300 }, expected: { providerIdleTimeout: 300 } },
	{ entries: ["providerIdleTimeout=200"], saved: { providerIdleTimeout: 100 }, dedicated: { providerIdleTimeout: undefined }, expected: { providerIdleTimeout: undefined } },
	{ entries: [], expected: { anthropicApiKey: "stored-account", backgroundJobsEnabled: true } },
	{ entries: ["providerIdleTimeout=200"], dedicated: { providerIdleTimeout: undefined }, expected: { providerIdleTimeout: undefined } },
	{ entries: ["openaiHeaders.x-session=secret-header"], saved: { openaiHeaders: { "x-stored": "retained" } }, expected: { openaiHeaders: { "x-session": "secret-header", "x-stored": "retained" } } },
	{ entries: ["ollamaApiKey=override-key"], saved: { provider: "ollama", ollamaApiKey: "stored-key" }, dedicated: { ollamaApiKey: "dedicated-key" }, expected: { ollamaApiKey: "dedicated-key" } },
	{ entries: ["anthropicApiKey=session-account"], expected: { anthropicApiKey: "session-account" } },
	{ entries: ["backgroundJobsEnabled=true"], saved: { backgroundJobsEnabled: false }, expected: { backgroundJobsEnabled: true } },
	{ entries: ["openaiBaseURL=https://session.example/v1"], saved: { provider: "openai", openaiApiKey: "test", openaiBaseURL: "https://saved.example/v1" }, expected: { openaiBaseURL: "https://session.example/v1" } },
	{ entries: ["openaiChatOutputLimitField=max_completion_tokens"], saved: { provider: "openai", openaiApiKey: "test", openaiChatOutputLimitField: "max_tokens" }, expected: { openaiChatOutputLimitField: "max_completion_tokens" } },
	{ entries: ["openaiContextWindows.corp-coder-1.5=64000"], saved: { provider: "openai", openaiApiKey: "test", openaiContextWindows: { "corp-chat": 32000 } }, expected: { openaiContextWindows: { "corp-chat": 32000, "corp-coder-1.5": 64000 } } },
	{ entries: ["errorRetries=0", 'mcpServers={"temporary":{"command":"echo"}}'], expected: { errorRetries: 0, mcpServers: { temporary: { command: "echo" } } } },
	{ entries: ["ollamaHost=session", "ollamaPort=12345"], saved: { provider: "ollama" }, expected: { ollamaHost: "session", ollamaPort: 12345 } },
	{ entries: ["openaiBaseURL=https://override.example/v1"], saved: { provider: "openai", openaiApiKey: "test" }, dedicated: { openaiBaseURL: "https://dedicated.example/v1" }, expected: { openaiBaseURL: "https://dedicated.example/v1" } },
])("restores $entries before the worker loads config", async ({ entries, saved, dedicated, expected }) => {
	const { record, request, run, configModule } = await setup(entries, saved, dedicated);
	await expect(run(record.id, record.generation)).rejects.toThrow("provider captured");
	expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining(expected));
	expect(await configModule.loadConfig()).toMatchObject(expected);
	expect(process.env[channel]).toBeUndefined();
	expect(JSON.stringify(request)).not.toContain("session-account");
	expect(JSON.stringify(request)).not.toContain("secret-header");
	const { SessionRuntimeStore } = await import("../sessions/store.js");
	expect(await readFile(join(new SessionRuntimeStore().directory(record.id), "runtime.json"), "utf8")).not.toContain("session-account");
});
it("clears global and project timeouts across the worker JSON transfer", async () => {
	const { record, run } = await setup(["providerIdleTimeout=off"], { providerIdleTimeout: 100 }, {}, { providerIdleTimeout: 200 });
	await expect(run(record.id, record.generation)).rejects.toThrow("provider captured");
	expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining({ providerIdleTimeout: undefined }));
});
it.each([
	{ saved: "allow", selected: "deny" },
	{ saved: "deny", selected: "allow" },
] as const)("restores dedicated network $selected over saved $saved in the worker", async ({ saved, selected }) => {
	const { record, run } = await setup([], { sandboxNetwork: saved }, { sandboxNetwork: selected });
	expect(record.sandboxNetwork).toBe(selected);
	const sandbox = await import("../utils/sandbox.js");
	sandbox.setSandboxNetwork(saved);
	await expect(run(record.id, record.generation)).rejects.toThrow("provider captured");
	expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining({ sandboxNetwork: selected }));
	expect(sandbox.getSandboxNetwork()).toBe(selected);
});

it("reapplies fresh organization policy above the transferred overlay", async () => {
	const { record, run } = await setup(["permissionMode=auto-accept"]);
	mocks.org = { config: { permissionMode: "deny-writes" } };
	await expect(run(record.id, record.generation)).rejects.toThrow("provider captured");
	expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "deny-writes" }));
});
it.each(["malformed", "generation", "policy", "prototype"])("fails closed on %s private payload without echoing secrets", async kind => {
	const { record, run } = await setup(["anthropicApiKey=session-account"]);
	const payload = JSON.parse(process.env[channel]!);
	if (kind === "generation") payload.generation = "other-generation";
	else if (kind === "policy") payload.entries = [{ path: ["orgPermissionFloor"], value: "auto-accept" }];
	else if (kind === "prototype") payload.entries = [{ path: ["__proto__"], value: {} }];
	vi.stubEnv(channel, kind === "malformed" ? '{"secret":"must-not-be-logged"}' : JSON.stringify(payload));
	await expect(run(record.id, record.generation)).rejects.toThrow("Invalid session config overrides");
	expect(mocks.provider).not.toHaveBeenCalled();
	expect(process.env[channel]).toBeUndefined();
});

it("does not transfer or accept unrelated transient credential changes", async () => {
	await expect(setup([], {}, { anthropicApiKey: "unregistered-secret" })).rejects.toThrow("cannot reload this transient credential override");
	expect(mocks.start).not.toHaveBeenCalled();
});

it.each([false, true])("keeps large expanded prompts out of the launch environment (other overrides: %s)", async otherOverrides => {
	const systemPrompt = "Be concise.\n" + "project instructions\n".repeat(55_000);
	const { record, run } = await setup(["systemPrompt=Be concise.", ...(otherOverrides ? ["anthropicApiKey=session-account"] : [])], {}, { systemPrompt });
	const [, policy] = mocks.start.mock.calls[0]!;
	const inheritedEnv = policy.inheritedEnv;
	expect(JSON.stringify(inheritedEnv)).not.toContain("project instructions");
	if (!otherOverrides) expect(inheritedEnv).toEqual({});
	// Exercise the supervisor's outer JSON envelope across a real process boundary.
	const { stdout, stderr } = await promisify(execFile)(process.execPath, ["-e", 'process.stdout.write("ok")'], {
		env: { AGAV_BG_INHERITED_ENV: JSON.stringify(inheritedEnv), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
		timeout: 10_000,
	});
	expect(stdout).toBe("ok"); expect(stderr).toBe("");
	await expect(run(record.id, record.generation)).rejects.toThrow("provider captured");
	expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining({ systemPrompt,
		anthropicApiKey: otherOverrides ? "session-account" : "stored-account" }));
});

it.each(["x".repeat(20_000), "\\\"".repeat(5_000), "界".repeat(6_000)])("rejects oversized remaining overrides before admission without exposing values %#", async secret => {
	await expect(setup(["openaiHeaders.x-private=" + secret])).rejects.toMatchObject({
		admission: "not-admitted", message: "Session config overrides exceed the private launch environment budget; reduce the override values.",
		record: { status: "failed" },
	});
	expect(mocks.start).not.toHaveBeenCalled();
	const { SessionRuntimeStore } = await import("../sessions/store.js");
	const records = await new SessionRuntimeStore().list();
	expect(records).toHaveLength(1);
	expect(JSON.stringify(records)).not.toContain(secret);
	expect(process.env[channel]).toBeUndefined();
});

it("transfers session config across a real process boundary without sharing module state", async () => {
	const { record } = await setup(["anthropicApiKey=session-account", "backgroundJobsEnabled=true", "errorRetries=0"], { backgroundJobsEnabled: false });
	const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"),
		fileURLToPath(new URL("./helpers/session-config-worker.ts", import.meta.url)), record.id, record.generation], {
		cwd: mocks.root, timeout: 10_000,
		env: { HOME: mocks.root, USERPROFILE: mocks.root, [channel]: process.env[channel],
			...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
	});
	expect(stderr).toBe("");
	expect(JSON.parse(stdout)).toEqual({ credentialMatches: true, backgroundJobsEnabled: true, errorRetries: 0, channelConsumed: true });
});
