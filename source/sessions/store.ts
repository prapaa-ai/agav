import type { TranscriptCheckpoint } from "../config/session-transcript.js";
import { promises as fs } from "node:fs";
import { join, isAbsolute, resolve } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { getAgavDir, type PermissionMode, type EffortLevel, type AgavConfig } from "../config/config.js";
import type { SessionTokenUsage } from "../config/history.js";
import { BEDROCK_ROUTE_ERROR, sameBedrockRoute, type BedrockRoute } from "../config/bedrock.js";
import type { Message, ToolSchema } from "../providers/types.js";
import { createExclusive, readJsonIfExists, writeAtomic } from "../background-jobs/storage/atomic-file.js";
import { BackgroundJobError } from "../background-jobs/types.js";
import { withJobLock } from "../background-jobs/storage/single-writer-lock.js";
import { includesRecordedUsage } from "../utils/usage-attribution.js";
import { mapWithConcurrency } from "../utils/concurrency.js";

export type SessionRuntimeStatus = "starting" | "running" | "needs-approval" | "completed" | "failed" | "interrupted" | "cancelled";
export interface SessionSteer {
  id: string;
  target: string;
  directive: string;
  status: "pending" | "consumed" | "rejected";
  error?: string;
}
/** Only selected runtime settings belong here, never a Config object containing credentials. */
export interface SessionRuntimeRecord extends TranscriptCheckpoint {
  version: 1;
  id: string;
  generation: string;
  cwd: string;
  model: string;
  provider: AgavConfig["provider"];
  permissionMode: PermissionMode;
  backgroundPermissionMode: PermissionMode;
  permissionFloor?: PermissionMode;
  sandboxRequired: boolean;
  /** Absent only in legacy records; restore from trusted local config, never worker globals. */
  sandboxNetwork?: AgavConfig["sandboxNetwork"];
  effort?: EffortLevel;
  maxTokens?: number;
  /** Non-secret provider routing selected by the ongoing session. Headers/credentials are reloaded. */
  connection?: Pick<AgavConfig, "openaiApi" | "openaiBaseURL" | "openaiChatOutputLimitField" | "ollamaEndpoint" | "ollamaHost" | "ollamaPort" | "vertexAILocation">
    & { bedrock?: BedrockRoute };
  systemPrompt?: string;
  /** Component spans of `systemPrompt` for `/usage` attribution. */
  systemPromptSegments?: import("../utils/usage-attribution.js").PromptSegment[];
  /** Effective tool schemas sent to the provider (for SFT/distillation export). */
  tools?: ToolSchema[];
  allowedTools?: string[];
  hooks?: AgavConfig["hooks"];
  iterationsBudget?: { remaining: number; total: number };
  /** Display-only step limit recorded when this execution ends. */
  stepLimit?: number;
  compacted?: boolean;
  messages: Message[];
  toolCalls?: import("../components/tool-call-display.js").ToolCallInfo[];
  subagentStates?: import("../agent/subagent-types.js").SubagentProgress[];
  streamingText?: string;
  thinkingText?: string;
  title?: string;
  name?: string;
  tokenUsage?: SessionTokenUsage;
  /** `/usage` estimates paired with `tokenUsage`; numbers only. */
  usageAttribution?: import("../utils/usage-attribution.js").UsageAttribution;
  status: SessionRuntimeStatus;
  createdAt: string;
  updatedAt: string;
  jobId?: string;
  ownerPid?: number;
  ownerProcessStartTime?: string;
  cancelRequested?: boolean;
  cancelledSubagents?: string[];
  /** Generation-scoped durable steering inbox; target "main" is never a child broadcast. */
  steers?: SessionSteer[];
  closedSteerTargets?: string[];
  /** Persisted before coordinator start; until a job is attached, this intent must never be started again. */
  admissionPending?: true;
  error?: string;
}
export type CreateSessionRuntime = Omit<SessionRuntimeRecord, "version" | "id" | "generation" | "status" | "createdAt" | "updatedAt" | "messages" | "backgroundPermissionMode"> &
  Partial<Pick<SessionRuntimeRecord, "id" | "generation" | "messages" | "backgroundPermissionMode">>;
