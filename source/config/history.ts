import { readFile, readdir, unlink, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SessionExportContext } from "../agent/conversation.js";
import { checkpointTranscript, deleteTranscript, type TranscriptCheckpoint } from "./session-transcript.js";
import type { Message, ToolSchema } from "../providers/types.js";
import { LIST_CONCURRENCY, SessionRuntimeStore, assertSessionRuntimeId, type SessionRuntimeRecord, type SessionRuntimeStatus } from "../sessions/store.js";
import type { PermissionMode } from "./config.js";
import { getAgavDir } from "./config.js";
import { isInternalUserMessage } from "../agent/internal-prompts.js";
import { ensureDir } from "../utils/fs.js";
import { writeAtomic } from "../background-jobs/storage/atomic-file.js";
import { includesRecordedUsage, type UsageAttribution } from "../utils/usage-attribution.js";
import { submissionCarriesApiKey } from "../account/credential-input.js";
import { attachmentTileScanner } from "../utils/attachments.js";
import { mapWithConcurrency } from "../utils/concurrency.js";

export interface SessionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface SessionRecord extends SessionExportContext, TranscriptCheckpoint {
  id: string;
  createdAt: string;
  model: string;
  provider: string;
  title: string;
  name?: string;
  parentId?: string;
  /** This branch was created with inherited messages marked. */
  branchMarkers?: true;
  messages: Message[];
  tokenUsage?: SessionTokenUsage;
  /** `/usage` estimates paired with `tokenUsage`; numbers only, never prompt or tool-result text. */
  usageAttribution?: UsageAttribution;
  compacted?: boolean;
  runtime?: { generation: string; status: SessionRuntimeStatus; pendingCount: number; cwd: string };
  /**
   * Last activity time for saved sessions and runtime snapshots. Legacy history
   * may omit this field, so consumers fall back to `createdAt`. Surfaced by
   * {@link listResumableSessions} so the resume picker can sort by recency
   * without re-reading every runtime.
   */
  updatedAt?: string;
  /**
   * Working directory the session ran in. Sourced from the runtime record, so
   * it is absent for saved-only sessions that never produced a runtime; the
   * resume picker buckets those under an "unknown project" group.
   */
  cwd?: string;
  /**
   * The permission mode in force for this session, persisted so a resume
   * restores the mode the user was last running under instead of silently
   * falling back to the config default. Absent on sessions saved before this
   * field existed; resume treats that as "use the config default".
   */
  permissionMode?: PermissionMode;
  /** Effective system prompt used during this session (for SFT/distillation export). */
  systemPrompt?: string;
  /** Effective tool schemas sent to the model during this session (for SFT/distillation export). */
  tools?: ToolSchema[];
  /** Unsent composer text saved on exit, detach, or session switch; never holds API keys. */
  draft?: string;
}

/**
 * Return a persistable composer draft, or `undefined` if empty or carrying an API key.
 * Attachment tile placeholders (e.g. `<<Pasted #1 · ...>>`) are stripped because
 * attachments themselves are not persisted across sessions.
 */
export function sanitizeDraft(draft: string | null | undefined): string | undefined {
  if (!draft) return undefined;
  if (submissionCarriesApiKey(draft)) return undefined;
  const cleaned = draft.replace(attachmentTileScanner(), "");
  if (!cleaned.trim()) return undefined;
  return cleaned;
}

/** Resolve the directory where serialized chat sessions are stored on disk. */
function getHistoryDir(): string {
  return join(getAgavDir(), "history");
}

/** Generate a stable opaque session id for filenames and resume lookups. */
function generateId(): string {
  return crypto.randomUUID();
}

/** Derive a short human-readable title from the first user message in a session. */
function extractTitle(messages: Message[]): string {
  // A session whose history was compacted starts with the summary the agent
  // wrote, not with anything the user said — titling it from that names the
  // session after its own boilerplate.
  const firstUser = messages.find((m) => m.role === "user" && !isInternalUserMessage(m))
    ?? messages.find((m) => m.role === "user");
  if (!firstUser) return "Empty session";
  if (firstUser.sourceText) return firstUser.sourceText.slice(0, 80);
  if (firstUser.displayText) return firstUser.displayText.slice(0, 80);
  const text = firstUser.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join(" ");
  return text.slice(0, 80) || "Empty session";
}

