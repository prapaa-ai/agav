import { describe, expect, it } from "vitest";
import {
  applyEffortPrompt,
  applyOllamaEffortPrompt,
  mapAnthropicEffort,
  isClaudeAlwaysThinkingModel,
  mapGeminiThinkingBudget,
  mapGeminiThinkingLevel,
  mapOpenAIEffort,
  supportsNativeEffort,
  usesGeminiThinkingLevel,
} from "../providers/effort.js";

describe("providers/effort mapping", () => {
  describe("OpenAI effort mapping", () => {
    it("maps minimal to low (lowest supported tier)", () => {
      expect(mapOpenAIEffort("minimal")).toBe("low");
    });

    it("preserves existing mappings for all standard tiers", () => {
      expect(mapOpenAIEffort("low")).toBe("low");
      expect(mapOpenAIEffort("medium")).toBe("medium");
      expect(mapOpenAIEffort("high")).toBe("high");
      expect(mapOpenAIEffort("max")).toBe("xhigh");
    });
  });

  describe("Anthropic effort mapping", () => {
    it("maps minimal to low (lowest supported tier)", () => {
      expect(mapAnthropicEffort("minimal")).toBe("low");
    });

    it("preserves existing mappings for all standard tiers", () => {
      expect(mapAnthropicEffort("low")).toBe("low");
      expect(mapAnthropicEffort("medium")).toBe("medium");
      expect(mapAnthropicEffort("high")).toBe("high");
      expect(mapAnthropicEffort("max")).toBe("max");
    });
  });

  describe("Gemini thinking budget mapping", () => {
    it("maps minimal to 0 (lowest supported thinking budget)", () => {
      expect(mapGeminiThinkingBudget("minimal")).toBe(0);
    });

    it("preserves existing budgets for all standard tiers", () => {
      expect(mapGeminiThinkingBudget("low")).toBe(0);
      expect(mapGeminiThinkingBudget("medium")).toBe(1024);
      expect(mapGeminiThinkingBudget("high")).toBe(8192);
      expect(mapGeminiThinkingBudget("max")).toBe(24576);
    });
  });

  describe("supportsNativeEffort model families", () => {
    it.each(["gpt-6.2-astra", "gpt-6-luna", "gpt-5.5", "o3-mini"])("accepts OpenAI reasoning model %s", (model) => {
      expect(supportsNativeEffort("openai", model)).toBe(true);
    });

    it.each(["gpt-4o", "gpt-4.1-mini"])("rejects non-reasoning OpenAI model %s", (model) => {
      expect(supportsNativeEffort("openai", model)).toBe(false);
    });

    it.each(["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-mythos-preview", "claude-opus-4-8"])(
      "accepts effort-capable Claude model %s",
      (model) => {
        expect(supportsNativeEffort("anthropic", model)).toBe(true);
      },
    );

    it.each(["claude-haiku-4-5-20251001", "claude-3-7-sonnet"])("rejects Claude model without effort %s", (model) => {
      expect(supportsNativeEffort("anthropic", model)).toBe(false);
    });
  });

  describe("isClaudeAlwaysThinkingModel", () => {
    it.each(["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5@20261001", "claude-haiku-5-5", "claude-mythos-5-2", "claude-mythos-preview"])(
      "treats %s as thinking by default",
      (model) => {
        expect(isClaudeAlwaysThinkingModel(model)).toBe(true);
      },
    );

    it.each(["claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5-20251001", "claude-opus-50"])(
      "does not treat %s as thinking by default",
      (model) => {
        expect(isClaudeAlwaysThinkingModel(model)).toBe(false);
      },
    );
  });

  describe("Gemini thinking level mapping", () => {
    it.each(["gemini-3.1-pro-preview", "google/gemini-4-carbon", "models/gemini-3-flash-preview"])("uses thinking_level for %s", (model) => {
      expect(usesGeminiThinkingLevel(model)).toBe(true);
    });

    it.each(["gemini-2.5-pro", "gemini-1.5-flash"])("keeps thinking_budget for %s", (model) => {
      expect(usesGeminiThinkingLevel(model)).toBe(false);
    });

    it.each([
      ["gemini-3-pro-preview", ["LOW", "LOW", "HIGH", "HIGH", "HIGH"]],
      ["gemini-3.1-pro-preview", ["LOW", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-3-pro-image-preview", ["HIGH", "HIGH", "HIGH", "HIGH", "HIGH"]],
      ["models/gemini-3.1-flash-lite-image", ["MINIMAL", "MINIMAL", "HIGH", "HIGH", "HIGH"]],
      ["gemini-3.1-flash-image-preview", ["MINIMAL", "MINIMAL", "HIGH", "HIGH", "HIGH"]],
      ["gemini-3-flash-preview", ["MINIMAL", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-3.1-flash-lite-preview", ["MINIMAL", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["google/gemini-3.5-flash-lite", ["MINIMAL", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-3.5-flash", ["MINIMAL", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-3.6-flash", ["MINIMAL", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-3.7-flash", ["LOW", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-3.8-flash", ["LOW", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-4-carbon", ["LOW", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["gemini-4-argon", ["LOW", "LOW", "MEDIUM", "HIGH", "HIGH"]],
      ["google/gemini-4-neon", ["LOW", "LOW", "MEDIUM", "HIGH", "XHIGH"]],
      ["vertex/gemini-4-hydrogen@001", ["LOW", "LOW", "MEDIUM", "HIGH", "XHIGH"]],
    ] as const)("maps all effort tiers to supported levels for %s", (model, expected) => {
      const tiers = ["minimal", "low", "medium", "high", "max"] as const;
      expect(tiers.map(effort => mapGeminiThinkingLevel(model, effort))).toEqual(expected);
    });
  });

  describe("applyEffortPrompt (prompt steering fallback)", () => {
    it("steers minimal with the concise guidance used for low", () => {
      const minimalPrompt = applyEffortPrompt("Base prompt", "minimal");
      const lowPrompt = applyEffortPrompt("Base prompt", "low");

      expect(minimalPrompt).toBe("Be concise. Answer directly. Skip analysis unless asked.\n\nBase prompt");
      expect(minimalPrompt).toBe(lowPrompt);
    });

    it("handles undefined system prompt for minimal", () => {
      expect(applyEffortPrompt(undefined, "minimal")).toBe(
        "Be concise. Answer directly. Skip analysis unless asked.",
      );
    });

    it("preserves existing prompts for standard tiers", () => {
      expect(applyEffortPrompt("Base", "medium")).toBe("Base");
      expect(applyEffortPrompt("Base", "high")).toBe(
        "Think carefully. Consider edge cases. Verify your reasoning.\n\nBase",
      );
      expect(applyEffortPrompt("Base", "max")).toBe(
        "Be exhaustive. Consider multiple approaches. Verify all claims.\n\nBase",
      );
    });
  });

  describe("applyOllamaEffortPrompt", () => {
    it("steers minimal with concise guidance matching low", () => {
      const minimalPrompt = applyOllamaEffortPrompt("Base prompt", "minimal");
      const lowPrompt = applyOllamaEffortPrompt("Base prompt", "low");

      expect(minimalPrompt).toBe("Be concise. Answer directly. Skip analysis unless asked.\n\nBase prompt");
      expect(minimalPrompt).toBe(lowPrompt);
    });

    it("preserves existing Ollama prompts for standard tiers", () => {
      expect(applyOllamaEffortPrompt("Base", "medium")).toBe("Base");
      expect(applyOllamaEffortPrompt("Base", "high")).toContain("Think carefully before answering");
      expect(applyOllamaEffortPrompt("Base", "max")).toContain("Use maximum reasoning effort");
    });
  });
});