const STATUSES = new Set<string>(["starting", "running", "needs-approval", "completed", "failed", "interrupted", "cancelled"]);
const MODES = new Set<string>(["ask", "auto-accept", "deny-writes"]);
export function assertSessionRuntimeId(id: string): void {
  if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error(`Invalid session runtime id: ${id}`);
}
function validate(record: SessionRuntimeRecord, id: string): void {
  if (!record || record.version !== 1 || record.id !== id) throw new Error(`Invalid session runtime: ${id}`);
  assertSessionRuntimeId(record.id);
  assertSessionRuntimeId(record.generation);
  if (typeof record.cwd !== "string" || !isAbsolute(record.cwd) || typeof record.model !== "string" || typeof record.provider !== "string" ||
      !MODES.has(record.permissionMode) || !MODES.has(record.backgroundPermissionMode) || (record.permissionFloor !== undefined && !MODES.has(record.permissionFloor)) ||
      (record.sandboxNetwork !== undefined && record.sandboxNetwork !== "deny" && record.sandboxNetwork !== "allow") ||
      typeof record.sandboxRequired !== "boolean" || !STATUSES.has(record.status) || !Array.isArray(record.messages) ||
      typeof record.createdAt !== "string" || !Number.isFinite(Date.parse(record.createdAt)) ||
      typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt)) ||
      (record.ownerProcessStartTime !== undefined && typeof record.ownerProcessStartTime !== "string")) throw new Error(`Corrupt session runtime: ${id}`);
}

/** Files read at once by {@link SessionRuntimeStore.list} and `listSessions`. */
export const LIST_CONCURRENCY = 8;

// Shared across store instances; only the owning async stack may reenter.
const lockTails = new Map<string, Promise<void>>();
const lockContext = new AsyncLocalStorage<Set<string>>();