/** Legacy history IDs may contain dots or spaces, but must remain a single filename. */
function historyPath(id: string): string {
  if (!id || /[/\\\0]/.test(id) || id === "." || id === "..") throw new Error(`Invalid session id: ${id}`);
  return join(getHistoryDir(), `${id}.json`);
}

function supportsRuntime(id: string): boolean {
  try { assertSessionRuntimeId(id); return true; } catch { return false; }
}

/** Reject malformed history without changing the saved file. */
function isSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id || typeof record.title !== "string" ||
      typeof record.model !== "string" || typeof record.provider !== "string" || !Array.isArray(record.messages)) return false;
  if (["name", "parentId", "createdAt", "updatedAt", "cwd", "draft"].some(key =>
    record[key] !== undefined && typeof record[key] !== "string")) return false;
  return record.messages.every((message: unknown) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return false;
    const item = message as Record<string, unknown>;
    return typeof item.role === "string" && Array.isArray(item.content) && item.content.every((block: unknown) => {
      if (!block || typeof block !== "object" || Array.isArray(block)) return false;
      const content = block as Record<string, unknown>;
      return typeof content.type === "string" &&
        (content.text === undefined || typeof content.text === "string") &&
        (content.toolResult === undefined || typeof content.toolResult === "string");
    });
  });
}

const terminal = (status: SessionRuntimeStatus) => ["completed", "failed", "interrupted", "cancelled"].includes(status);

/** Serialize history mutation with runtime creation, checkpoints, rename and deletion. */
async function withRuntimeLock<T>(id: string, fn: (store?: SessionRuntimeStore) => Promise<T>): Promise<T> {
  historyPath(id);
  if (!supportsRuntime(id)) return fn();
  const store = new SessionRuntimeStore();
  return store.lock(id, () => fn(store));
}

export async function saveSession(
  messages: Message[],
  model: string,
  provider: string,
  existingId?: string,
  tokenUsage?: SessionTokenUsage,
  compacted?: boolean,
  name?: string,
  parentId?: string,
  permissionMode?: PermissionMode,
  branchMarkers?: true,
  usageAttribution?: UsageAttribution,
  exportContext?: SessionExportContext,
  draft?: string | null,
): Promise<string> {
  const id = existingId ?? generateId();
  return withRuntimeLock(id, async store => {
    const runtime = await store?.read(id);
    // Only generation-fenced worker checkpoints may mirror an active execution.
    if (runtime && !terminal(runtime.status)) return id;
    const existing = existingId ? await loadSession(existingId) : null;
    const sessionName = name ?? runtime?.name ?? existing?.name ?? runtime?.title;
    const branchParentId = parentId ?? existing?.parentId;
    const recordedBranchMarkers = branchMarkers ?? existing?.branchMarkers;
    // An explicit mode wins; otherwise the runtime is authoritative, then saved history.
    const effectivePermissionMode = permissionMode ?? runtime?.permissionMode ?? existing?.permissionMode;
    const effectiveSystemPrompt = exportContext?.systemPrompt ?? runtime?.systemPrompt ?? existing?.systemPrompt;
    const effectiveTools = exportContext?.tools ?? runtime?.tools ?? existing?.tools;
    const effectiveDraft = draft === undefined ? sanitizeDraft(existing?.draft) : sanitizeDraft(draft);
    let transcript = await checkpointTranscript(id, exportContext);
    // A metadata-only save may omit the export view. Reuse the checkpoint
    // only for the same retained messages; never pair it with a different tail.
    const previous = runtime ?? existing;
    if (exportContext?.transcriptComplete === undefined && exportContext?.transcriptTailStart === undefined && previous &&
        (previous.transcriptComplete !== undefined || previous.transcriptTailStart !== undefined)) {
      transcript = isDeepStrictEqual(messages, previous.messages)
        ? { transcriptHead: previous.transcriptHead, transcriptTailStart: previous.transcriptTailStart,
            transcriptComplete: previous.transcriptComplete }
        : { ...transcript, transcriptComplete: false };
    }
    const now = new Date().toISOString();
    const record: SessionRecord = {
      id, createdAt: existing?.createdAt ?? existing?.updatedAt ?? runtime?.createdAt ?? now, updatedAt: now, model, provider,
      title: sessionName ?? extractTitle(messages),
      ...(sessionName ? { name: sessionName } : {}),
      ...(branchParentId ? { parentId: branchParentId } : {}),
      ...(recordedBranchMarkers ? { branchMarkers: recordedBranchMarkers } : {}),
      messages, tokenUsage, compacted, ...transcript,
      ...(usageAttribution ? { usageAttribution } : {}),
      ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
      ...(effectiveSystemPrompt !== undefined ? { systemPrompt: effectiveSystemPrompt } : {}),
      ...(effectiveTools !== undefined ? { tools: effectiveTools } : {}),
      ...(effectiveDraft !== undefined ? { draft: effectiveDraft } : {}),
    };
    await writeAtomic(historyPath(id), JSON.stringify(record, null, 2));
    // Local continuations may update a terminal snapshot, never a live owner.
    if (runtime && terminal(runtime.status)) {
      await store!.update(id, runtime.generation, current => {
        Object.assign(current, transcript);
        current.messages = messages;
        current.compacted = compacted;
        current.tokenUsage = tokenUsage;
        current.usageAttribution = usageAttribution;
        current.model = model;
        if (["anthropic", "openai", "openrouter", "nvidia", "deepseek", "ollama", "gemini", "vertex-ai"].includes(provider)) {
          current.provider = provider as typeof current.provider;
        }
        current.title = record.title;
        current.name = sessionName;
        if (effectivePermissionMode) current.permissionMode = effectivePermissionMode;
        if (effectiveSystemPrompt !== undefined) current.systemPrompt = effectiveSystemPrompt;
        if (effectiveTools !== undefined) current.tools = effectiveTools;
      });
    }
    return id;
  });
}

