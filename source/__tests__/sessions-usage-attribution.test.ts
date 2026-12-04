import * as configModule from "../config/config.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgavConfig } from "../config/config.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";
import { ConversationState } from "../agent/conversation.js";
import { SessionRuntimeStore } from "../sessions/store.js";
import { createSessionExecution, startSessionExecution, type SessionExecutionHandle } from "../sessions/runner.js";
import { loadSession, saveSession, saveSessionUsage } from "../config/history.js";
import { loadResumableSession } from "../sessions/history.js";
import { addRequestAttribution, emptyUsageComponents, type UsageAttribution } from "../utils/usage-attribution.js";
import { ToolRegistry } from "../tools/registry.js";
import { estimateTokens } from "../utils/tokens.js";

const MEMORY = "Memories:\n- prefers small diffs";
const BASE = "You are Agav.";
const config: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 128,
  maxIterations: 3, errorRetries: 0, permissionMode: "auto-accept", systemPrompt: `${BASE}\n\n${MEMORY}` };

let root: string;
let store: SessionRuntimeStore;
const handles: SessionExecutionHandle[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agav-session-usage-"));
  vi.spyOn(configModule, "getAgavDir").mockReturnValue(root);
  store = new SessionRuntimeStore();
});
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.shutdown()));
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("worker-run sessions", () => {
  it("attribute each worker request with the launch-time prompt segments and persist them with the totals", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("make a change");
    const segments = [{ component: "memory" as const, start: BASE.length + 2, end: config.systemPrompt!.length }];
    const record = await createSessionExecution(store, config, { conversation, systemPromptSegments: segments });
    expect(record.systemPromptSegments).toEqual(segments);

    const provider: LLMProvider = { name: "mock", stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "usage", inputTokens: 300, outputTokens: 10 };
      yield { type: "text_delta", text: "done" };
      yield { type: "message_end", stopReason: "end_turn" };
    }) };
    const handle = startSessionExecution(record.id, { store, config, provider, registry: new ToolRegistry() });
    handles.push(handle);
    await handle.done;

    const settled = (await store.read(record.id))!;
    expect(settled.tokenUsage).toMatchObject({ inputTokens: 300, outputTokens: 10 });
    expect(settled.usageAttribution?.requests).toBe(1);
    expect(settled.usageAttribution?.components.memory).toBe(estimateTokens(MEMORY));
    expect(settled.usageAttribution?.components.basePrompt).toBe(estimateTokens(`${BASE}\n\n`));
    // The worker's history mirror carries the same numbers.
    expect((await loadSession(record.id))?.usageAttribution).toEqual(settled.usageAttribution);
  });

  it("only stores segments that describe the prompt actually stored", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("next");
    // A prompt already recorded on the conversation wins over the launch config, so
    // segments computed for the launch prompt must not be paired with it.
    conversation.setSystemPrompt("Recorded prompt");
    const record = await createSessionExecution(store, config, { conversation, systemPromptSegments: [{ component: "memory", start: 0, end: 5 }] });
    expect(record.systemPrompt).toBe("Recorded prompt");
    expect(record.systemPromptSegments).toBeUndefined();
  });
});

const usage = { inputTokens: 1_000, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0 };
function attribution(requests: number): UsageAttribution {
  let result: UsageAttribution | undefined;
  for (let i = 0; i < requests; i++) result = addRequestAttribution(result, { ...emptyUsageComponents(), basePrompt: 100, conversation: 10 });
  return result!;
}
const streamOnce = (): LLMProvider => ({ name: "mock", stream: vi.fn(async function* (): AsyncGenerator<StreamEvent> {
  yield { type: "usage", inputTokens: 300, outputTokens: 10 };
  yield { type: "text_delta", text: "done" };
  yield { type: "message_end", stopReason: "end_turn" };
}) });

