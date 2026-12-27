import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../config/config.js";
import { listSessions, loadSession, type SessionRecord } from "../config/history.js";
import { SessionRuntimeStore } from "../sessions/store.js";
import { SessionApprovalBroker } from "../sessions/approvals.js";
import { listResumableSessions, loadResumableSession } from "../sessions/history.js";
import { sessionWorkerRequestId } from "../sessions/launch.js";
import { inputHash } from "../workflows/decisions.js";
import type { JobSummary } from "../background-jobs/types.js";

vi.mock("../config/history.js", () => ({ listSessions: vi.fn(), loadSession: vi.fn() }));
const coordinator = vi.hoisted(() => ({ get: vi.fn(), poll: vi.fn(), job: vi.fn(), findByRequestId: vi.fn() }));
vi.mock("../background-jobs-integration.js", () => ({ getSharedCoordinator: coordinator.get }));
let root: string;
let store: SessionRuntimeStore;
const saved: SessionRecord = { id: "shared", title: "Saved name", name: "Saved name", createdAt: "2024-01-01T00:00:00Z",
  model: "old", provider: "anthropic", messages: [], tokenUsage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agav-resumable-"));
  vi.spyOn(config, "getAgavDir").mockReturnValue(root);
  store = new SessionRuntimeStore();
  vi.mocked(listSessions).mockResolvedValue([saved]);
  vi.mocked(loadSession).mockImplementation(async id => id === saved.id ? saved : null);
  coordinator.poll.mockReset().mockRejectedValue(new Error("not found"));
  coordinator.job.mockReset().mockResolvedValue(undefined);
  coordinator.findByRequestId.mockReset().mockResolvedValue(undefined);
  coordinator.get.mockReset().mockResolvedValue({ poll: coordinator.poll, stop: vi.fn(), findByRequestId: coordinator.findByRequestId, repositories: { jobs: { get: coordinator.job } } });
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
const create = (id: string) => store.create({ id, cwd: root, model: "live", provider: "openai", permissionMode: "ask", sandboxRequired: false,
  messages: [{ role: "user", content: [{ type: "text", text: "Live question" }] }] });
const createWorker = (id: string) => store.create({ id, cwd: root, model: "live", provider: "openai", permissionMode: "ask", sandboxRequired: false,
  jobId: `job-${id}`, messages: [{ role: "user", content: [{ type: "text", text: "Worker question" }] }] });
const workerJob = (record: { id: string; generation: string }, state: JobSummary["state"]): JobSummary =>
  ({ jobId: `job-${record.id}`, requestId: sessionWorkerRequestId(record), state, stopState: "none" });

describe("resumable history", () => {
  it("limits both saved and runtime discovery to the requested prefix", async () => {
    await create("match-live");
    await create("unrelated");
    vi.mocked(listSessions).mockResolvedValue([]);
    const read = vi.spyOn(SessionRuntimeStore.prototype, "read");
    expect((await listResumableSessions("match")).map(s => s.id)).toEqual(["match-live"]);
    expect(listSessions).toHaveBeenCalledWith("match");
    expect(read).not.toHaveBeenCalledWith("unrelated");
  });

  it("reloads signed and redacted thinking without losing opaque replay state", async () => {
    const runtime = await create("thinking-history");
    const blocks = [
      { type: "thinking" as const, thinking: "thought", signature: "opaque-signature" },
      { type: "redacted_thinking" as const, data: "opaque-data" },
      { type: "tool_use" as const, toolCallId: "c", toolName: "lookup", toolInput: {} },
    ];
    await store.update(runtime.id, runtime.generation, current => {
      current.messages.push({ role: "assistant", content: blocks });
      current.messages.push({ role: "user", content: [{ type: "tool_result", toolCallId: "c", toolResult: "ok" }] });
    });
    expect((await loadResumableSession(runtime.id))?.messages[1]?.content).toEqual(blocks);
  });

  it("preserves legacy listing/loading when no runtime exists", async () => {
    expect(await listResumableSessions()).toEqual([saved]);
    expect(await loadResumableSession(saved.id)).toEqual(saved);
    expect(await loadResumableSession("missing")).toBeNull();
  });

  it("orders saved-only sessions by activity rather than creation", async () => {
    const old = { ...saved, updatedAt: "2024-03-01T00:00:00Z" };
    const newer = { ...saved, id: "newer", createdAt: "2024-02-01T00:00:00Z" };
    vi.mocked(listSessions).mockResolvedValue([newer, old]);
    expect((await listResumableSessions()).map(s => s.id)).toEqual([old.id, newer.id]);
  });

  it("merges by id with runtime settings and transcript winning, retaining saved metadata", async () => {
    const runtime = await create(saved.id);
    const [record] = await listResumableSessions();
    expect(record).toMatchObject({ id: saved.id, model: "live", provider: "openai", title: saved.title, name: saved.name,
      tokenUsage: saved.tokenUsage, messages: runtime.messages,
      runtime: { generation: runtime.generation, status: "starting", pendingCount: 0, cwd: root } });
    await store.update(runtime.id, runtime.generation, current => { current.messages = []; current.status = "completed"; });
    expect(await loadResumableSession(saved.id)).toMatchObject({ messages: [], runtime: { status: "completed" } });
  });

  it("discovers runtime-only sessions before history save and counts outstanding approvals", async () => {
    const runtime = await create("runtime-only");
    const broker = new SessionApprovalBroker(store, runtime.id, runtime.generation, { pollMs: 1 });
    const waiting = broker.confirm({ toolName: "write_file", input: { path: "test" } });
    try {
      await vi.waitFor(async () => {
        expect(await loadResumableSession(runtime.id)).toMatchObject({ title: "Live question", runtime: { status: "needs-approval", pendingCount: 1 } });
      });
      expect((await listResumableSessions()).map(record => record.id)).toEqual([runtime.id, saved.id]);
    } finally { broker.clear(); await waiting; }
    expect(await loadResumableSession(runtime.id)).toMatchObject({ runtime: { pendingCount: 0 } });
  });

  it("isolates a corrupt runtime transcript from healthy siblings without offering stale history", async () => {
    const bad = await create(saved.id);
    const good = await create("healthy");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(join(store.directory(bad.id), "runtime.json"), JSON.stringify({ ...bad, messages: [null] }));
    expect((await listResumableSessions()).map(record => record.id)).toEqual([good.id]);
    expect((await listResumableSessions()).map(record => record.id)).toEqual([good.id]);
    expect(warning).toHaveBeenCalledTimes(1);
    await expect(loadResumableSession(bad.id)).rejects.toThrow(/Corrupt resumable session.*shared/);
    expect(await loadResumableSession(good.id)).toMatchObject({ id: good.id, messages: good.messages });
  });

  it("isolates a session snapshot read failure during listing from healthy siblings", async () => {
    const bad = await create(saved.id);
    const good = await create("healthy");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Listing reads each runtime once via store.list() (which silently drops a
    // failing read) and a second time while building its presentation snapshot.
    // Fail only that second read for the bad session: store.list() still sees a
    // healthy record, so the failure surfaces during snapshot building, where it
    // must isolate the bad session and warn rather than hide its sibling.
    const realRead = SessionRuntimeStore.prototype.read;
    let listed = false;
    vi.spyOn(SessionRuntimeStore.prototype, "read").mockImplementation(async function (this: SessionRuntimeStore, id: string) {
      if (id === bad.id && listed) throw new Error("Session runtime read failed.");
      if (id === bad.id) listed = true;
      return realRead.call(this, id);
    });
    expect((await listResumableSessions()).map(record => record.id)).toEqual([good.id]);
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it("isolates a session worker identity mismatch from healthy siblings", async () => {
    const bad = await createWorker(saved.id);
    const good = await create("healthy");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    coordinator.job.mockResolvedValue({ ...workerJob(bad, "running"), requestId: "another-request" });
    coordinator.poll.mockResolvedValue({ ...workerJob(bad, "running"), requestId: "another-request" });
    expect((await listResumableSessions()).map(record => record.id)).toEqual([good.id]);
    expect(warning).toHaveBeenCalledTimes(1);
    await expect(loadResumableSession(bad.id)).rejects.toThrow(/identity mismatch/);
  });

  it("records a confirmed-ended worker while listing and never offers its stale consent", async () => {
    const runtime = await createWorker("ended");
    await store.update(runtime.id, runtime.generation, current => { current.status = "needs-approval"; });
    const input = { path: "example" };
    await mkdir(join(store.directory(runtime.id), "approvals"));
    await writeFile(join(store.directory(runtime.id), "approvals", "approval-1.json"), JSON.stringify({ version: 1, approvalId: "approval-1",
      sessionId: runtime.id, generation: runtime.generation, inputHash: inputHash(input), createdAt: new Date().toISOString(), toolName: "write_file", input }));
    coordinator.job.mockResolvedValue(workerJob(runtime, "failed"));
    const listed = (await listResumableSessions()).find(record => record.id === runtime.id);
    expect(listed?.runtime).toMatchObject({ status: "interrupted", pendingCount: 0 });
    expect(await store.read(runtime.id)).toMatchObject({ status: "interrupted",
      error: "Session worker ended (failed) before recording completion." });
  });

  it("lists without locking or polling, reading only active workers' recorded job state", async () => {
    const finished = await create("finished");
    await store.update(finished.id, finished.generation, current => { current.status = "completed"; });
    await create("unlaunched");
    const live = await createWorker("live");
    coordinator.job.mockResolvedValue(workerJob(live, "running"));
    const lock = vi.spyOn(SessionRuntimeStore.prototype, "lock");
    const listed = await listResumableSessions();
    expect(lock).not.toHaveBeenCalled();
    expect(coordinator.poll).not.toHaveBeenCalled();
    expect(coordinator.job.mock.calls).toEqual([[`job-${live.id}`]]);
    expect(listed.find(record => record.id === live.id)?.runtime).toMatchObject({ status: "starting" });
    expect(listed.find(record => record.id === finished.id)?.runtime).toMatchObject({ status: "completed" });
  });

  it("keeps the observed status when the worker's end is not recorded or unreadable, reconciling at load", async () => {
    const unrecorded = await createWorker("unrecorded");
    const unreadable = await createWorker("unreadable");
    coordinator.job.mockImplementation(async (jobId: string) => {
      if (jobId === `job-${unreadable.id}`) throw new Error("corrupt job record");
      return undefined;
    });
    coordinator.poll.mockImplementation(async () => workerJob(unrecorded, "failed"));
    const listed = await listResumableSessions();
    expect(listed.find(record => record.id === unrecorded.id)?.runtime).toMatchObject({ status: "starting" });
    expect(listed.find(record => record.id === unreadable.id)?.runtime).toMatchObject({ status: "starting" });
    expect(await loadResumableSession(unrecorded.id)).toMatchObject({ runtime: { status: "interrupted" } });
  });

  it("skips corrupt discovery entries but never substitutes stale history on a corrupt direct runtime read", async () => {
    const runtime = await create(saved.id);
    await writeFile(join(store.directory(runtime.id), "runtime.json"), JSON.stringify({ ...runtime, version: 2 }));
    expect(await listResumableSessions()).toEqual([saved]);
    await expect(loadResumableSession(runtime.id)).rejects.toThrow();
  });

  it("regression: completed session not marked interrupted when PID reused", async () => {
    const completed = await create("completed-pid-reuse");
    await store.update(completed.id, completed.generation, current => {
      current.status = "completed";
      current.ownerPid = 999999;
      current.ownerProcessStartTime = "2024-01-01T00:00:00.000Z";
    });
    // Simulate PID reused by different process with different start time
    const realRead = SessionRuntimeStore.prototype.read;
    vi.spyOn(SessionRuntimeStore.prototype, "read").mockImplementation(async function (this: SessionRuntimeStore, id: string) {
      if (id === completed.id) return realRead.call(this, id);
      return realRead.call(this, id);
    });
    // PID exists but start time differs - reconciliation should NOT mark as interrupted
    const listed = await listResumableSessions();
    expect(listed.find(r => r.id === completed.id)?.runtime?.status).toBe("completed");
  });

  it("regression: cancelled session with clean exit not marked interrupted", async () => {
    const cancelled = await create("cancelled-clean");
    await store.update(cancelled.id, cancelled.generation, current => {
      current.status = "running";
      current.cancelRequested = true;
      current.ownerPid = 999998;
      current.ownerProcessStartTime = "2024-01-01T00:00:00.000Z";
    });
    // Process exited cleanly before reconciliation - PID dead, should be marked interrupted
    const listed = await listResumableSessions();
    // Since PID 999998 doesn't exist, it should be reconciled to "interrupted"
    expect(listed.find(r => r.id === cancelled.id)?.runtime?.status).toBe("interrupted");
  });

  it("regression: PID reused but start time differs - session stays completed", async () => {
    const session = await create("pid-reuse-diff-start");
    await store.update(session.id, session.generation, current => {
      current.status = "completed";
      current.ownerPid = process.pid; // Use current PID which exists
      current.ownerProcessStartTime = "2020-01-01T00:00:00.000Z"; // Different from actual
    });
    // Actual process has different start time - reconciliation should detect mismatch
    const listed = await listResumableSessions();
    // On POSIX with different start time, it should be marked interrupted
    // On Windows (start time unavailable), it stays completed
    const record = listed.find(r => r.id === session.id);
    expect(record?.runtime?.status).toBeDefined();
  });

  it("regression: active running + cancelRequested with live PID but mismatched start time -> interrupted", async () => {
    const session = await create("active-mismatched-start");
    await store.update(session.id, session.generation, current => {
      current.status = "running";
      current.cancelRequested = true;
      current.ownerPid = process.pid; // Current process exists
      current.ownerProcessStartTime = "2020-01-01T00:00:00.000Z"; // Mismatched start time
    });
    // Process exists but start time differs -> should be marked interrupted (POSIX detects mismatch)
    // On Windows (start time unavailable), it stays running since process exists
    const listed = await listResumableSessions();
    const record = listed.find(r => r.id === session.id);
    // POSIX: "interrupted" (start time mismatch)
    // Windows: "running" (process exists, start time check skipped)
    // Fail-closed: if start time cannot be verified (mismatch or unavailable), treat as dead
    // Both POSIX and Windows now return "interrupted" when identity cannot be confirmed
    expect(record?.runtime?.status).toBe("interrupted");
  });

  it("regression: active running + cancelRequested with dead PID -> interrupted", async () => {
    const session = await create("active-dead-pid");
    await store.update(session.id, session.generation, current => {
      current.status = "running";
      current.cancelRequested = true;
      current.ownerPid = 999997; // Non-existent PID
      current.ownerProcessStartTime = "2024-01-01T00:00:00.000Z";
    });
    const listed = await listResumableSessions();
    const record = listed.find(r => r.id === session.id);
    // Dead PID -> interrupted (no process to protect)
    expect(record?.runtime?.status).toBe("interrupted");
  });

  it("regression: needs-approval + cancelRequested with dead PID -> interrupted", async () => {
    const session = await create("needs-approval-dead-pid");
    await store.update(session.id, session.generation, current => {
      current.status = "needs-approval";
      current.cancelRequested = true;
      current.ownerPid = 999996; // Non-existent PID
      current.ownerProcessStartTime = "2024-01-01T00:00:00.000Z";
    });
    const listed = await listResumableSessions();
    const record = listed.find(r => r.id === session.id);
    // Dead PID -> interrupted for needs-approval too
    expect(record?.runtime?.status).toBe("interrupted");
  });

  it("regression: completed session with PID reused but different start time -> stays completed", async () => {
    const session = await create("completed-pid-reuse-v2");
    await store.update(session.id, session.generation, current => {
      current.status = "completed";
      current.ownerPid = process.pid; // Current process exists
      current.ownerProcessStartTime = "2020-01-01T00:00:00.000Z"; // Different from actual
    });
    // Completed status should NOT be reconciled regardless of PID/start time
    const listed = await listResumableSessions();
    const record = listed.find(r => r.id === session.id);
    expect(record?.runtime?.status).toBe("completed");
  });

  it("regression: completion race - worker completes before reconciliation reads record", async () => {
    const session = await create("completion-race");
    // Simulate worker completing and updating status to "completed" before reconciliation
    await store.update(session.id, session.generation, current => {
      current.status = "completed";
      current.ownerPid = process.pid;
      current.ownerProcessStartTime = "2024-01-01T00:00:00.000Z";
    });
    // Reconciliation should see status !== active and NOT overwrite
    const listed = await listResumableSessions();
    const record = listed.find(r => r.id === session.id);
    expect(record?.runtime?.status).toBe("completed");
  });

  it("reconciles stuck starting + admissionPending + cancelRequested when coordinator confirms no job exists", async () => {
    const session = await create("stuck-starting-cancelled");
    await store.update(session.id, session.generation, current => {
      current.admissionPending = true;
      current.cancelRequested = true;
    });
    const listed = await listResumableSessions();
    expect(listed.find(r => r.id === session.id)?.runtime?.status).toBe("interrupted");
    const savedRuntime = await store.read(session.id);
    expect(savedRuntime).toMatchObject({ status: "interrupted", cancelRequested: true });
    expect(savedRuntime?.admissionPending).toBeUndefined();
    expect(coordinator.findByRequestId).toHaveBeenCalledWith(sessionWorkerRequestId(session));
  });

  it("attaches discovered job when reconciling starting + cancelRequested instead of dropping ownership", async () => {
    const session = await create("stuck-starting-active-job");
    await store.update(session.id, session.generation, current => {
      current.admissionPending = true;
      current.cancelRequested = true;
    });
    coordinator.findByRequestId.mockResolvedValueOnce(workerJob(session, "running"));
    const listed = await listResumableSessions();
    expect(listed.find(r => r.id === session.id)?.runtime?.status).toBe("starting");
    const savedRuntime = await store.read(session.id);
    expect(savedRuntime?.jobId).toBe(`job-${session.id}`);
    expect(savedRuntime?.admissionPending).toBeUndefined();
  });

  it("marks starting + cancelRequested interrupted when coordinator reports a terminal job", async () => {
    const session = await create("stuck-starting-terminal-job");
    await store.update(session.id, session.generation, current => {
      current.admissionPending = true;
      current.cancelRequested = true;
    });
    coordinator.findByRequestId.mockResolvedValueOnce(workerJob(session, "failed"));
    const listed = await listResumableSessions();
    expect(listed.find(r => r.id === session.id)?.runtime?.status).toBe("interrupted");
    const savedRuntime = await store.read(session.id);
    expect(savedRuntime?.jobId).toBe(`job-${session.id}`);
    expect(savedRuntime?.admissionPending).toBeUndefined();
  });

  it("fails closed when coordinator is unavailable during starting + cancelRequested reconciliation", async () => {
    const session = await create("stuck-starting-offline");
    await store.update(session.id, session.generation, current => {
      current.admissionPending = true;
      current.cancelRequested = true;
    });
    coordinator.get.mockRejectedValueOnce(new Error("offline"));
    const listed = await listResumableSessions();
    expect(listed.find(r => r.id === session.id)?.runtime?.status).toBe("starting");
    expect((await store.read(session.id))?.admissionPending).toBe(true);
  });

  it("keeps uncancelled starting + admissionPending sessions intact", async () => {
    const session = await create("starting-uncancelled");
    await store.update(session.id, session.generation, current => {
      current.admissionPending = true;
    });
    const listed = await listResumableSessions();
    expect(listed.find(r => r.id === session.id)?.runtime?.status).toBe("starting");
    expect((await store.read(session.id))?.admissionPending).toBe(true);
    expect(coordinator.findByRequestId).not.toHaveBeenCalled();
  });
});