/** Persist or clear only the unsent composer draft when a history record already exists. */
export async function saveSessionDraft(id: string, draft: string | null | undefined): Promise<void> {
  const sanitized = sanitizeDraft(draft);
  await withRuntimeLock(id, async () => {
    // Follow renameSession's pattern: the runtime remains authoritative for worker-owned
    // sessions; only mirror the draft when a history record already exists.
    const existing = await loadSession(id);
    if (!existing) return;
    if (existing.draft === sanitized) return;
    const { draft: _prev, ...rest } = existing;
    const updated: SessionRecord = sanitized !== undefined ? { ...rest, draft: sanitized } : rest;
    await writeAtomic(historyPath(id), JSON.stringify(updated, null, 2));
  });
}

/** Change terminal policy only, preserving the authoritative worker transcript and generation. */
export async function saveSessionPermissionMode(id: string, generation: string, mode: PermissionMode): Promise<void> {
  const store = new SessionRuntimeStore();
  await store.lock(id, async () => {
    const runtime = await store.read(id);
    if (!runtime || runtime.generation !== generation) throw new Error(`Missing or stale session runtime generation: ${id}`);
    // A live worker owns its policy as well as its transcript. Local choices apply to its continuation.
    if (!terminal(runtime.status)) return;
    const { clampPermissionMode } = await import("./org-config.js");
    const updated = await store.update(id, generation, current => {
      current.permissionMode = clampPermissionMode(mode, current.permissionFloor);
    });
    await saveSessionRuntime(updated, store);
  });
}

/**
 * Record usage added locally (for example by `/compact` or a skill) after a
 * worker finished, so resuming does not lose it. Fenced by generation; a live
 * worker owns its totals, and a pair that does not include the recorded one is
 * stale and ignored.
 */