describe("worker usage handoff", () => {
  it("starts a worker from the session's usage so far and adds its requests to it", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("next");
    const saved = attribution(4);
    const record = await createSessionExecution(store, config, { conversation, tokenUsage: usage, usageAttribution: saved });
    expect(record.tokenUsage).toEqual(usage);
    expect(record.usageAttribution).toEqual(saved);

    const handle = startSessionExecution(record.id, { store, config, provider: streamOnce(), registry: new ToolRegistry() });
    handles.push(handle);
    await handle.done;
    const settled = (await store.read(record.id))!;
    expect(settled.tokenUsage).toEqual({ ...usage, inputTokens: 1_300, outputTokens: 60 });
    expect(settled.usageAttribution?.requests).toBe(5);
    expect(settled.usageAttribution!.components.basePrompt).toBeGreaterThan(saved.components.basePrompt);
  });

  it("keeps the previous generation's usage when a continuation brings a stale pair", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("first");
    const first = await createSessionExecution(store, config, { conversation, tokenUsage: usage, usageAttribution: attribution(3) });
    await store.update(first.id, first.generation, (current) => { current.status = "completed"; });

    const stale = await createSessionExecution(store, config, { id: first.id, previousGeneration: first.generation, conversation,
      tokenUsage: { ...usage, inputTokens: 10 }, usageAttribution: attribution(1) });
    expect(stale.tokenUsage).toEqual(usage);
    expect(stale.usageAttribution).toEqual(attribution(3));

    await store.update(stale.id, stale.generation, (current) => { current.status = "completed"; });
    const grown = { ...usage, inputTokens: 1_500 };
    const next = await createSessionExecution(store, config, { id: first.id, previousGeneration: stale.generation, conversation,
      tokenUsage: grown, usageAttribution: attribution(4) });
    expect(next.tokenUsage).toEqual(grown);
    expect(next.usageAttribution).toEqual(attribution(4));
  });

  it("hands the stored prompt spans to the worker's tools", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("go");
    const segments = [{ component: "memory" as const, start: BASE.length + 2, end: config.systemPrompt!.length }];
    const record = await createSessionExecution(store, config, { conversation, systemPromptSegments: segments });
    let received: import("../utils/usage-attribution.js").PromptSegment[] | undefined;
    const handle = startSessionExecution(record.id, { store, config, provider: streamOnce(), registry: new ToolRegistry(),
      prepareTools: async (ctx) => { received = ctx.systemPromptSegments; return async () => {}; } });
    handles.push(handle);
    await handle.done;
    expect(received).toEqual(segments);
  });
});

describe("saveSessionUsage", () => {
  async function completedSession() {
    const conversation = new ConversationState();
    conversation.addUserMessage("done");
    const record = await createSessionExecution(store, config, { conversation, tokenUsage: usage, usageAttribution: attribution(2) });
    return store.update(record.id, record.generation, (current) => { current.status = "completed"; });
  }

  it("records local usage on a finished worker's record and history, so resuming keeps it", async () => {
    const record = await completedSession();
    const local = { ...usage, inputTokens: 1_400, outputTokens: 80 };
    await saveSessionUsage(record.id, record.generation, local, attribution(3));
    expect((await store.read(record.id))?.tokenUsage).toEqual(local);
    expect((await store.read(record.id))?.usageAttribution).toEqual(attribution(3));
    const resumed = await loadResumableSession(record.id);
    expect(resumed?.tokenUsage).toEqual(local);
    expect(resumed?.usageAttribution).toEqual(attribution(3));
  });

  it("leaves a live worker's usage and a newer recorded pair alone, and rejects a stale generation", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("busy");
    const live = await createSessionExecution(store, config, { conversation, tokenUsage: usage, usageAttribution: attribution(2) });
    await store.update(live.id, live.generation, (current) => { current.status = "running"; });
    await saveSessionUsage(live.id, live.generation, { ...usage, inputTokens: 5_000 }, attribution(9));
    expect((await store.read(live.id))?.tokenUsage).toEqual(usage);

    const done = await completedSession();
    await saveSessionUsage(done.id, done.generation, { ...usage, inputTokens: 10 }, attribution(1));
    expect((await store.read(done.id))?.tokenUsage).toEqual(usage);
    expect((await store.read(done.id))?.usageAttribution).toEqual(attribution(2));

    await expect(saveSessionUsage(done.id, "another-generation", usage, attribution(5))).rejects.toThrow(/stale session runtime generation/);
  });

  it("is not needed for history-only sessions, which save through saveSession", async () => {
    const id = await saveSession([], "mock", "anthropic", undefined, usage, false, undefined, undefined, undefined, undefined, attribution(2));
    await expect(saveSessionUsage(id, "none", usage, attribution(3))).rejects.toThrow(/Missing or stale/);
  });
});
