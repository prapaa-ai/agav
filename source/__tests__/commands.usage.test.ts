import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../config/config.js";
import { usageCommand } from "../commands/usage.js";
import { createHelpCommand } from "../commands/help.js";
import { CommandRegistry } from "../commands/registry.js";
import { isCommandAllowedMidTurn } from "../commands/mid-turn.js";
import { RESERVED_COMMAND_NAMES } from "../commands/reserved-names.js";
import { loadSession, saveSession, saveSessionRuntime } from "../config/history.js";
import { loadResumableSession } from "../sessions/history.js";
import { SessionRuntimeStore } from "../sessions/store.js";
import type { CommandContext, DebugState } from "../commands/types.js";
import {
  USAGE_COMPONENTS,
  USAGE_COMPONENT_LABELS,
  addRequestAttribution,
  emptyUsageAttribution,
  emptyUsageComponents,
  type UsageAttribution,
} from "../utils/usage-attribution.js";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const totals = { inputTokens: 12_400, outputTokens: 3_100, cacheReadTokens: 8_000, cacheWriteTokens: 1_200 };

function attribution(requests = 3): UsageAttribution {
  let result: UsageAttribution | undefined;
  for (let i = 0; i < requests; i++) {
    result = addRequestAttribution(result, {
      ...emptyUsageComponents(), basePrompt: 2_000, skillCatalog: 300, memory: 100,
      builtinTools: 1_500, conversation: 400 * (i + 1), toolResults: 900 * i, other: 50,
    });
  }
  return result!;
}

function context(debug: Partial<DebugState>): CommandContext {
  const state: DebugState = { tokenUsage: totals, loadedPlugins: [], mcpServers: [], mcpResources: 0, mcpPrompts: 0, ...debug };
  const conversation = { addUserMessage: vi.fn(), setMessages: vi.fn(), compactIfNeeded: vi.fn() };
  const provider = { name: "mock", stream: vi.fn() };
  return { getDebugState: () => state, conversation, provider } as unknown as CommandContext;
}