export async function saveSessionUsage(id: string, generation: string, tokenUsage: SessionTokenUsage, usageAttribution?: UsageAttribution): Promise<void> {
  const store = new SessionRuntimeStore();
  await store.lock(id, async () => {
    const runtime = await store.read(id);
    if (!runtime || runtime.generation !== generation) throw new Error(`Missing or stale session runtime generation: ${id}`);
    if (!terminal(runtime.status) || !includesRecordedUsage({ tokenUsage, usageAttribution }, runtime)) return;
    const updated = await store.update(id, generation, current => {
      current.tokenUsage = tokenUsage;
      current.usageAttribution = usageAttribution;
    });
    await saveSessionRuntime(updated, store);
  });
}

/** Worker-owned history mirror. Fenced by generation; never writes the runtime. */
export async function saveSessionRuntime(record: SessionRuntimeRecord, store = new SessionRuntimeStore()): Promise<string> {
  return store.lock(record.id, async () => {
    const current = await store.read(record.id);
    if (!current || current.generation !== record.generation) throw new Error(`Missing or stale session runtime generation: ${record.id}`);
    const existing = await loadSession(record.id);
    // A rename may have happened since the worker obtained its snapshot.
    const name = current.name ?? existing?.name ?? current.title;
    const saved: SessionRecord = {
      ...existing,
      // The original history createdAt is authoritative: a resumed session gets
      // a fresh runtime whose own createdAt is the resume time, which must not
      // overwrite the session's true creation date (it would wrongly jump the
      // session to the top of a sort-by-created view).
      id: record.id, createdAt: existing?.createdAt ?? existing?.updatedAt ?? record.createdAt, updatedAt: record.updatedAt, model: record.model, provider: record.provider,
      title: name ?? extractTitle(record.messages),
      ...(name ? { name } : {}),
      transcriptHead: record.transcriptHead, transcriptTailStart: record.transcriptTailStart, transcriptComplete: record.transcriptComplete,
      messages: record.messages, compacted: record.compacted, tokenUsage: record.tokenUsage,
      usageAttribution: record.usageAttribution,
      permissionMode: current.permissionMode,
      systemPrompt: record.systemPrompt, tools: record.tools,
    };
    await writeAtomic(historyPath(record.id), JSON.stringify(saved, null, 2));
    return record.id;
  });
}

interface CachedSession {
  mtimeMs: number;
  size: number;
  /** `Date.now()` before the file was read; see {@link listSessions}. */
  readAt: number;
  record: SessionRecord | null;
}

/**
 * Parsed history files from earlier {@link listSessions} calls, keyed by path,
 * in least-recently-used order (oldest first). See {@link setCachedSession}
 * for when entries are evicted.
 */
const sessionCache = new Map<string, CachedSession>();
/** Sum of the cached files' on-disk `size`. */
let sessionCacheBytes = 0;
/**
 * Default cap on {@link sessionCacheBytes}. Files that don't fit are not cached;
 * changed or deleted files free their space.
 */
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
let maxCacheBytes = MAX_CACHE_BYTES;

/** Change the session cache cap (for tests); returns the previous cap. */
export function setSessionCacheMaxBytes(bytes = MAX_CACHE_BYTES): number {
  const previous = maxCacheBytes;
  maxCacheBytes = bytes;
  trimSessionCache();
  return previous;
}

/** Total on-disk size of the cached session files (for tests). */
export function getSessionCacheBytes(): number {
  return sessionCacheBytes;
}

function deleteCachedSession(path: string): void {
  const cached = sessionCache.get(path);
  if (!cached) return;
  sessionCacheBytes -= cached.size;
  sessionCache.delete(path);
}

/** Mark a cache hit as most recently used. */
function touchCachedSession(path: string, entry: CachedSession): void {
  sessionCache.delete(path);
  sessionCache.set(path, entry);
}

/**
 * Cache `entry` if it fits under the cap. Entries outside `keep` (the files of
 * the listing in progress) are evicted least-recently-used first to make room;
 * in practice that only happens when the history directory changes, since every
 * cached file of the current directory is in `keep`. Otherwise the cache admits
 * files until full and then keeps that stable subset, so a history larger than
 * the cap doesn't evict every file before its next use.
 */
