import { describe, it, expect, vi, beforeEach } from "vitest";
import { CloudApiError, type CloudClient, type CloudSessionEvent, type SseEventHandler } from "../cloud/client.js";
import { parseCloudArgs, runCloudCli } from "../cli/cloud-cli.js";
import { parseArgs } from "../main.js";

vi.mock("../config/enterprise-policy-store.js", () => ({
  loadEnrolledPolicy: vi.fn(),
}));

const { loadEnrolledPolicy } = await import("../config/enterprise-policy-store.js");

beforeEach(() => {
  vi.mocked(loadEnrolledPolicy).mockResolvedValue(undefined);
});

describe("parseArgs & parseCloudArgs", () => {
  it("routes `agav cloud ...` cleanly through main.parseArgs", () => {
    const flags = parseArgs(["cloud", "run", "--project", "demo", "fix tests"]);
    expect(flags.cloud).toBe(true);
    expect(flags._).toEqual(["run", "--project", "demo", "fix tests"]);
  });

  it("parses cloud flags and refuses --token on the command line", () => {
    expect(
      parseCloudArgs(["run", "--project=demo", "--agent", "coder", "--no-sync", "fix", "bug"]),
    ).toEqual({
      subcommand: "run",
      help: false,
      project: "demo",
      agent: "coder",
      noSync: true,
      positionals: ["fix", "bug"],
    });
    expect(parseCloudArgs(["run", "--token", "secret"])).toHaveProperty("error");
    expect(parseCloudArgs(["run", "--bogus"])).toHaveProperty("error");
  });
});