export class SessionRuntimeStore {
  constructor(readonly root = join(getAgavDir(), "session-runtimes")) {}
  directory(id: string): string { assertSessionRuntimeId(id); return join(this.root, id); }
  private path(id: string): string { return join(this.directory(id), "runtime.json"); }
  async lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    assertSessionRuntimeId(id);
    const key = resolve(this.directory(id));
    const held = lockContext.getStore();
    if (held?.has(key)) return fn();
    const previous = lockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((done) => { release = done; });
    lockTails.set(key, tail);
    try {
      await previous;
      await fs.mkdir(join(this.root, "locks"), { recursive: true, mode: 0o700 });
      // withJobLock fails immediately on contention. Retry acquisition, never the callback.
      for (let attempt = 0; ; attempt++) {
        let entered = false;
        try {
          return await withJobLock(this.root, id, async () => {
            entered = true;
            const next = new Set(held);
            next.add(key);
            try { return await lockContext.run(next, fn); }
            finally { next.delete(key); }
          });
        } catch (error) {
          if (entered || !(error instanceof BackgroundJobError) || error.code !== "lock-held" || attempt >= 99) throw error;
          await delay(25);
        }
      }
    } finally {
      release();
      if (lockTails.get(key) === tail) lockTails.delete(key);
    }
  }
  async read(id: string): Promise<SessionRuntimeRecord | undefined> {
    const record = await readJsonIfExists<SessionRuntimeRecord>(this.path(id));
    if (record !== undefined) validate(record, id);
    return record;
  }
  async create(input: CreateSessionRuntime, previousGeneration?: string, confirmedBedrockRoute?: BedrockRoute): Promise<SessionRuntimeRecord> {
    const now = new Date().toISOString();
    const record: SessionRuntimeRecord = { ...input, version: 1, id: input.id ?? randomUUID(), generation: input.generation ?? randomUUID(),
      backgroundPermissionMode: input.backgroundPermissionMode ?? input.permissionMode, messages: input.messages ?? [], status: "starting", createdAt: now, updatedAt: now };
    validate(record, record.id);
    await this.lock(record.id, async () => {
      if (previousGeneration !== undefined) {
        const previous = await this.read(record.id);
        if (!previous || previous.generation !== previousGeneration ||
            !["completed", "failed", "interrupted", "cancelled"].includes(previous.status)) {
          throw new Error(`Missing, stale or active session runtime generation: ${record.id}`);
        }
        if (record.generation === previousGeneration) throw new Error("A new execution requires a fresh generation.");
        if (previous.provider === "bedrock" && record.provider === "bedrock" &&
            !sameBedrockRoute(previous.connection?.bedrock, record.connection?.bedrock) &&
            !sameBedrockRoute(confirmedBedrockRoute, record.connection?.bedrock)) {
          throw new Error(BEDROCK_ROUTE_ERROR);
        }
        record.createdAt = previous.createdAt;
        record.title ??= previous.title;
        record.name ??= previous.name;
        // A continuation keeps its totals and their attribution together. The
        // launching client's pair (which may add local requests, such as
        // planning) replaces the previous one only if it includes all of it.
        if (record.tokenUsage === undefined || !includesRecordedUsage(record, previous)) {
          record.tokenUsage = previous.tokenUsage;
          record.usageAttribution = previous.usageAttribution;
        }
        await writeAtomic(this.path(record.id), JSON.stringify(record, null, 2) + "\n");
      } else if (!await createExclusive(this.path(record.id), JSON.stringify(record, null, 2) + "\n")) {
        throw new Error(`Session runtime already exists: ${record.id}`);
      }
    });
    return record;
  }
  /** Existing generations only; a stale writer cannot replace another execution. */
  async save(record: SessionRuntimeRecord): Promise<void> {
    validate(record, record.id);
    await this.lock(record.id, async () => {
      const current = await this.read(record.id);
      if (!current || current.generation !== record.generation) throw new Error(`Missing or stale session runtime generation: ${record.id}`);
      // Settlement and cancellation must leave no silently stranded accepted directives.
      for (const steer of record.steers ?? []) {
        if (steer.status !== "pending") continue;
        const child = record.subagentStates?.find(child => child.id === steer.target);
        if (!["starting", "running", "needs-approval"].includes(record.status) || record.cancelRequested ||
            record.closedSteerTargets?.includes(steer.target) || record.cancelledSubagents?.includes(steer.target) ||
            (steer.target !== "main" && child?.status !== "running")) {
          steer.status = "rejected";
          steer.error = "Steering recipient is no longer active.";
        }
      }
      record.updatedAt = new Date().toISOString();
      await writeAtomic(this.path(record.id), JSON.stringify(record, null, 2) + "\n");
    });
  }
  async update(id: string, generation: string, mutate: (record: SessionRuntimeRecord) => void | Promise<void>): Promise<SessionRuntimeRecord> {
    return this.lock(id, async () => {
      const record = await this.read(id);
      if (!record || record.generation !== generation) throw new Error(`Missing or stale session runtime generation: ${id}`);
      await mutate(record);
      if (record.id !== id || record.generation !== generation) throw new Error("Cannot change session runtime identity.");
      await this.save(record);
      return record;
    });
  }
  /** Corrupt individual entries are not discoverable as resumable sessions. Direct reads still throw. */
  async list(idPrefix = ""): Promise<SessionRuntimeRecord[]> {
    let entries: string[];
    try { entries = await fs.readdir(this.root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const ids = entries.filter(id => {
      try { assertSessionRuntimeId(id); } catch { return false; }
      return id !== "locks" && id.startsWith(idPrefix);
    });
    // Read a few runtimes at a time; results keep directory order before sorting.
    const results = await mapWithConcurrency(ids, LIST_CONCURRENCY, id => this.read(id).catch(() => undefined));
    const records = results.filter((record): record is SessionRuntimeRecord => record !== undefined);
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}