function setCachedSession(path: string, entry: CachedSession, keep: ReadonlySet<string>): void {
  deleteCachedSession(path);
  for (const old of sessionCache.keys()) {
    if (sessionCacheBytes + entry.size <= maxCacheBytes) break;
    if (!keep.has(old)) deleteCachedSession(old);
  }
  if (sessionCacheBytes + entry.size > maxCacheBytes) return;
  sessionCache.set(path, entry);
  sessionCacheBytes += entry.size;
}

function trimSessionCache(): void {
  for (const path of sessionCache.keys()) {
    if (sessionCacheBytes <= maxCacheBytes) break;
    deleteCachedSession(path);
  }
}

/** Freeze a cached record so tests catch callers that mutate shared nested fields. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * List saved sessions, newest first. Malformed or unreadable files are skipped.
 *
 * Parsed files are cached in-process by path, `mtimeMs` and `size`; later calls
 * `stat` every file and re-parse only new or changed ones. The cache holds at
 * most {@link MAX_CACHE_BYTES} of files (by on-disk size): it admits files
 * until the cap is reached, and changed or deleted files free their space.
 * Further files are parsed on every call without being cached. Cached files of
 * another history directory are evicted, least recently used first, to make room. A
 * cached entry is reused only if the file's mtime was at least
 * {@link MTIME_SLACK_MS} older than the moment it was read, so a same-size
 * rewrite within the same coarse mtime tick (HFS+, ext3, FAT, some network
 * mounts) is never served stale.
 * Known gap: a file replaced by different content of the same size whose mtime
 * is set back to an older value, or kept from the source (`rsync -a`, `cp -p`,
 * a backup restore, dotfile or cloud sync), still matches its cached `mtimeMs`
 * and `size` and is served stale until it changes again or the process restarts.
 * Callers receive shallow copies; nested fields such as `messages` are shared
 * with the cache and must not be mutated (they are frozen under Vitest).
 */
export async function listSessions(): Promise<SessionRecord[]> {
  const dir = getHistoryDir();
  try {
    await ensureDir(dir);
    const files = await readdir(dir);
    const jsonFiles = files.filter((f) => f.endsWith(".json"));
    const paths = new Set(jsonFiles.map((file) => join(dir, file)));
    for (const path of sessionCache.keys()) {
      if (dirname(path) === dir && !paths.has(path)) deleteCachedSession(path);
    }

    const sessions = await mapWithConcurrency(jsonFiles, LIST_CONCURRENCY, async (file) => {
      const path = join(dir, file);
      try {
        const { mtimeMs, size } = await stat(path);
        const cached = sessionCache.get(path);
        if (cached && cached.mtimeMs === mtimeMs && cached.size === size && mtimeMs + MTIME_SLACK_MS < cached.readAt) {
          touchCachedSession(path, cached);
          return cached.record && { ...cached.record };
        }
        const readAt = Date.now();
        const raw = await readFile(path, "utf-8");
        let record: SessionRecord | null = null;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isSessionRecord(parsed)) record = parsed;
        } catch { /* malformed: cached as skipped until the file changes */ }
        // Freeze only under Vitest: a caller that mutates shared nested fields fails
        // in tests, without a full object walk (or a user-facing crash) in production.
        if (record && process.env.VITEST) deepFreeze(record);
        setCachedSession(path, { mtimeMs, size, readAt, record }, paths);
        return record && { ...record };
      } catch {
        deleteCachedSession(path);
        return null;
      }
    });

    return sessions
      .filter((s): s is SessionRecord => s !== null)
      .sort((a, b) => sessionTime(b) - sessionTime(a));
  } catch {
    return [];
  }
}

/** Sort key shared by {@link listSessions} and {@link findLatestSession}. */
function sessionTime(session: SessionRecord): number {
  return new Date(session.updatedAt ?? session.createdAt).getTime();
}

/** Covers filesystems that store mtime at 1-2 s resolution (HFS+, ext3, FAT). */
const MTIME_SLACK_MS = 2_000;

