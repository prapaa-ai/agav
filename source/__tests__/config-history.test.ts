import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../config/config.js";
import { deleteSession, listSessions, loadSession, renameSession, saveSession, saveSessionRuntime } from "../config/history.js";
import { ConversationState } from "../agent/conversation.js";
import { branchCommand } from "../commands/branch.js";
import { historyCommand } from "../commands/history.js";
import { exportCommand } from "../commands/export.js";
import type { CommandContext } from "../commands/types.js";
import { loadResumableSession } from "../sessions/history.js";
import { SessionRuntimeStore } from "../sessions/store.js";
import type { Message } from "../providers/types.js";

let root: string;
let store: SessionRuntimeStore;
const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Worker question" }] }];
const tokens = { inputTokens: 12, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 2 };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agav-config-history-"));
  vi.spyOn(config, "getAgavDir").mockReturnValue(root);
  store = new SessionRuntimeStore();
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
const create = () => store.create({ cwd: root, model: "worker-model", provider: "anthropic", permissionMode: "ask", sandboxRequired: false, messages, tokenUsage: tokens });

describe("history persistence", () => {
  it("skips invalid saved records while preserving healthy legacy history", async () => {
    const dir = join(root, "history");
    await mkdir(dir, { recursive: true });
    const older = { id: "older", title: "Older", model: "model", provider: "openai", messages, createdAt: "2024-01-01" };
    const newer = { id: "newer", title: "Newer", model: "model", provider: "openai", messages: [], updatedAt: "2025-01-01" };
    const legacy = { id: "legacy", title: "Legacy", model: "model", provider: "openai", messages: [] };
    const invalid: unknown[] = [null, [], 1, "record", {}, { ...older, id: 1 }, { ...older, title: null },
      { ...older, model: 1 }, { ...older, provider: [] }, { ...older, messages: {} },
      { ...older, messages: [null] }, { ...older, messages: [{ role: "user", content: [null] }] },
      { ...older, name: 1 }];
    const entries = [older, newer, legacy, ...invalid];
    for (const [index, entry] of entries.entries()) {
      await writeFile(join(dir, `${index}.json`), JSON.stringify(entry));
    }
    await writeFile(join(dir, "bad.json"), "not json");

    const listed = await listSessions();
    expect(listed.filter(s => s.id !== "legacy").map(s => s.id)).toEqual(["newer", "older"]);
    expect(listed).toContainEqual(legacy);
    for (let index = 3; index < entries.length; index++) {
      expect(await loadSession(String(index))).toBeNull();
      expect(await readFile(join(dir, `${index}.json`), "utf8")).toBe(JSON.stringify(entries[index]));
    }
    expect(await loadSession("bad")).toBeNull();
    expect(await readFile(join(dir, "bad.json"), "utf8")).toBe("not json");
    expect(await historyCommand.execute("list", {} as CommandContext)).toMatchObject({
      text: expect.stringContaining("Newer"),
    });
  });

  it("marks messages in the saved and active fork without changing the parent", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("Parent question");
    conversation.addAssistantMessage([{ type: "text", text: "Parent answer" }]);
    const original = conversation.getMessages();
    const parentId = await saveSession(original, "model", "openai");
    const activateSession = vi.fn();
    const context = {
      conversation,
      currentSessionId: parentId,
      config: { model: "model", provider: "openai" },
      getDebugState: () => ({ tokenUsage: tokens }),
      activateSession,
    } as unknown as CommandContext;

    await branchCommand.execute("experiment", context);

    expect(activateSession).toHaveBeenCalledOnce();
    const [id] = activateSession.mock.calls[0];
    expect(id).not.toBe(parentId);
    expect(await loadSession(id)).toMatchObject({
      id, parentId, branchMarkers: true, name: "experiment",
      messages: original.map(message => ({ ...message, inherited: true })),
    });
    expect(conversation.getMessages()).toEqual((await loadSession(id))?.messages);
    expect(await loadSession(parentId)).toMatchObject({ messages: original });
    expect(original.every(message => message.inherited === undefined)).toBe(true);
  });

  it("keeps sibling branches grouped after their parent is deleted", async () => {
    const parentId = await saveSession(messages, "model", "openai");
    const first = await saveSession(messages, "model", "openai", undefined, tokens, false, "first", parentId, undefined, true);
    const second = await saveSession(messages, "model", "openai", undefined, tokens, false, "second", parentId, undefined, true);
    const unrelated = await saveSession(messages, "model", "openai", undefined, tokens, false, "unrelated", "other-missing", undefined, true);
    expect(await deleteSession(parentId)).toBe(true);

    const list = async (currentSessionId: string) =>
      ((await branchCommand.execute("", { currentSessionId } as CommandContext)) as { text: string }).text;
    const fromFirst = await list(first);
    expect(fromFirst).toContain(`* ${first.slice(0, 8)}`);
    expect(fromFirst).toContain(second.slice(0, 8));
    expect(fromFirst).not.toContain(unrelated.slice(0, 8));
    expect(await list(second)).toContain(first.slice(0, 8));
    const fromUnrelated = await list(unrelated);
    expect(fromUnrelated).not.toContain(first.slice(0, 8));
    expect(fromUnrelated).not.toContain(second.slice(0, 8));
    expect(await loadSession(parentId)).toBeNull();
    expect(await loadSession(first)).toMatchObject({ parentId });
  });

  it("keeps branch markers through continued saves, worker checkpoints and resumed compaction", async () => {
    const inherited = { ...messages[0]!, inherited: true as const };
    const id = await saveSession([inherited], "model", "openai", undefined, tokens, false, "Branch", "parent", undefined, true);
    await saveSession([inherited, ...messages], "model", "openai", id);
    const saved = (await loadSession(id))!;
    expect(saved).toMatchObject({ branchMarkers: true, parentId: "parent", messages: [inherited, ...messages] });

    const runtime = await store.create({
      id, cwd: root, model: "model", provider: "openai", permissionMode: "ask",
      sandboxRequired: false, messages: saved.messages,
    });
    await saveSessionRuntime(runtime, store);
    expect(await loadSession(id)).toMatchObject({ branchMarkers: true, messages: saved.messages });

    const conversation = new ConversationState();
    conversation.setMessages(saved.messages);
    for (let turn = 0; turn < 2; turn++) {
      conversation.addUserMessage(`New branch question ${turn}`);
      conversation.addAssistantMessage([{ type: "text", text: "New branch answer" }]);
    }
    expect(await conversation.compactIfNeeded(true)).toMatchObject({ compacted: true, droppedCount: 2 });
    const retained = conversation.getMessages();
    expect(retained.every(message => message.inherited === undefined)).toBe(true);
    const completed = await store.update(id, runtime.generation, current => {
      current.status = "completed";
      current.compacted = true;
      current.messages = retained;
    });
    await saveSessionRuntime(completed, store);
    expect(await loadResumableSession(id)).toMatchObject({
      branchMarkers: true, parentId: "parent", compacted: true, messages: retained,
    });
  });

  it("exports only new messages from a resumed nested branch", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const conversation = new ConversationState();
    conversation.addUserMessage("ROOT_PRIVATE_SENTINEL");
    const context = {
      conversation,
      currentSessionId: await saveSession(conversation.getMessages(), "model", "openai"),
      config: { model: "model", provider: "openai" },
      getDebugState: () => ({ tokenUsage: tokens }),
      activateSession: (id: string) => { context.currentSessionId = id; },
    } as unknown as CommandContext;
    await branchCommand.execute("first", context);
    conversation.addUserMessage("PARENT_BRANCH_PRIVATE_SENTINEL");
    await branchCommand.execute("second", context);
    const id = context.currentSessionId!;

    expect(await exportCommand.execute("json --branch-only", context)).toMatchObject({
      text: "No new branch messages to export.",
    });
    expect(await readdir(root)).not.toEqual(expect.arrayContaining([expect.stringMatching(/\.json$/)]));

    conversation.addUserMessage("Nested branch question");
    conversation.addAssistantMessage([{ type: "text", text: "Nested branch answer" }]);
    await saveSession(conversation.getMessages(), "model", "openai", id);
    const resumed = (await loadResumableSession(id))!;
    const restored = new ConversationState();
    restored.setMessages(resumed.messages, resumed.compacted);
    await exportCommand.execute("json --branch-only", { ...context, conversation: restored });

    const path = (await readdir(root)).find(file => file.endsWith(".json"));
    expect(path).toBeDefined();
    const exported = await readFile(join(root, path!), "utf-8");
    expect(exported).not.toContain("PRIVATE_SENTINEL");
    expect(JSON.parse(exported)).toMatchObject({
      sessionId: id, scope: "branch-only", messages: resumed.messages.slice(2),
    });
  });

  it("supports legacy dotted ids without reading or locking the runtime store", async () => {
    const read = vi.spyOn(SessionRuntimeStore.prototype, "read");
    const lock = vi.spyOn(SessionRuntimeStore.prototype, "lock");
    await saveSession(messages, "legacy", "provider", "legacy.session.1");
    expect(await loadSession("legacy.session.1")).toMatchObject({ model: "legacy" });
    expect(await renameSession("legacy.session.1", "Renamed")).toMatchObject({ name: "Renamed" });
    expect(await deleteSession("legacy.session.1")).toBe(true);
    expect(await deleteSession("legacy.session.1")).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
  });

  it("rejects traversal instead of accessing files outside history", async () => {
    await expect(saveSession(messages, "model", "provider", "../escaped")).rejects.toThrow(/Invalid/);
    await expect(deleteSession("../escaped")).rejects.toThrow(/Invalid/);
    expect(await loadSession("../escaped")).toBeNull();
  });

  it("mirrors active worker snapshots for ordinary history list/load callers without changing runtime", async () => {
    const record = await create();
    await saveSessionRuntime(record);
    expect(await loadSession(record.id)).toMatchObject({ messages, tokenUsage: tokens, model: record.model });
    expect(await listSessions()).toEqual([await loadSession(record.id)]);
    expect(await store.read(record.id)).toEqual(record);
    const next = await store.update(record.id, record.generation, current => { current.messages = []; current.tokenUsage = { ...tokens, outputTokens: 9 }; });
    await saveSessionRuntime(next);
    expect(await loadSession(record.id)).toMatchObject({ messages: [], tokenUsage: { ...tokens, outputTokens: 9 } });
    expect(await store.read(record.id)).toEqual(next);
  });

  it("keeps renamed metadata and parent lineage across worker checkpoints and generations", async () => {
    const record = await create();
    // Seed ordinary saved metadata before this execution becomes worker-owned.
    await store.update(record.id, record.generation, current => { current.status = "completed"; });
    await saveSession(messages, record.model, record.provider, record.id, tokens, undefined, "Original", "parent");
    await store.update(record.id, record.generation, current => { current.status = "running"; });
    await renameSession(record.id, "New name");
    await saveSessionRuntime(record);
    expect(await loadSession(record.id)).toMatchObject({ title: "New name", name: "New name", parentId: "parent", tokenUsage: tokens });
    expect(await store.read(record.id)).toMatchObject({ title: "New name", name: "New name" });
    await store.update(record.id, record.generation, current => { current.status = "completed"; });
    const next = await store.create({ id: record.id, cwd: root, model: record.model, provider: record.provider, permissionMode: "ask", sandboxRequired: false }, record.generation);
    expect(next).toMatchObject({ name: "New name", tokenUsage: tokens });
    await expect(saveSessionRuntime(record)).rejects.toThrow(/stale/);
    expect(await loadSession(record.id)).toMatchObject({ name: "New name" });
  });

  it.each([false, true])("returns updated runtime metadata after rename (saved history: %s)", async (withHistory) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
      const record = await create();
      if (withHistory) {
        await saveSessionRuntime(record);
        const saved = await loadSession(record.id);
        await writeFile(join(root, "history", `${record.id}.json`), JSON.stringify({
          ...saved, updatedAt: record.updatedAt, cwd: "stale-project",
        }));
      }
      vi.setSystemTime(new Date("2024-01-02T00:00:00Z"));
      const renamed = await renameSession(record.id, " New name ");
      const updated = await store.read(record.id);
      expect(updated!.updatedAt).not.toBe(record.updatedAt);
      expect(renamed).toMatchObject({
        title: "New name", name: "New name", createdAt: record.createdAt,
        updatedAt: updated!.updatedAt, cwd: updated!.cwd,
        messages, tokenUsage: tokens,
        runtime: { generation: record.generation, status: record.status, pendingCount: 0, cwd: root },
      });
      expect(await loadSession(record.id)).toEqual(withHistory
        ? expect.objectContaining({ title: "New name", name: "New name" })
        : null);
    } finally { vi.useRealTimers(); }
  });

  it("updates terminal runtime tokens but never overwrites an active runtime", async () => {
    const record = await create();
    await saveSession([], "local", "openai", record.id, { ...tokens, outputTokens: 30 });
    expect(await store.read(record.id)).toEqual(record);
    await store.update(record.id, record.generation, current => { current.status = "completed"; });
    await saveSession([], "local", "openai", record.id, { ...tokens, outputTokens: 30 }, true, "Local name");
    expect(await store.read(record.id)).toMatchObject({ messages: [], model: "local", provider: "openai", tokenUsage: { ...tokens, outputTokens: 30 }, compacted: true, name: "Local name" });
  });

  it("preserves runtime permissions across local saves and worker history mirrors", async () => {
    const record = await create();
    await store.update(record.id, record.generation, current => { current.status = "completed"; current.permissionMode = "deny-writes"; });
    await saveSession(messages, record.model, record.provider, record.id);
    expect((await loadSession(record.id))!.permissionMode).toBe("deny-writes");
    await saveSession(messages, record.model, record.provider, record.id, undefined, undefined, undefined, undefined, "ask");
    expect((await store.read(record.id))!.permissionMode).toBe("ask");
    expect((await loadSession(record.id))!.permissionMode).toBe("ask");
    await store.update(record.id, record.generation, current => { current.status = "running"; current.permissionMode = "deny-writes"; });
    await saveSession(messages, "stale", "openai", record.id, undefined, undefined, undefined, undefined, "auto-accept");
    expect((await store.read(record.id))!.permissionMode).toBe("deny-writes");
    await saveSessionRuntime(record); // Even a stale checkpoint must use the current mode.
    expect((await loadSession(record.id))!.permissionMode).toBe("deny-writes");
  });

  it("fences worker checkpoints after deletion", async () => {
    const record = await create();
    await store.update(record.id, record.generation, current => { current.status = "completed"; });
    expect(await deleteSession(record.id)).toBe(true);
    await expect(saveSessionRuntime(record)).rejects.toThrow(/Missing|stale/);
    expect(await loadSession(record.id)).toBeNull();
  });
});

