import { describe, expect, it } from "vitest";
import { contextFillPercent } from "../commands/context-usage.js";
import { ConversationState } from "../agent/conversation.js";
import { DEFAULT_UNKNOWN_CONTEXT_WINDOW } from "../agent/loop.js";
import { getContextLimits, knownContextLimits } from "../utils/tokens.js";

function conversationFor(model: string, window?: number) {
  const conversation = new ConversationState();
  conversation.setModel(model);
  conversation.setContextWindow(window);
  return conversation;
}

describe("contextFillPercent", () => {
  it("measures against the window the provider or the user reported", () => {
    expect(contextFillPercent(4_960, "llama3", conversationFor("llama3", 8_000))).toBe(62);
    expect(contextFillPercent(7_600, "llama3", conversationFor("llama3", 8_000))).toBe(95);
    // An estimate can overshoot the window, as the Used row of /context can.
    expect(contextFillPercent(8_400, "llama3", conversationFor("llama3", 8_000))).toBe(105);
  });

  it("falls back to the name table /context uses before a window is resolved", () => {
    const model = "claude-haiku-4-5";
    expect(contextFillPercent(124_000, model, conversationFor(model))).toBe(62);
    expect(getContextLimits(model).maxTokens).toBe(200_000);
  });

  it("is unknown for a model neither the provider nor the name table knows", () => {
    expect(contextFillPercent(50_000, "llama3", conversationFor("llama3"))).toBeUndefined();
    expect(knownContextLimits("llama3")).toBeUndefined();
    // The agent itself still gets the generic fallback.
    expect(getContextLimits("llama3")).toEqual({ maxTokens: 128_000, warningThreshold: 100_000 });
  });

  it("is unknown while the loop only assumes its default window for the model", () => {
    const conversation = conversationFor("stealth/model", DEFAULT_UNKNOWN_CONTEXT_WINDOW);
    conversation.setAssumedContextWindow("stealth/model");
    expect(contextFillPercent(50_000, "stealth/model", conversation)).toBeUndefined();
    // Provider metadata that replaces the assumed window later is a known size.
    conversation.setContextWindow(64_000);
    expect(contextFillPercent(32_000, "stealth/model", conversation)).toBe(50);
  });

  it("treats a window the user typed as known, even when it equals the default", () => {
    const conversation = conversationFor("stealth/model", DEFAULT_UNKNOWN_CONTEXT_WINDOW);
    conversation.setManualContextWindow("stealth/model", DEFAULT_UNKNOWN_CONTEXT_WINDOW);
    expect(contextFillPercent(50_000, "stealth/model", conversation)).toBe(25);
  });

  it("is unknown without a token count", () => {
    expect(contextFillPercent(undefined, "llama3", conversationFor("llama3", 8_000))).toBeUndefined();
  });
});