describe("runCloudCli", () => {
  it("prints help with exit 0 and refuses missing credentials with actionable guidance", async () => {
    let out = "";
    let err = "";
    expect(await runCloudCli(["--help"], { stdout: (t) => { out += t; }, stderr: (t) => { err += t; }, env: {} })).toBe(0);
    expect(out).toContain("agav cloud <command>");

    expect(await runCloudCli(["sessions"], { stdout: (t) => { out += t; }, stderr: (t) => { err += t; }, env: {} })).toBe(1);
    expect(err).toContain("agav login");
    expect(err).toContain("AGAV_CLOUD_TOKEN");
  });

  it("runs sync -> SSE stream -> inline approval -> resume -> completion", async () => {
    const fakeClient = {
      listProjects: vi.fn().mockResolvedValue([
        { id: "proj-1", org_id: "org-1", slug: "demo", name: "Demo", status: "active", created_at: "", updated_at: "" },
      ]),
      listAgents: vi.fn().mockResolvedValue([
        { id: "agent-1", project_id: "proj-1", slug: "coder", name: "Coder", provider: "openai", model: "gpt-5.4", status: "active" },
      ]),
      createSession: vi.fn().mockResolvedValue({
        id: "sess-1", project_id: "proj-1", agent_id: "agent-1", title: "Fix bug", status: "active", created_at: "", updated_at: "",
      }),
      syncWorkspace: vi.fn().mockResolvedValue({
        session_id: "sess-1", backend: "docker", external_id: "c1", workspace_root: "/workspace", file_count: 3, archive_bytes: 500, git_initialized: true,
      }),
      streamMessage: vi.fn(async (_p: string, _s: string, _c: string, onEvent: SseEventHandler) => {
        const events: CloudSessionEvent[] = [
          { id: "1", session_id: "sess-1", run_id: "run-1", seq: 1, event_type: "assistant.delta", payload: { delta: "Checking..." }, created_at: "" },
          { id: "2", session_id: "sess-1", run_id: "run-1", seq: 2, event_type: "interrupt.requested", payload: { run_id: "run-1", interrupt_id: "intr-1", tool_name: "write_file", tool_input: { path: "a.ts" } }, created_at: "" },
        ];
        for (const ev of events) await onEvent(ev);
        return { runId: "run-1" };
      }),
      streamRespondInterrupt: vi.fn(async (_p: string, _r: string, _i: string, decision: string, onEvent: SseEventHandler) => {
        expect(decision).toBe("approved");
        await onEvent({ id: "3", session_id: "sess-1", run_id: "run-1", seq: 3, event_type: "assistant.delta", payload: { delta: "Fixed!" }, created_at: "" });
      }),
    } as unknown as CloudClient;

    let stdout = "";
    let stderr = "";
    const promptApproval = vi.fn().mockResolvedValue(true);

    const code = await runCloudCli(["run", "Fix bug"], {
      env: { AGAV_CLOUD_TOKEN: "tok", AGAV_CONTROL_PLANE: "http://127.0.0.1:8787" },
      isTTY: true,
      stdout: (t) => { stdout += t; },
      stderr: (t) => { stderr += t; },
      createClient: () => fakeClient,
      packWorkspace: vi.fn().mockResolvedValue({ archive: new Uint8Array([1, 2, 3]), fileCount: 3 }),
      promptApproval,
    });

    expect(code).toBe(0);
    expect(promptApproval).toHaveBeenCalledWith("write_file", { path: "a.ts" });
    expect(stdout).toContain("Checking...");
    expect(stdout).toContain("Fixed!");
    expect(stderr).toContain("agav cloud diff sess-1");
    expect(stderr).toContain("agav cloud apply sess-1");
  });

  it("handles diff, apply, sessions, approvals, cancel, and 404 sandbox-disabled sync", async () => {
    const fakeClient = {
      listProjects: vi.fn().mockResolvedValue([
        { id: "proj-1", org_id: "org-1", slug: "demo", name: "Demo", status: "active", created_at: "", updated_at: "" },
      ]),
      listAgents: vi.fn().mockResolvedValue([
        { id: "agent-1", project_id: "proj-1", slug: "coder", name: "Coder", provider: "openai", model: "gpt-5.4", status: "active" },
      ]),
      listSessions: vi.fn().mockResolvedValue([
        { id: "sess-1", project_id: "proj-1", agent_id: "agent-1", title: "Demo", status: "active", created_at: "", updated_at: "" },
      ]),
      listProjectInterrupts: vi.fn().mockResolvedValue([
        { id: "intr-1", run_id: "run-1", session_id: "sess-1", project_id: "proj-1", tool_call_id: "tc1", tool_name: "run_command", tool_input: { command: "pytest" }, status: "pending", decision_reason: null, created_at: "" },
      ]),
      getWorkspaceDiff: vi.fn().mockResolvedValue({
        session_id: "sess-1",
        changed_files: [{ status: "M", path: "src/app.ts" }],
        diff: "--- a/src/app.ts\n+++ b/src/app.ts\n",
        truncated: false,
      }),
      cancelRun: vi.fn().mockResolvedValue({ id: "run-1", status: "cancelled" }),
      createSession: vi.fn().mockResolvedValue({ id: "sess-2", project_id: "proj-1", agent_id: "agent-1", title: "Chat", status: "active", created_at: "", updated_at: "" }),
      syncWorkspace: vi.fn().mockRejectedValue(new CloudApiError("Sandbox backend is not enabled.", 404)),
      streamMessage: vi.fn(async (_p: string, _s: string, _c: string, onEvent: SseEventHandler) => {
        await onEvent({ id: "1", session_id: "sess-2", run_id: "run-2", seq: 1, event_type: "assistant.delta", payload: { delta: "Hello" }, created_at: "" });
        return { runId: "run-2" };
      }),
    } as unknown as CloudClient;

    const baseDeps = {
      env: { AGAV_CLOUD_TOKEN: "tok", AGAV_CONTROL_PLANE: "http://127.0.0.1:8787" },
      createClient: () => fakeClient,
      packWorkspace: vi.fn().mockResolvedValue({ archive: new Uint8Array([1]), fileCount: 1 }),
    };

    let out = "";
    expect(await runCloudCli(["sessions"], { ...baseDeps, stdout: (t) => { out += t; }, stderr: () => {} })).toBe(0);
    expect(out).toContain("sess-1");

    out = "";
    expect(await runCloudCli(["approvals"], { ...baseDeps, stdout: (t) => { out += t; }, stderr: () => {} })).toBe(0);
    expect(out).toContain("run_command");

    out = "";
    expect(await runCloudCli(["diff", "sess-1"], { ...baseDeps, stdout: (t) => { out += t; }, stderr: () => {} })).toBe(0);
    expect(out).toContain("+++ b/src/app.ts");

    const applyDiff = vi.fn().mockResolvedValue(undefined);
    expect(await runCloudCli(["apply", "sess-1"], { ...baseDeps, applyDiff, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(applyDiff).toHaveBeenCalledWith(expect.any(String), "--- a/src/app.ts\n+++ b/src/app.ts\n");

    out = "";
    expect(await runCloudCli(["cancel", "run-1"], { ...baseDeps, stdout: (t) => { out += t; }, stderr: () => {} })).toBe(0);
    expect(out).toContain("cancelled");

    // 404 on workspace sync falls back gracefully when sandbox backend is off.
    out = "";
    expect(await runCloudCli(["run", "say hi"], { ...baseDeps, stdout: (t) => { out += t; }, stderr: () => {} })).toBe(0);
    expect(out).toContain("Hello");
  });
});