describe("history deletion failures", () => {
  it("returns false only for absent or active sessions", async () => {
    expect(await deleteSession("missing")).toBe(false);
    const record = await create();
    expect(await deleteSession(record.id)).toBe(false);
  });
  it("propagates lock failures", async () => {
    const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
    vi.spyOn(SessionRuntimeStore.prototype, "lock").mockRejectedValueOnce(error);
    await expect(deleteSession("locked")).rejects.toBe(error);
  });
  it("propagates corrupt runtime failures", async () => {
    const record = await create();
    await writeFile(join(store.directory(record.id), "runtime.json"), "not JSON");
    await expect(deleteSession(record.id)).rejects.toThrow(/Corrupt/);
  });
  it("propagates history unlink failures", async () => {
    await mkdir(join(root, "history", "directory.json"), { recursive: true });
    await expect(deleteSession("directory")).rejects.toMatchObject({ code: expect.stringMatching(/EISDIR|EPERM/) });
  });
});

it("keeps creation time separate from activity across saves and renames", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
    const id = await saveSession(messages, "model", "openai");
    const first = await loadSession(id);
    vi.setSystemTime(new Date("2024-02-01T00:00:00Z"));
    await saveSession(messages, "model", "openai", id);
    expect(await loadSession(id)).toMatchObject({ createdAt: first!.createdAt, updatedAt: "2024-02-01T00:00:00.000Z" });
    const newer = await saveSession(messages, "model", "openai");
    vi.setSystemTime(new Date("2024-03-01T00:00:00Z"));
    expect(await renameSession(id, "Renamed")).toMatchObject({ createdAt: first!.createdAt, updatedAt: "2024-03-01T00:00:00.000Z" });
    expect((await listSessions()).map(s => s.id)).toEqual([id, newer]);
  } finally { vi.useRealTimers(); }
});

