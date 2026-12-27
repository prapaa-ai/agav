import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptLedger, type ModelPricing } from "../agent/attempt-ledger.js";
import { ConversationState } from "../agent/conversation.js";
import { STEER_DIRECTIVE_PREFIX } from "../agent/internal-prompts.js";
import { LeanContextCache, type LeanContextSignal } from "../agent/lean-context.js";
import { resolveLeanCachePricing, selectLeanRoute } from "../agent/lean-routing.js";
import { runAgentLoop } from "../agent/loop.js";
import type { OptimizationPolicy } from "../agent/optimization.js";
import type { ContentBlock, LLMProvider, Message, StreamParams } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";

const lean: OptimizationPolicy = { mode: "lean", source: "session", version: 1 };
const user: Message = { role: "user", content: [{ type: "text", text: "Inspect these modules." }] };
const lines = (name: string, count: number) => Array.from({ length: count }, (_, i) =>
  `export const ${name}_${i} = "some example data for the file contents here";`,
).join("\n");
const readCall = (id: string, path = `${id}.ts`): ContentBlock => ({
  type: "tool_use", toolName: "read_file", toolCallId: id, toolInput: { path },
});
const result = (id: string, text: string, isError = false): ContentBlock => ({
  type: "tool_result", toolCallId: id, toolResult: text, isError,
});
const batch = (reads: readonly [string, string, string?][]): Message[] => [
  { role: "assistant", content: reads.map(([id, , path]) => readCall(id, path)) },
  { role: "user", content: reads.map(([id, body]) => result(id, body)) },
];
const request = (messages: Message[], other?: Partial<StreamParams>): StreamParams => ({
  model: "gpt-4o", optimizationPolicy: lean, messages, ...other,
});
const text = (req: StreamParams, message: number, block = 0) => req.messages[message]!.content[block]!.toolResult;
const preview = "[Lean context preview:";
const dedup = "[Lean context deduplicated:";
const flat = (read?: number, write?: number): ModelPricing => ({
  priceVersion: "test-rates", tiers: [{ inputPerMillionUsd: 1, outputPerMillionUsd: 3,
    cacheReadPerMillionUsd: read, cacheWritePerMillionUsd: write }],
});

function fixture(pricing?: ModelPricing) {
  const signals: LeanContextSignal[] = [];
  const cache = new LeanContextCache(pricing, (signal) => signals.push(signal));
  return {
    dispatch: (req: StreamParams) => cache.dispatch(req, "openai", "prefix"),
    observe(inputTokens: number, cacheReadTokens: number, outcome: "ok" | "error" = "ok") {
      const attempt = new AttemptLedger().startAttempt({ phase: "execution", provider: "openai", model: "gpt-4o" });
      attempt.recordUsage({ inputTokens, cacheReadTokens });
      cache.observe(attempt.finish(outcome));
    },
    last: () => signals.at(-1),
  };
}

const big = lines("large", 500);
const largeBatch = batch([["a", big], ["b", big], ["c", big]]);

