import { readTranscriptPrefix } from "../config/session-transcript.js";
import { join } from "node:path";
import { warnSessionDiscovery } from "./approvals.js";
import { listSessions, loadSession, type SessionRecord } from "../config/history.js";
import { isInternalUserMessage } from "../agent/internal-prompts.js";
import { isTerminalLifecycle, type JobSummary } from "../background-jobs/types.js";
import { sessionWorkerRequestId } from "./launch.js";
import { SessionRuntimeStore, assertSessionRuntimeId, type SessionRuntimeRecord } from "./store.js";
import { readSessionSnapshot, readSessionListingSnapshot } from "./client.js";

/**
 * Check if a session's owner process is still alive.
 * Uses the same simple existence check as background-jobs Windows adapter.
 */
import { readProcessStartTimePosix } from "../background-jobs/platform/posix-common.js";
import { readProcessStartTimeWindows } from "../background-jobs/platform/windows-probe.js";

async function isSessionProcessAlive(pid: number, expectedStartTime?: string): Promise<"alive" | "dead" | "unknown"> {
  if (!pid) return "dead";
  try {
    process.kill(pid, 0);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "EPERM") return "alive";
    return "dead";
  }
  // PID exists; if we have expected start time, verify it matches
  if (expectedStartTime) {
    const actual = process.platform === "win32"
      ? await readProcessStartTimeWindows(pid)
      : await readProcessStartTimePosix(pid);
    if (!actual) return "unknown"; // Identity unavailable (probe failed); don't assume dead
    return actual === expectedStartTime ? "alive" : "dead";
  }
  return "alive";
}

/**
 * Reconcile a session that appears stuck in an active state with cancelRequested=true.
 * - If an owner PID is recorded and confirmed dead, mark it as "interrupted".
 * - If it is stuck in "starting" with no jobId or ownerPid (e.g. process exited or launch
 *   failed ambiguously after setting admissionPending), query the coordinator by requestId:
 *   attach the job if one exists, or mark it "interrupted" if no job was admitted.
 */
export async function reconcileSession(
  store: SessionRuntimeStore,
  record: SessionRuntimeRecord,
): Promise<SessionRuntimeRecord> {
  const activeStatuses = new Set(["starting", "running", "needs-approval"]);
  if (!activeStatuses.has(record.status) || !record.cancelRequested) {
    return record;
  }

  if (record.ownerPid) {
    const expectedPid = record.ownerPid;
    const expectedStartTime = record.ownerProcessStartTime;
    const alive = await isSessionProcessAlive(expectedPid, expectedStartTime);
    if (alive === "alive") return record;
    if (alive === "unknown") return record; // Cannot verify identity; don't mark interrupted

    // alive === "dead" - process confirmed dead
    // Re-validate inside the lock to prevent race with worker completion
    return store.update(record.id, record.generation, r => {
      if (!activeStatuses.has(r.status) || !r.cancelRequested || r.ownerPid !== expectedPid || r.ownerProcessStartTime !== expectedStartTime) {
        return; // Worker completed or state changed; don't overwrite
      }
      r.status = "interrupted";
      delete r.admissionPending;
      r.error ??= "Session process died after cancellation was requested";
    });
  }

  if (record.status !== "starting" || record.jobId) {
    return record;
  }

  let found: JobSummary | undefined;
  const requestId = sessionWorkerRequestId(record);
  try {
    const { getSharedCoordinator } = await import("../background-jobs-integration.js");
    const coordinator = await getSharedCoordinator();
    if (!coordinator.findByRequestId) return record;
    found = await coordinator.findByRequestId(requestId);
  } catch {
    return record; // Coordinator unavailable; fail closed and keep durable state.
  }

  if (found) {
    if (found.requestId !== requestId) return record;
    return store.update(record.id, record.generation, r => {
      if (r.status !== "starting" || r.jobId) return;
      r.jobId = found.jobId;
      delete r.admissionPending;
      if (isTerminalLifecycle(found.state)) {
        r.status = "interrupted";
        r.error ??= `Session worker ended (${found.state}) before recording completion.`;
      }
    });
  }

  // Coordinator confirmed no job was admitted for this cancelled starting generation.
  return store.update(record.id, record.generation, r => {
    if (r.status !== "starting" || !r.cancelRequested || r.jobId || r.ownerPid) {
      return; // Launch completed or state changed; don't overwrite
    }
    r.status = "interrupted";
    delete r.admissionPending;
    r.error ??= "Session launch was cancelled before a worker started.";
  });
}