it.each(["save", "rename"] as const)("preserves legacy timestamp history on %s", async operation => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const now = "2026-01-01T00:00:00.000Z";
    const oldUpdatedAt = "2024-06-01T00:00:00.000Z";
    const oldCreatedAt = "2024-01-01T00:00:00.000Z";
    vi.setSystemTime(new Date(now));
    await mkdir(join(root, "history"), { recursive: true });
    for (const [index, timestamps] of [
      { updatedAt: oldUpdatedAt },
      { createdAt: oldCreatedAt, updatedAt: oldUpdatedAt },
      { createdAt: oldCreatedAt },
      {},
    ].entries()) {
      const id = `legacy-${index}`;
      const createdAt = timestamps.createdAt ?? timestamps.updatedAt ?? now;
      await writeFile(join(root, "history", `${id}.json`), JSON.stringify({
        id, title: "Legacy", model: "model", provider: "openai", messages, ...timestamps,
      }));
      if (operation === "save") await saveSession(messages, "model", "openai", id);
      else expect(await renameSession(id, "Renamed")).toMatchObject({ createdAt, updatedAt: now });
      expect(await loadSession(id)).toMatchObject({ createdAt, updatedAt: now });
      // Subsequent updates must retain the recovered date, not the new activity date.
      vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
      await saveSession(messages, "model", "openai", id);
      expect(await loadSession(id)).toMatchObject({ createdAt, updatedAt: "2026-02-01T00:00:00.000Z" });
      vi.setSystemTime(new Date(now));
    }
  } finally { vi.useRealTimers(); }
});