describe("Lean context cache", () => {
  it("replays the unchanged request byte-for-byte, then bounds new results without re-budgeting the prefix", () => {
    const { dispatch, last } = fixture();
    const canonical = request([user, ...largeBatch]);
    const first = dispatch(canonical);
    expect(text(first, 2)).toContain(preview);
    expect(JSON.stringify(dispatch(structuredClone(canonical)).messages)).toBe(JSON.stringify(first.messages));
    const next = dispatch(request([...canonical.messages, ...batch([["d", big], ["e", big]])]));
    expect(JSON.stringify(next.messages.slice(0, 3))).toBe(JSON.stringify(first.messages));
    expect(text(next, 4)).toContain(preview);
    expect(text(canonical, 2)).toBe(big);
    expect(last()).toMatchObject({ prefix: "appended", reason: "cold_edits", sharedPrefixMessages: 3, replayedBlocks: 3, newEdits: 2 });
  });

  it("does not replay stale edits across a changed message or request header", () => {
    const { dispatch, last } = fixture();
    const canonical = request([user, ...largeBatch]);
    dispatch(canonical);
    const changed = structuredClone(canonical);
    changed.messages[2]!.content[0] = result("a", "a newer diagnostic", true);
    const next = dispatch(changed);
    expect(text(next, 2)).toBe("a newer diagnostic");
    expect(last()).toMatchObject({ prefix: "messages_changed", sharedPrefixMessages: 2, replayedBlocks: 0 });
    dispatch({ ...changed, tools: [{ name: "status", description: "report status", inputSchema: {} }] });
    expect(last()).toMatchObject({ prefix: "request_changed", sharedPrefixMessages: 0, replayedBlocks: 0 });
  });

  it("restores evidence on signed replay, comparison steering, or a later mutation", () => {
    const canonical = request([user, ...largeBatch]);
    const cases: [Message, string][] = [
      [{ role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "sig" }] }, "signed_replay"],
      [{ role: "user", internal: true, content: [{ type: "text", text: STEER_DIRECTIVE_PREFIX + "Compare before and after." }] }, "comparison"],
      [{ role: "assistant", content: [{ type: "tool_use", toolName: "edit_file", toolCallId: "mutate" }] }, "evidence_restored"],
    ];
    for (const [message, reason] of cases) {
      const { dispatch, last } = fixture();
      expect(text(dispatch(canonical), 2)).toContain(preview);
      const next = request([...canonical.messages, message]);
      expect(dispatch(next)).toBe(next);
      expect(last()).toMatchObject({ reason, replayedBlocks: 0 });
    }
  });

  it("restores a deduplicated source if the kept copy diverges", () => {
    const { dispatch, last } = fixture();
    const same = lines("duplicate", 300);
    const base = request([user, ...batch([["a", same, "same.ts"]]), ...batch([["b", same, "same.ts"]])], {
      systemPrompt: "Instruction block ".repeat(28_000),
    });
    expect(text(dispatch(base), 2)).toContain(dedup);
    const changed = structuredClone(base);
    changed.messages[4]!.content[0]!.toolResult = "A different snapshot";
    expect(text(dispatch(changed), 2)).toBe(same);
    expect(last()).toMatchObject({ prefix: "messages_changed", reason: "evidence_restored" });
  });

  const pressure = request([user, ...batch([["a", big, "same.ts"]])], {
    systemPrompt: "Instruction block ".repeat(26_500),
  });
  const appended = request([...pressure.messages, ...batch([["b", big, "same.ts"]])], {
    systemPrompt: pressure.systemPrompt,
  });
  it.each([
    ["no pricing and no observed hits", undefined, "ok", "missing_price"],
    ["missing cache refill rate", flat(0.1), "ok", "missing_price"],
    ["failed attempt", flat(1, 1), "error", "missing_usage"],
    ["warm discount outweighs savings", flat(0.1, 1.25), "ok", "keep_warm"],
    ["savings pay for the rewrite", flat(1, 1), "ok", "rewrite_warm"],
  ] as const)("prices one request conservatively: %s", (_, rates, outcome, expected) => {
    const { dispatch, observe, last } = fixture(rates);
    const first = dispatch(pressure);
    expect(text(first, 2)).toBe(big);
    observe(88_000, rates ? 80_000 : 0, outcome);
    const second = dispatch(appended);
    const signal = last();
    expect(signal).toMatchObject({ prefix: "appended", reason: expected });
    if (expected === "rewrite_warm") {
      expect(text(second, 2)).toContain(dedup);
      expect(text(second, 4)).toBe(big);
      expect(signal?.type === "decision" && signal.predictedNetSavingsUsd).toBeGreaterThan(0);
    } else {
      expect(text(second, 2)).toBe(big);
      expect(text(second, 4)).toContain(preview);
      if (expected === "keep_warm") {
        expect(signal?.type === "decision" && signal.predictedNetSavingsUsd).toBeLessThan(0);
      } else {
        expect(signal?.type === "decision" && signal.predictedNetSavingsUsd).toBeUndefined();
      }
    }
    expect(dispatch(appended).messages).toEqual(second.messages);
  });
});