/**
 * Runtime transcripts are authoritative, including empty, not-yet-saved conversations.
 *
 * `read` selects the snapshot strategy: load-time resumes use the full
 * {@link readSessionSnapshot}, while the resume picker passes
 * {@link readSessionListingSnapshot}, which records a worker the supervisor has
 * already recorded as ended but never polls live, and locks only to write.
 */
async function runtimeSession(
  store: SessionRuntimeStore,
  record: SessionRuntimeRecord,
  saved?: SessionRecord | null,
  read = readSessionSnapshot,
): Promise<SessionRecord> {
  // Reconcile stuck sessions before using them
  record = await reconcileSession(store, record);
  const snapshot = await read(record.id, store);
  record = snapshot.record;
  if (record.messages.some(message => !message || typeof message.role !== "string" || !Array.isArray(message.content) ||
      message.content.some(block => !block || typeof block.type !== "string" || (block.type === "text" && typeof block.text !== "string")))) {
    throw new Error(`Corrupt resumable session transcript: ${record.id}`);
  }
  const firstUser = record.messages.find(message => message.role === "user" && !isInternalUserMessage(message))
    ?? record.messages.find(message => message.role === "user");
  const text = firstUser?.sourceText ?? firstUser?.displayText ?? firstUser?.content
    .filter(block => block.type === "text").map(block => block.text).join(" ");
  const approvals = snapshot.approvals;
  return {
    ...saved,
    id: record.id,
    // A legacy session may receive its first runtime long after it was created.
    createdAt: saved?.createdAt ?? saved?.updatedAt ?? record.createdAt,
    model: record.model,
    provider: record.provider,
    bedrock: record.connection?.bedrock,
    ...(record.title ? { name: record.title } : {}),
    title: record.title ?? saved?.title ?? (text?.slice(0, 80) || "Empty session"),
    transcriptHead: record.transcriptHead, transcriptTailStart: record.transcriptTailStart, transcriptComplete: record.transcriptComplete,
    messages: record.messages,
    tokenUsage: record.tokenUsage ?? saved?.tokenUsage,
    // Attribution belongs to whichever totals are shown, never mixed across the two.
    usageAttribution: record.tokenUsage ? record.usageAttribution : saved?.usageAttribution,
    compacted: record.compacted,
    permissionMode: record.permissionMode,
    systemPrompt: record.systemPrompt, tools: record.tools,
    updatedAt: record.updatedAt,
    cwd: record.cwd,
    runtime: {
      generation: record.generation,
      status: record.status,
      pendingCount: approvals.filter(item => item.generation === record.generation).length,
      cwd: record.cwd,
    },
  };
}

/** Merge saved history with live executions without requiring a transcript save first. */
export async function listResumableSessions(idPrefix = ""): Promise<SessionRecord[]> {
  const store = new SessionRuntimeStore();
  const [saved, runtimes] = await Promise.all([listSessions(idPrefix), store.list(idPrefix)]);
  const sessions = new Map(saved.map(record => [record.id, record]));
  // Resolve every runtime concurrently rather than serially: the picker blocks
  // on this call, and each entry is independent disk work. A failed snapshot
  // must not hide healthy siblings or offer this runtime's stale saved
  // transcript, so failures delete the entry and warn without aborting the rest.
  const resolved = await Promise.all(runtimes.map(async record => {
    try { return { id: record.id, session: await runtimeSession(store, record, sessions.get(record.id), readSessionListingSnapshot) }; }
    catch (error) {
      await warnSessionDiscovery(join(store.directory(record.id), "runtime.json"), error);
      return { id: record.id, session: null };
    }
  }));
  for (const { id, session } of resolved) {
    if (session) sessions.set(id, session);
    else sessions.delete(id);
  }
  return [...sessions.values()].sort((a, b) =>
    Date.parse(b.updatedAt ?? b.createdAt) - Date.parse(a.updatedAt ?? a.createdAt));
}

/** Re-read the runtime at selection time rather than loading a stale saved transcript. */
export async function loadResumableSession(id: string): Promise<SessionRecord | null> {
  const saved = await loadSession(id);
  // Legacy history does not impose the runtime store's identifier constraints.
  let session = saved;
  const hydrate = async (record: SessionRecord | null) => record?.transcriptTailStart === undefined ? record
    : { ...record, transcriptPrefix: await readTranscriptPrefix(record.id, record.transcriptHead) };
  try { assertSessionRuntimeId(id); } catch { return hydrate(saved); }
  const store = new SessionRuntimeStore();
  const record = await store.read(id);
  if (record) session = await runtimeSession(store, record, saved);
  return hydrate(session);
}