it("preserves the original creation time when a resumed runtime mirrors history", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    // A session created long ago and saved to history.
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
    const original = await create();
    await saveSessionRuntime(original);
    const before = await loadSession(original.id);
    expect(before!.createdAt).toBe("2024-01-01T00:00:00.000Z");

    // Resume much later: a fresh runtime whose own createdAt is "now".
    vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
    await store.update(original.id, original.generation, current => { current.status = "completed"; });
    const resumed = await store.create({ id: original.id, cwd: root, model: "worker-model", provider: "anthropic",
      permissionMode: "ask", sandboxRequired: false, messages }, original.generation);
    const active = await store.update(resumed.id, resumed.generation, current => { current.status = "running"; });
    await saveSessionRuntime(active);

    const after = await loadSession(original.id);
    // Creation date stays put; only activity advances. Sort-by-created restores order.
    expect(after!.createdAt).toBe("2024-01-01T00:00:00.000Z");
    expect(after!.updatedAt).toBe(active.updatedAt);
  } finally { vi.useRealTimers(); }
});

it("preserves history creation time when a saved-only session first gets a runtime", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2024-01-01T00:00:00Z"));
    const id = await saveSession(messages, "model", "openai");
    const before = await loadSession(id);
    expect(before!.createdAt).toBe("2024-01-01T00:00:00.000Z");

    // Later this saved-only session is resumed, creating its first runtime.
    vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
    const runtime = await store.create({ id, cwd: root, model: "model", provider: "openai",
      permissionMode: "ask", sandboxRequired: false, messages });
    const active = await store.update(runtime.id, runtime.generation, current => { current.status = "running"; });
    await saveSessionRuntime(active);

    const after = await loadSession(id);
    expect(after!.createdAt).toBe("2024-01-01T00:00:00.000Z");
    expect(after!.updatedAt).toBe(active.updatedAt);
  } finally { vi.useRealTimers(); }
});