describe("Lean cache main-loop dispatch", () => {
  it.each(["lean", "unset"] as const)("keeps provider bytes and transcript separate in %s", async (mode) => {
    const conversation = new ConversationState(true);
    conversation.addUserMessage("Inspect the modules.");
    const registry = new ToolRegistry();
    registry.register({
      schema: { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
      execute: async (input) => input.path === "diagnostic.ts"
        ? { output: "full diagnostic contents", isError: true } : { output: big, isError: false },
    });
    const requests: StreamParams[] = [];
    const signals: LeanContextSignal[] = [];
    const provider: LLMProvider = {
      name: "anthropic",
      reportsCachedInputSeparately: () => true,
      async *stream(params) {
        requests.push(structuredClone(params));
        const call = requests.length;
        if (call <= 2) {
          for (const name of ["a", "b", "c", "diagnostic"]) {
            const toolCallId = `${call}-${name}`;
            yield { type: "tool_call_start", toolCallId, toolName: "read_file" };
            yield { type: "tool_call_delta", toolCallId, argsJson: JSON.stringify({ path: `${name}.ts` }) };
            yield { type: "tool_call_end", toolCallId };
          }
        } else yield { type: "text_delta", text: "Done." };
        yield { type: "usage", inputTokens: 10, outputTokens: 0, cacheWriteTokens: 20 };
        yield { type: "usage", inputTokens: 0, outputTokens: 2, cacheReadTokens: call === 1 ? 0 : 30 };
        yield { type: "message_end", stopReason: call <= 2 ? "tool_use" : "end_turn" };
      },
    };
    const optimizationPolicy = mode === "unset" ? undefined : { ...lean, mode };
    const outcomes: string[] = [];
    for await (const event of runAgentLoop({
      provider, conversation, toolRegistry: registry, optimizationPolicy,
      model: "gpt-4o", permissionMode: "auto-accept", iterationsBudget: { remaining: 5, total: 5 },
      attemptLedger: new AttemptLedger({ priceLookup: () => flat(0.1, 1.25) }),
      leanContext: { onSignal: (signal) => signals.push(signal) },
    })) outcomes.push(event.type);
    expect(outcomes.at(-1)).toBe("turn_complete");
    expect(requests).toHaveLength(3);
    expect(requests[2]!.messages.slice(0, 3)).toEqual(requests[1]!.messages);
    expect(text(requests[2]!, 4, 3)).toBe("full diagnostic contents");
    expect(conversation.getTranscript()[2]!.content[0]!.toolResult).toBe(big);
    expect(conversation.getMessages()[4]!.content[0]!.toolResult).toBe(big);
    if (mode === "lean") {
      expect(text(requests[1]!, 2)).toContain(preview);
      expect(text(requests[2]!, 4)).toContain(preview);
      expect(signals.filter((s) => s.type === "decision")).toHaveLength(3);
      const usage = signals.filter((s) => s.type === "usage");
      expect(usage).toHaveLength(3);
      expect(usage[0]).toMatchObject({ usage: { freshInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 20 } });
      expect(usage[2]).toMatchObject({ usage: { freshInputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 20 },
        costStatus: "priced", priceVersion: "test-rates" });
      expect(JSON.stringify(signals)).not.toMatch(/diagnostic|Inspect the modules|a\.ts|example data/);
    } else {
      expect(text(requests[2]!, 4)).toBe(big);
      expect(signals).toEqual([]);
    }
  });
});

const pinnedModel = "gpt-4o-2024-11-20";
const hostRow = {
  provider: "openai", model: pinnedModel, effort: "medium", immutable: true, available: true,
  expiresAt: "2099-01-01T00:00:00Z", contextWindow: 128_000, maxOutputTokens: 2048, tools: [], classes: {},
  inputUsdPerMillion: 1, outputUsdPerMillion: 3,
  priceVersion: "host-rates", cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 1,
};

afterEach(() => vi.unstubAllEnvs());

describe("host cache price lookup", () => {
  const lookup = () => resolveLeanCachePricing("openai", pinnedModel, "medium");

  it("uses exact provider, model and effort; zero cache rates must be explicit", () => {
    vi.stubEnv("AGAV_LEAN_ROUTES", JSON.stringify([
      { ...hostRow, provider: "anthropic", priceVersion: "other-provider" },
      { ...hostRow, model: "gpt-4o", priceVersion: "other-model" },
      { ...hostRow, effort: "high", priceVersion: "other-effort" },
      { ...hostRow, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 },
    ]));
    expect(lookup()).toEqual({ ...flat(0, 0), priceVersion: "host-rates" });
    expect(resolveLeanCachePricing("openai", pinnedModel, undefined)).toBeUndefined();
    expect(resolveLeanCachePricing("openai", pinnedModel, "low")).toBeUndefined();
    expect(resolveLeanCachePricing("openai", pinnedModel.toUpperCase(), "medium")).toBeUndefined();
  });

  it.each([
    ["missing snapshot", undefined],
    ["invalid snapshot", "{"],
    ["other provider", JSON.stringify([{ ...hostRow, provider: "anthropic" }])],
    ["other model", JSON.stringify([{ ...hostRow, model: "gpt-4o" }])],
    ["other effort", JSON.stringify([{ ...hostRow, effort: "high" }])],
    ["unavailable", JSON.stringify([{ ...hostRow, available: false }])],
    ["mutable", JSON.stringify([{ ...hostRow, immutable: false }])],
    ["expired", JSON.stringify([{ ...hostRow, expiresAt: "2020-01-01T00:00:00Z" }])],
    ["conflicting rows", JSON.stringify([hostRow, { ...hostRow, cacheReadUsdPerMillion: 0 }])],
    ["blank version", JSON.stringify([{ ...hostRow, priceVersion: " " }])],
    ["missing read rate", JSON.stringify([{ ...hostRow, cacheReadUsdPerMillion: undefined }])],
    ["negative write rate", JSON.stringify([{ ...hostRow, cacheWriteUsdPerMillion: -1 }])],
    ["string read rate", JSON.stringify([{ ...hostRow, cacheReadUsdPerMillion: "0.1" }])],
  ])("keeps prices unknown for %s", (_, raw) => {
    vi.stubEnv("AGAV_LEAN_ROUTES", raw);
    expect(lookup()).toBeUndefined();
  });

  it("does not change cold routing when optional cache pricing is invalid", () => {
    const classes = { extraction: { trials: 100, lower95: 0.95, calibration: "fixture" } };
    const candidate = { ...hostRow, model: "gpt-4o-mini-2024-07-18", inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.1, classes };
    vi.stubEnv("AGAV_LEAN_ROUTES", JSON.stringify([
      { ...hostRow, classes, cacheWriteUsdPerMillion: -1 }, candidate,
    ]));
    expect(lookup()).toBeUndefined();
    expect(selectLeanRoute({
      provider: "openai", model: pinnedModel, effort: "medium", taskClass: "extraction",
      tools: [], inputTokens: 100, outputTokens: 100, permitted: () => true,
    }, lean)?.model).toBe(candidate.model);
  });
});

it.each([
  ["host", hostRow, undefined, "rewrite_warm", "host-rates"],
  ["host with discounted reads", { ...hostRow, cacheReadUsdPerMillion: 0.1 }, undefined, "keep_warm", "host-rates"],
  ["explicit override", { ...hostRow, cacheReadUsdPerMillion: 0.1 }, (): ModelPricing => flat(1, 1), "rewrite_warm", "test-rates"],
  ["explicit unknown", hostRow, (): undefined => undefined, "missing_price", undefined],
  ["incomplete host rates", { ...hostRow, cacheWriteUsdPerMillion: undefined }, undefined, "missing_price", undefined],
] as const)("uses %s prices for context decisions without changing ledger costs", async (_, row, lookup, reason, priceVersion) => {
  vi.stubEnv("AGAV_LEAN_ROUTES", JSON.stringify([row]));
  const ledger = new AttemptLedger();
  const conversation = new ConversationState();
  conversation.addUserMessage("Inspect the first snapshot.");
  conversation.addAssistantMessage([readCall("a", "same.ts")]);
  conversation.addToolResults([result("a", big)]);
  const registry = new ToolRegistry();
  registry.register({
    schema: { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
    execute: async () => ({ output: big, isError: false }),
  });
  const requests: StreamParams[] = [];
  const signals: LeanContextSignal[] = [];
  const routes: string[][] = [];
  const provider: LLMProvider = {
    name: "openai",
    async *stream(params) {
      requests.push(params);
      const first = requests.length === 1;
      if (first) {
        yield { type: "tool_call_start", toolCallId: "b", toolName: "read_file" };
        yield { type: "tool_call_delta", toolCallId: "b", argsJson: '{"path":"same.ts"}' };
        yield { type: "tool_call_end", toolCallId: "b" };
      } else yield { type: "text_delta", text: "Done." };
      yield { type: "usage", inputTokens: 96_000, outputTokens: 15, cacheReadTokens: 5_000 };
      yield { type: "message_end", stopReason: first ? "tool_use" : "end_turn" };
    },
  };
  const events: string[] = [];
  for await (const event of runAgentLoop({
    provider, conversation, toolRegistry: registry, optimizationPolicy: lean, model: pinnedModel, effort: "medium",
    systemPrompt: "Instruction block ".repeat(26_500),
    iterationsBudget: { total: 4, remaining: 4 }, permissionMode: "auto-accept", attemptLedger: ledger,
    leanContext: {
      exactRoutePricing: lookup && ((providerName, model) => { routes.push([providerName, model]); return lookup(); }),
      onSignal: (signal) => signals.push(signal),
    },
  })) events.push(event.type);
  expect(events.at(-1)).toBe("turn_complete");
  expect(routes).toEqual(lookup ? [["openai", pinnedModel]] : []);
  expect(requests).toHaveLength(2);
  expect(text(requests[0]!, 2)).toBe(big);
  if (reason === "rewrite_warm") {
    expect(text(requests[1]!, 2)).toContain(dedup);
    expect(text(requests[1]!, 4)).toBe(big);
  } else {
    expect(text(requests[1]!, 2)).toBe(big);
    expect(text(requests[1]!, 4)).toContain(preview);
  }
  expect(signals[2]).toMatchObject({ type: "decision", reason });
  expect(signals[3]).toMatchObject({ type: "usage", costStatus: priceVersion ? "priced" : "missing_price", priceVersion });
  expect(ledger.getSummary()).toMatchObject({ totalAttempts: 2, missingPriceAttempts: 2, usage: { totalInputTokens: 192_000 } });
  expect(ledger.getSummary().totalCostUsd).toBeUndefined();
});
