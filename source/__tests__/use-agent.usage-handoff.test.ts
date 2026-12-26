import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgavConfig } from "../config/config.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";

// History, runtime storage and attachment polling stay real; only the worker
// process is replaced by the store write it would make (as in use-agent.review-launch).
let root: string;
vi.mock("../config/config.js", async importOriginal => ({
  ...await importOriginal<typeof import("../config/config.js")>(),
  getAgavDir: () => root,
}));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: vi.fn(async () => ""), refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({
  shouldAutoPlan: vi.fn(() => false), savePlan: vi.fn(async () => {}), loadPlan: async () => null,
  clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(),
  adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {},
}));
vi.mock("../sessions/interactive.js", () => ({ startInteractiveSessionWorker: vi.fn() }));
vi.mock("../background-jobs-integration.js", () => ({
  getSharedCoordinator: async () => ({ poll: vi.fn(async () => undefined) }),
}));

import { startInteractiveSessionWorker } from "../sessions/interactive.js";
import { ConversationState } from "../agent/conversation.js";
import { readSessionTranscript } from "../config/session-transcript.js";
import { ToolRegistry } from "../tools/registry.js";
import { refreshStableContext } from "../utils/system-prompt.js";
import { createSessionExecution, startSessionExecution } from "../sessions/runner.js";
import { shouldAutoPlan } from "../agent/planner.js";
import { useAgent } from "../hooks/use-agent.js";
import render from "../ink/render.js";
import { SessionRuntimeStore, type SessionRuntimeRecord } from "../sessions/store.js";
import * as history from "../config/history.js";
import { loadResumableSession } from "../sessions/history.js";
import { addRequestAttribution, emptyUsageComponents, type UsageAttribution, type UsageComponents } from "../utils/usage-attribution.js";

const config: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 4, errorRetries: 1, permissionMode: "ask", backgroundJobsEnabled: true };
const request: UsageComponents = { ...emptyUsageComponents(), basePrompt: 100, builtinTools: 400, conversation: 20 };
const saved: UsageAttribution = [1, 2, 3, 4].reduce<UsageAttribution | undefined>((total) => addRequestAttribution(total, request), undefined)!;
const usage = { inputTokens: 2_000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0 };
let store: SessionRuntimeStore;
let created: SessionRuntimeRecord | undefined;
const mounts: ReturnType<typeof render>[] = [];
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function until(predicate: () => boolean | Promise<boolean>, flush: () => Promise<void>) {
  const deadline = Date.now() + 5000;
  do {
    await flush();
    if (await predicate()) return;
    await sleep(10);
  } while (Date.now() < deadline);
  throw new Error("Expected state not reached within 5 seconds");
}