it.each([
  { createdAt: "2024-01-01T00:00:00.000Z" },
  { createdAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-02-01T00:00:00.000Z" },
  { updatedAt: "2024-01-01T00:00:00.000Z" },
])("preserves legacy creation in the resume view across first runtime, checkpoints, rename and local save: %j", async timestamps => {
  const { listResumableSessions, loadResumableSession } = await import("../sessions/history.js");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const createdAt = timestamps.createdAt ?? timestamps.updatedAt;
    const id = "legacy-first-runtime";
    await mkdir(join(root, "history"), { recursive: true });
    await writeFile(join(root, "history", id + ".json"), JSON.stringify({
      id, title: "Legacy", model: "model", provider: "openai", messages, ...timestamps,
    }));
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
    const newerId = await saveSession(messages, "model", "openai");
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const runtime = await store.create({ id, cwd: root, model: "model", provider: "openai",
      permissionMode: "ask", sandboxRequired: false, messages });
    expect(runtime.createdAt).not.toBe(createdAt);
    const checkView = async () => {
      const current = (await store.read(id))!;
      expect(await loadResumableSession(id)).toMatchObject({ createdAt, updatedAt: current.updatedAt, messages: current.messages });
      const listed = await listResumableSessions();
      expect(listed.map(s => s.id)).toEqual([id, newerId]);
      expect(listed.find(s => s.id === id)).toMatchObject({ createdAt, updatedAt: current.updatedAt });
      expect(listed.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map(s => s.id)).toEqual([newerId, id]);
    };
    await checkView();
    vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));
    const active = await store.update(id, runtime.generation, current => {
      current.status = "running";
      current.messages = [...messages, { role: "user", content: [{ type: "text", text: "Resumed message" }] }];
    });
    await saveSessionRuntime(active);
    expect(await loadSession(id)).toMatchObject({ createdAt, updatedAt: active.updatedAt });
    await checkView();
    expect(await renameSession(id, "Renamed")).toMatchObject({ createdAt });
    await checkView();
    await store.update(id, runtime.generation, current => { current.status = "completed"; });
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    await saveSession(active.messages, "model", "openai", id);
    expect(await loadSession(id)).toMatchObject({ createdAt, updatedAt: "2026-03-01T00:00:00.000Z" });
    await checkView();
  } finally { vi.useRealTimers(); }
});