describe("/usage", () => {
  it("shows recorded totals and the estimated breakdown in separately labelled sections", async () => {
    const ctx = context({ usageAttribution: attribution() });
    const result = await usageCommand.execute("", ctx);
    expect(result.type).toBe("message");
    const text = strip((result as { text: string }).text);
    const [recorded, estimated] = text.split("Estimated cumulative input by component");
    expect(recorded).toContain("Recorded totals (reported by the provider, all requests)");
    for (const line of ["Input             12.4k", "Output             3.1k", "Cache read         8.0k", "Cache write        1.2k"]) {
      expect(recorded).toContain(line);
    }
    // Cache figures stay separate: no grand total combines them with input.
    expect(recorded.split("\n").filter((line) => /^\s*(grand )?total\b/i.test(line))).toEqual([]);
    expect(estimated).toContain("(3 requests)");
    for (const component of USAGE_COMPONENTS) expect(estimated).toContain(USAGE_COMPONENT_LABELS[component]);
    expect(estimated).toMatch(/Tool results\s+2\.7k\s+15\.\d%/);
    expect(estimated).toMatch(/Loaded skill instructions\s+0\s+0\.0%/);
    expect(estimated).toContain("not provider token");
    expect(estimated).toContain("not a billing or");
    expect(estimated).not.toContain("Incomplete");
    // Viewing never calls a model or touches the conversation.
    expect((ctx.provider!.stream as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    expect(ctx.conversation.addUserMessage).not.toHaveBeenCalled();
    expect(ctx.conversation.setMessages).not.toHaveBeenCalled();
  });

  it("flags a breakdown that excludes usage recorded before attribution", async () => {
    const partial = { ...attribution(1), partial: true as const };
    const text = strip((await usageCommand.execute("", context({ usageAttribution: partial })) as { text: string }).text);
    expect(text).toContain("Incomplete: this session recorded usage before the breakdown");
  });

  it("reports the breakdown as unavailable for legacy totals instead of reconstructing it", async () => {
    for (const usageAttribution of [emptyUsageAttribution(true), undefined]) {
      const text = strip((await usageCommand.execute("", context({ usageAttribution })) as { text: string }).text);
      expect(text).toContain("Breakdown unavailable");
      expect(text).not.toContain(USAGE_COMPONENT_LABELS.toolResults);
    }
  });

  it("says when the session has made no requests", async () => {
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const text = strip((await usageCommand.execute("", context({ tokenUsage: zero })) as { text: string }).text);
    expect(text).toContain("No model requests yet in this session.");
  });

  it("prints machine-readable output and rejects other arguments", async () => {
    const data = attribution(2);
    const json = JSON.parse((await usageCommand.execute("--json", context({ usageAttribution: data })) as { text: string }).text);
    expect(json).toEqual({
      totals,
      estimatedInputByComponent: { requests: 2, partial: false, components: data.components },
    });
    const legacy = JSON.parse((await usageCommand.execute("--json", context({})) as { text: string }).text);
    expect(legacy.estimatedInputByComponent).toBeNull();
    expect(await usageCommand.execute("--verbose", context({}))).toEqual({ type: "message", text: "Usage: /usage [--json]" });
  });

  it("is registered, listed by /help, reserved, and safe to run mid-turn", async () => {
    const registry = new CommandRegistry();
    expect(registry.list().map((command) => command.name)).toContain("usage");
    const help = createHelpCommand(() => registry.list());
    const listing = strip((await help.execute("", {} as CommandContext) as { text: string }).text);
    expect(listing).toContain("/usage");
    expect(RESERVED_COMMAND_NAMES.has("usage")).toBe(true);
    expect(isCommandAllowedMidTurn("usage")).toBe(true);
  });
});

describe("attribution persistence", () => {
  let root: string;
  const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "agav-usage-attribution-"));
    vi.spyOn(config, "getAgavDir").mockReturnValue(root);
  });
  afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

  it("saves only numbers beside the totals and restores them on resume", async () => {
    const data = attribution();
    const id = await saveSession(messages, "m", "anthropic", undefined, totals, false, undefined, undefined, undefined, undefined, data);
    const raw = await readFile(join(root, "history", `${id}.json`), "utf8");
    expect(JSON.parse(raw).usageAttribution).toEqual(data);
    expect(raw).not.toContain("SECRET");
    expect((await loadSession(id))?.usageAttribution).toEqual(data);
  });

  it("carries worker attribution into history and across a continuation", async () => {
    const store = new SessionRuntimeStore();
    const data = attribution(2);
    const first = await store.create({ cwd: root, model: "m", provider: "anthropic", permissionMode: "ask", sandboxRequired: false,
      messages, tokenUsage: totals, usageAttribution: data });
    await saveSessionRuntime(first, store);
    expect((await loadSession(first.id))?.usageAttribution).toEqual(data);
    expect((await loadResumableSession(first.id))?.usageAttribution).toEqual(data);

    await store.update(first.id, first.generation, (record) => { record.status = "completed"; });
    const continued = await store.create({ id: first.id, cwd: root, model: "m", provider: "anthropic", permissionMode: "ask",
      sandboxRequired: false, messages }, first.generation);
    expect(continued.tokenUsage).toEqual(totals);
    expect(continued.usageAttribution).toEqual(data);
  });

  it("never pairs one record's totals with another's attribution", async () => {
    const store = new SessionRuntimeStore();
    const saved = attribution(5);
    const id = await saveSession(messages, "m", "anthropic", undefined, totals, false, undefined, undefined, undefined, undefined, saved);
    // A legacy worker record with totals but no attribution supersedes the saved history.
    const legacy = await store.create({ id, cwd: root, model: "m", provider: "anthropic", permissionMode: "ask", sandboxRequired: false,
      messages, tokenUsage: { ...totals, inputTokens: 99 } });
    expect(legacy.usageAttribution).toBeUndefined();
    expect((await loadResumableSession(id))?.usageAttribution).toBeUndefined();
  });
});
