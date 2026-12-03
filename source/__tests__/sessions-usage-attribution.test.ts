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
import { loadSession } from "../config/history.js";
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
  store = new SessionRuntimeStore(root);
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