it("persists signed prefix provenance through saved history and worker checkpoints", async () => {
  const { ConversationState } = await import("../agent/conversation.js");
  const conversation = new ConversationState(true);
  conversation.addUserMessage("task");
  conversation.prepareThinkingPrefix("original-prefix");
  conversation.addAssistantMessage([
    { type: "thinking", thinking: "opaque", signature: "signed" },
    { type: "redacted_thinking", data: "encrypted" },
    { type: "tool_use", toolCallId: "c", toolName: "read_file", toolInput: {} },
  ]);
  conversation.addToolResults([{ type: "tool_result", toolCallId: "c", toolResult: "completed action" }]);
  const original = structuredClone(conversation.getMessages());
  const id = await saveSession(original, "claude-opus-5-5", "anthropic");
  const saved = await loadSession(id);
  expect(saved?.messages).toEqual(original);
  const runtime = await store.create({ cwd: root, model: "claude-opus-5-5", provider: "anthropic",
    permissionMode: "ask", sandboxRequired: false, messages: saved!.messages });
  await saveSessionRuntime(runtime);
  const checkpoint = await loadSession(runtime.id);
  expect(checkpoint?.messages).toEqual(original);
  const restored = new ConversationState(true);
  restored.setMessages(checkpoint!.messages);
  restored.prepareThinkingPrefix("original-prefix");
  expect(restored.getMessages()).toEqual(original);
  restored.prepareThinkingPrefix("refreshed-instructions-or-tools");
  expect(restored.getMessages().flatMap(m => m.content).every(b => b.type === "text")).toBe(true);
  expect(JSON.stringify(restored.getMessages())).toContain("completed action");
  expect(restored.getTranscript()).toEqual(original);
});