/**
 * Return the record `listSessions()[0]` would return, without parsing every
 * transcript. Files are read newest-modified first, and reading stops once no
 * unread file can be newer: every write stamps `updatedAt`/`createdAt` before
 * the file is written, so a file's recorded time never exceeds its mtime
 * (within {@link MTIME_SLACK_MS}). Files whose mtime does not reflect their
 * last save, such as history restored with old mtimes or copied or synced
 * between machines (dotfile sync, backups, `cp` without `-p`, cloud-synced
 * homes), can make this pick a different session than `listSessions()[0]`.
 * Malformed or unreadable files are skipped, as in `listSessions()`.
 */
export async function findLatestSession(): Promise<SessionRecord | null> {
  const dir = getHistoryDir();
  try {
    await ensureDir(dir);
    const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
    const stats = await Promise.all(files.map(async (file, index) => {
      try { return { file, index, mtime: (await stat(join(dir, file))).mtimeMs }; }
      catch { return null; }
    }));
    const candidates = stats
      .filter((s): s is { file: string; index: number; mtime: number } => s !== null)
      .sort((a, b) => b.mtime - a.mtime || a.index - b.index);
    let best: { session: SessionRecord; time: number; index: number } | null = null;
    for (const candidate of candidates) {
      if (best && candidate.mtime + MTIME_SLACK_MS < best.time) break;
      let parsed: unknown;
      try { parsed = JSON.parse(await readFile(join(dir, candidate.file), "utf-8")); }
      catch { continue; }
      if (!isSessionRecord(parsed)) continue;
      const time = sessionTime(parsed);
      // Ties keep directory order, matching the stable sort in listSessions().
      if (!best || time > best.time || (time === best.time && candidate.index < best.index)) {
        best = { session: parsed, time, index: candidate.index };
      }
    }
    return best?.session ?? null;
  } catch {
    return null;
  }
}

export async function deleteSession(id: string): Promise<boolean> {
  return withRuntimeLock(id, async store => {
    const runtime = await store?.read(id);
    if (runtime && !terminal(runtime.status)) return false;
    let removedHistory = false;
    try { await unlink(historyPath(id)); removedHistory = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (runtime) await rm(store!.directory(id), { recursive: true, force: true });
    await deleteTranscript(id);
    return removedHistory || runtime !== undefined;
  });
}

/** Rename metadata without overwriting a worker-owned transcript. */
export async function renameSession(id: string, name: string): Promise<SessionRecord | null> {
  const trimmedName = name.trim();
  if (!trimmedName) return null;
  return withRuntimeLock(id, async store => {
    const runtime = await store?.read(id);
    const saved = await loadSession(id);
    if (!runtime && !saved) return null;
    if (runtime) {
      const updated = await store!.update(id, runtime.generation, current => { current.title = trimmedName; current.name = trimmedName; });
      // The runtime remains authoritative. Only mirror metadata when history already exists.
      if (saved) await writeAtomic(join(getHistoryDir(), `${id}.json`), JSON.stringify({ ...saved, title: trimmedName, name: trimmedName }, null, 2));
      const { listPendingApprovals } = await import("../sessions/approvals.js");
      const pendingCount = (await listPendingApprovals(store!, id)).length;
      return { ...saved, id, createdAt: saved?.createdAt ?? saved?.updatedAt ?? updated.createdAt, model: updated.model, provider: updated.provider,
        title: trimmedName, name: trimmedName, messages: updated.messages, compacted: updated.compacted, tokenUsage: updated.tokenUsage ?? saved?.tokenUsage,
        usageAttribution: updated.tokenUsage ? updated.usageAttribution : saved?.usageAttribution,
        updatedAt: updated.updatedAt, cwd: updated.cwd,
        runtime: { generation: updated.generation, status: updated.status, pendingCount, cwd: updated.cwd } };
    }
    const now = new Date().toISOString();
    const renamed: SessionRecord = { ...saved!, name: trimmedName, title: trimmedName,
      createdAt: saved!.createdAt ?? saved!.updatedAt ?? now, updatedAt: now };
    await writeAtomic(join(getHistoryDir(), `${id}.json`), JSON.stringify(renamed, null, 2));
    return renamed;
  });
}

export async function loadSession(id: string): Promise<SessionRecord | null> {
  try {
    const filePath = historyPath(id);
    const raw = await readFile(filePath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    return isSessionRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