beforeEach(async () => {
  vi.useRealTimers();
  root = await mkdtemp(join(tmpdir(), "agav-usage-handoff-"));
  store = new SessionRuntimeStore();
  created = undefined;
  vi.mocked(shouldAutoPlan).mockReturnValue(false);
  vi.mocked(startInteractiveSessionWorker).mockReset().mockImplementation(async (workerConfig, conversation, options) => {
    const record = await createSessionExecution(store, workerConfig, { conversation, ...options });
    created = record;
    await options.onCreated?.(record);
    return store.update(record.id, record.generation, current => { current.jobId = "worker-job"; current.status = "running"; });
  });
});
afterEach(async () => {
  for (const instance of mounts.splice(0)) instance.unmount();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

async function mount(streamEvents: StreamEvent[] = [{ type: "text_delta", text: "local" }], initial?: history.SessionRecord) {
  const provider: LLMProvider = { name: "mock", stream: vi.fn(async function* () { yield* streamEvents; }) };
  const stdout = new EventEmitter() as NodeJS.WriteStream;
  Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
  const stdin = new EventEmitter() as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
  let agent!: ReturnType<typeof useAgent>;
  function App() {
    agent = useAgent(provider, config, initial?.messages, initial?.id, initial?.tokenUsage, initial?.compacted, initial?.name,
      initial?.runtime, initial?.permissionMode, initial?.usageAttribution, initial);
    return null;
  }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  mounts.push(instance);
  const flush = () => instance.waitUntilRenderFlush();
  await flush();
  return { agent: () => agent, until: (predicate: () => boolean | Promise<boolean>) => until(predicate, flush) };
}

/** What a worker does: add one request to the record, then finish. */
async function finishWorker(record: SessionRuntimeRecord) {
  return store.update(record.id, record.generation, current => {
    current.tokenUsage = { ...current.tokenUsage!, inputTokens: current.tokenUsage!.inputTokens + 300 };
    current.usageAttribution = addRequestAttribution(current.usageAttribution, request);
    current.status = "completed";
  });
}

async function resumeHistoryOnlySession(ui: Awaited<ReturnType<typeof mount>>) {
  const id = await history.saveSession([{ role: "user", content: [{ type: "text", text: "earlier" }] }],
    "mock", "anthropic", undefined, usage, false, undefined, undefined, undefined, undefined, saved);
  ui.agent().loadSession((await loadResumableSession(id))!);
  return id;
}

describe("worker usage handoff from the UI", () => {
  it("starts a resumed history-only session's worker from its saved usage, and adds to it", async () => {
    const ui = await mount();
    await resumeHistoryOnlySession(ui);
    expect(await ui.agent().submit("next")).toBe(true);
    await ui.until(() => created !== undefined);
    expect(created!.tokenUsage).toEqual(usage);
    expect(created!.usageAttribution).toEqual(saved);

    await finishWorker(created!);
    // The worker's snapshot now carries the earlier requests too, so nothing is lost.
    // The attribution is a ref, updated as soon as the snapshot arrives, but tokenUsage is
    // rendered state that only reflects it after the next render, so wait for both.
    await ui.until(() => ui.agent().getUsageAttribution()?.requests === 5
      && ui.agent().tokenUsage.inputTokens !== usage.inputTokens);
    expect(ui.agent().getUsageAttribution()!.components.builtinTools).toBe(5 * 400);
    expect(ui.agent().tokenUsage.inputTokens).toBe(2_300);
  });

  it("includes a planning request made just before launch", async () => {
    vi.mocked(shouldAutoPlan).mockReturnValue(true);
    const ui = await mount([
      { type: "usage", inputTokens: 70, outputTokens: 7 },
      { type: "text_delta", text: "not a plan" },
    ]);
    expect(await ui.agent().submit("Refactor the parser into modules and add tests")).toBe(true);
    await ui.until(() => created !== undefined);
    expect(created!.usageAttribution?.requests).toBe(1);
    expect(created!.usageAttribution!.components.other).toBeGreaterThan(0); // the planning instruction
    expect(created!.tokenUsage).toMatchObject({ inputTokens: 70, outputTokens: 7 });
  });

  it("saves usage added after the worker finished to its record, but never while it is live", async () => {
    const ui = await mount();
    await resumeHistoryOnlySession(ui);
    expect(await ui.agent().submit("next")).toBe(true);
    await ui.until(() => created !== undefined && ui.agent().canDetach);

    // While the worker is live it owns the totals: a local save writes nothing.
    ui.agent().saveNow();
    await sleep(50);
    expect((await store.read(created!.id))?.usageAttribution).toEqual(saved);

    const finished = await finishWorker(created!);
    await ui.until(() => ui.agent().getUsageAttribution()?.requests === 5 && !ui.agent().isLoading);

    // A `/compact` summary request, recorded locally and then saved.
    ui.agent().addUsageAttribution({ ...emptyUsageComponents(), other: 60, conversation: 900 });
    ui.agent().addTokenUsage({ inputTokens: 950, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0 });
    ui.agent().saveNow();
    await ui.until(async () => (await store.read(finished.id))?.usageAttribution?.requests === 6);
    const resumed = await loadResumableSession(finished.id);
    expect(resumed?.usageAttribution?.requests).toBe(6);
    expect(resumed?.usageAttribution?.components.conversation).toBe(5 * 20 + 900);
    expect(resumed?.tokenUsage).toMatchObject({ inputTokens: 2_300 + 950, outputTokens: 220 });
  });

  it("finalizes the turn timer when the worker finishes the turn", async () => {
    const ui = await mount();
    await resumeHistoryOnlySession(ui);
    expect(await ui.agent().submit("next")).toBe(true);
    await ui.until(() => created !== undefined && ui.agent().canDetach);
    expect(ui.agent().lastTurnOutcome).toBeNull();
    expect(ui.agent().turnStartTime).not.toBeNull();

    await finishWorker(created!);
    await ui.until(() => ui.agent().lastTurnOutcome != null);
    expect(ui.agent().lastTurnOutcome).toMatchObject({ cancelled: false });
    expect(ui.agent().turnStartTime).toBeNull();
  });

  it("records a worker turn that was cancelled as cancelled", async () => {
    const ui = await mount();
    await resumeHistoryOnlySession(ui);
    expect(await ui.agent().submit("next")).toBe(true);
    await ui.until(() => created !== undefined && ui.agent().canDetach);

    await store.update(created!.id, created!.generation, current => { current.status = "cancelled"; });
    await ui.until(() => ui.agent().lastTurnOutcome != null);
    expect(ui.agent().lastTurnOutcome).toMatchObject({ cancelled: true });
  });

  it("does not treat switching away from a running worker as the end of its turn", async () => {
    const ui = await mount();
    await resumeHistoryOnlySession(ui);
    expect(await ui.agent().submit("next")).toBe(true);
    await ui.until(() => created !== undefined && ui.agent().canDetach);

    ui.agent().clearMessages(); // drops the attachment; the worker keeps running
    await finishWorker(created!);
    await sleep(200);
    expect(ui.agent().lastTurnOutcome).toBeNull();
  });
});

// Exercise the worker loop, serialization, history mirror, attachment poll and
// next-generation admission together. Only the supervisor and provider are fakes.
it("keeps originals across startup, worker compaction, attachment and continuation", async () => {
  const original = new ConversationState(true);
  original.setSystemPrompt("old prompt");
  original.setTools([]);
  for (let i = 0; i < 12; i++) {
    original.addUserMessage(`original ${i} ` + "x".repeat(1000));
    original.addAssistantMessage([{ type: "text", text: `answer ${i}` }], `reason ${i}`);
  }
  await original.compactIfNeeded(true);
  // Enough retained work to force a *second*, worker-side compaction.
  for (let i = 0; i < 6; i++) {
    original.addUserMessage(`recent ${i} ` + "token ".repeat(100));
    original.addAssistantMessage([{ type: "text", text: `recent answer ${i}` }]);
  }
  const before = original.getTranscript();
  const id = await history.saveSession(original.getMessages(), "mock", "anthropic", undefined, undefined, true,
    undefined, undefined, undefined, undefined, undefined, original.getExportContext());
  const ui = await mount(undefined, (await loadResumableSession(id))!);
  expect(ui.agent().conversation.getTranscript()).toEqual(before);
  expect(ui.agent().conversation.getSystemPrompt()).toBe("old prompt");
  expect(ui.agent().conversation.getTools()).toEqual([]);

  const requests: StreamParams[] = [];
  const registry = new ToolRegistry();
  registry.register({ schema: { name: "worker", description: "worker only", inputSchema: {} }, execute: vi.fn() });
  const provider: LLMProvider = { name: "mock", getContextWindow: async () => 1000,
    async *stream(params): AsyncGenerator<StreamEvent> {
      requests.push(structuredClone({ ...params, signal: undefined }));
      yield { type: "text_delta", text: params.tools ? "worker reply" : "worker summary" };
      yield { type: "message_end", stopReason: "end_turn" };
    } };
  vi.mocked(startInteractiveSessionWorker).mockImplementation(async (workerConfig, conversation, options) => {
    const record = await createSessionExecution(store, workerConfig, { conversation, ...options });
    await options.onCreated?.(record);
    const settled = await startSessionExecution(id, { store, config: workerConfig, provider, registry }).done;
    expect(settled.status, settled.error).toBe("completed");
    return settled;
  });
  for (const turn of [1, 2]) {
    vi.mocked(refreshStableContext).mockResolvedValue(`fresh ${turn}`);
    expect(await ui.agent().submit(`continue ${turn}`)).toBe(true);
    await ui.until(() => !ui.agent().isLoading && ui.agent().conversation.getTranscript().length === before.length + turn * 2);
    const conversation = ui.agent().conversation;
    expect(conversation.getTranscript().slice(0, before.length)).toEqual(before);
    expect(conversation.isTranscriptComplete).toBe(true);
    expect(conversation.getSystemPrompt()).toContain(`fresh ${turn}`);
    expect(conversation.getTools()).toEqual(registry.getSchemas());
    const last = requests.at(-1)!;
    expect(last.systemPrompt).toContain(`fresh ${turn}`);
    expect(last.messages[0]?.content[0]?.text).toBe("worker summary");
    expect(JSON.stringify(last.messages)).not.toContain("original 0");
    const saved = (await history.loadSession(id))!;
    expect(await readSessionTranscript(saved)).toEqual(conversation.getTranscript());
    expect(JSON.stringify(saved)).not.toContain("reason 0");
  }
  // Identical prefix blocks are shared by checkpoints and both mirrors.
  expect((await readdir(join(store.root, ".transcripts", id))).length).toBeLessThanOrEqual(before.length + 4);
  expect(await history.deleteSession(id)).toBe(true);
  await expect(readdir(join(store.root, ".transcripts", id))).rejects.toMatchObject({ code: "ENOENT" });
});