it("persists reasoning traces, systemPrompt, and tool schemas through saved history", async () => {
  const tools = [{
    name: "read_file",
    description: "Read a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  }];
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "inspect" }] },
    { role: "assistant", reasoning: "Full reasoning trace", content: [{ type: "text", text: "done" }] },
  ];
  const id = await saveSession(
    messages, "qwen3:32b", "ollama", undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined,
    { systemPrompt: "You are Agav.", tools },
  );
  const loaded = await loadSession(id);
  expect(loaded?.systemPrompt).toBe("You are Agav.");
  expect(loaded?.tools).toEqual(tools);
  expect(loaded?.messages[1]?.reasoning).toBe("Full reasoning trace");

  // Subsequent save without explicit exportContext preserves saved systemPrompt and tools.
  await saveSession(messages, "qwen3:32b", "ollama", id, undefined, false, "Renamed");
  const afterRename = await loadSession(id);
  expect(afterRename?.systemPrompt).toBe("You are Agav.");
  expect(afterRename?.tools).toEqual(tools);
});

it("marks the whole archived fork as inherited and resumes only retained provider context", async () => {
  const conversation = new ConversationState(true);
  for (let i = 0; i < 12; i++) {
    conversation.addUserMessage(`original ${i}`);
    conversation.addAssistantMessage([{ type: "text", text: `answer ${i}` }], `reason ${i}`);
  }
  const expected = conversation.getTranscript().map(message => ({ ...message, inherited: true }));
  await conversation.compactIfNeeded(true);
  const activateSession = vi.fn();
  await branchCommand.execute("fork", { conversation, config: { model: "mock", provider: "anthropic" },
    currentSessionId: "parent", activateSession, getDebugState: () => ({ tokenUsage: tokens }) } as unknown as CommandContext);
  const id = activateSession.mock.calls[0]![0];
  expect(conversation.getTranscript()).toEqual(expected);
  expect(conversation.getMessages().length).toBeLessThan(expected.length);
  const saved = (await loadResumableSession(id))!;
  const restored = new ConversationState(true);
  restored.setMessages(saved.messages, saved.compacted, saved);
  expect(restored.getMessages()).toEqual(conversation.getMessages());
  expect(restored.getTranscript()).toEqual(expected);
  expect(restored.isTranscriptComplete).toBe(true);
  expect(restored.getSystemPrompt()).toBeUndefined();
  expect(restored.getTools()).toBeUndefined();
  restored.addUserMessage("child only");
  expect(restored.getTranscript().filter(message => !message.inherited)).toHaveLength(1);
});

describe("branch checkout", () => {
  const checkoutContext = (currentSessionId: string) => {
    const context = {
      conversation: new ConversationState(),
      currentSessionId,
      config: { model: "fallback-model", provider: "openai" },
      loadSession: vi.fn(),
      activateSession: vi.fn(),
      setModel: vi.fn(() => null),
      setProvider: vi.fn(() => null),
    };
    return context;
  };

  it("preserves a session-only Bedrock profile on a fork and blocks checkout from another profile", async () => {
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_PROFILE", "other");
    try {
      await saveSession(messages, "model-a", "openai", "root1111");
      const context = checkoutContext("root1111");
      context.conversation.addUserMessage("hello");
      await branchCommand.execute("fork", { ...context, config: { provider: "bedrock", model: "mock", bedrockProfile: "work" },
        getDebugState: () => ({ tokenUsage: tokens }) } as unknown as CommandContext);
      const id = context.activateSession.mock.calls[0]![0];
      expect((await loadResumableSession(id))?.bedrock).toEqual({ region: "us-east-1", profile: "work" });
      const result = await branchCommand.execute(`checkout ${id}`, context as unknown as CommandContext);
      expect(result).toMatchObject({ text: expect.stringContaining("--provider bedrock") });
      expect(result).not.toMatchObject({ text: expect.stringContaining("Checked out") });
      expect(context.loadSession).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks out a unique branch prefix and restores its model and provider", async () => {
    await saveSession(messages, "model-a", "openai", "root1111");
    await saveSession(messages, "model-b", "anthropic", "child222", tokens, false, "experiment", "root1111", undefined, true);
    const context = checkoutContext("child222");
    const result = await branchCommand.execute("checkout root1", context as unknown as CommandContext);
    expect(result).toMatchObject({ type: "message", text: expect.stringContaining("Checked out branch root1111") });
    expect(context.loadSession).toHaveBeenCalledTimes(1);
    expect(context.loadSession).toHaveBeenCalledWith(expect.objectContaining({ id: "root1111" }));
    expect(context.setModel).toHaveBeenCalledWith("model-a");
    expect(context.setProvider).toHaveBeenCalledWith("openai");
    // loadSession already switches the active session; a second activateSession
    // would rename it to its title, misfile the outgoing draft, and detach a live runtime.
    expect(context.activateSession).not.toHaveBeenCalled();
  });

  it("does not reload the branch that is already active", async () => {
    await saveSession(messages, "model-a", "openai", "root1111");
    await saveSession(messages, "model-b", "anthropic", "child222", tokens, false, "experiment", "root1111", undefined, true);
    const context = checkoutContext("child222");
    expect(await branchCommand.execute("checkout child", context as unknown as CommandContext)).toEqual({
      type: "message",
      text: "Already on branch child222.",
    });
    expect(context.loadSession).not.toHaveBeenCalled();
  });

  it("rejects ambiguous prefixes without changing the active session", async () => {
    await saveSession(messages, "model-a", "openai", "root1111");
    await saveSession(messages, "model-b", "anthropic", "abcd1111", tokens, false, "one", "root1111", undefined, true);
    await saveSession(messages, "model-c", "anthropic", "abcd2222", tokens, false, "two", "root1111", undefined, true);
    const context = checkoutContext("root1111");
    const result = await branchCommand.execute("checkout abcd", context as unknown as CommandContext);
    expect(result).toMatchObject({ type: "message", plainText: true, text: expect.stringContaining("ambiguous") });
    expect((result as { text: string }).text).toContain("abcd1111  one");
    expect((result as { text: string }).text).toContain("abcd2222  two");
    expect(context.loadSession).not.toHaveBeenCalled();
    expect(context.activateSession).not.toHaveBeenCalled();
  });

  it("rejects branches from unrelated chats and unknown ids", async () => {
    await saveSession(messages, "model-a", "openai", "root1111");
    await saveSession(messages, "model-b", "openai", "other111", tokens, false, "other", "otherroot", undefined, true);
    const context = checkoutContext("root1111");
    expect(await branchCommand.execute("checkout other111", context as unknown as CommandContext)).toMatchObject({
      text: expect.stringContaining("No branch in this chat matches"),
    });
    expect(await branchCommand.execute("checkout missing", context as unknown as CommandContext)).toMatchObject({
      text: expect.stringContaining("No branch in this chat matches"),
    });
    expect(context.loadSession).not.toHaveBeenCalled();
  });

  it("prints usage when checkout has no id", async () => {
    const context = checkoutContext("root1111");
    expect(await branchCommand.execute("checkout", context as unknown as CommandContext)).toEqual({
      type: "message",
      text: "Usage: /branch checkout <id-or-prefix>",
    });
  });
});
