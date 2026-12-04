import type { EffortLevel } from "../config/config.js";

const EFFORT_PROMPTS: Partial<Record<EffortLevel, string>> = {
  minimal: "Be concise. Answer directly. Skip analysis unless asked.",
  low: "Be concise. Answer directly. Skip analysis unless asked.",
  high: "Think carefully. Consider edge cases. Verify your reasoning.",
  max: "Be exhaustive. Consider multiple approaches. Verify all claims.",
};

const OLLAMA_EFFORT_PROMPTS: Partial<Record<EffortLevel, string>> = {
  minimal: EFFORT_PROMPTS.low,
  low: EFFORT_PROMPTS.low,
  high:
    "Think carefully before answering. Break complex problems into clear steps, inspect all relevant context, consider edge cases and likely failure modes, and verify the result. Keep the final response focused and practical.",
  max:
    "Use maximum reasoning effort. Analyze the problem from multiple angles, compare viable approaches and their tradeoffs, inspect all relevant context, test your assumptions, trace edge cases and failure modes, and verify every important claim or result before answering. Be exhaustive in your reasoning and organize the final response clearly.",
};

export type OpenAIEffortLevel = "low" | "medium" | "high" | "xhigh";

const OPENAI_EFFORT_LEVELS: Record<EffortLevel, OpenAIEffortLevel> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  max: "xhigh",
};

/** Translate Agav's provider-neutral levels to OpenAI's reasoning_effort enum. */
export function mapOpenAIEffort(effort: EffortLevel): OpenAIEffortLevel {
  return OPENAI_EFFORT_LEVELS[effort];
}

export type AnthropicEffortLevel = "low" | "medium" | "high" | "max";

const ANTHROPIC_EFFORT_LEVELS: Record<EffortLevel, AnthropicEffortLevel> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  max: "max",
};

/** Translate Agav's provider-neutral levels to Anthropic's output_config.effort enum. */
export function mapAnthropicEffort(effort: EffortLevel): AnthropicEffortLevel {
  return ANTHROPIC_EFFORT_LEVELS[effort];
}

/** Models known to accept their provider's native effort request parameter. */
export function supportsNativeEffort(provider: string, model: string): boolean {
  const normalized = model.toLowerCase();

  if (provider === "openrouter") {
    // OpenRouter spans model families with incompatible effort parameters.
    // Fall back to prompt steering rather than sending reasoning_effort blindly.
    return false;
  }

  if (provider === "openai") {
    return /^(?:o[134](?:-|$)|gpt-[5-9](?:[.-]|$))/.test(normalized)
      || normalized.includes("codex");
  }

  if (provider === "anthropic") {
    // Anthropic added effort controls to the newer 4.5+ model generation.
    return /^claude-(?:opus|sonnet)-4-[5-9](?:[-@]|$)/.test(normalized)
      || isClaudeAlwaysThinkingModel(normalized);
  }

  if (provider === "gemini" || provider === "vertex-ai") {
    return /^(?:google\/)?gemini-[23]\.5/.test(normalized);
  }

  return false;
}

/**
 * Claude 5+ models and Mythos Preview think adaptively without a `thinking`
 * field, but default `display` to "omitted" (signature-only thinking blocks).
 */
export function isClaudeAlwaysThinkingModel(model: string): boolean {
  return /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-[5-9]|mythos-preview)(?:[-@]|$)/.test(model.toLowerCase());
}

/** Gemini 3+ select reasoning depth with thinking_level; thinking_budget is for 2.5. */
export function usesGeminiThinkingLevel(model: string): boolean {
  return /(?:^|\/)gemini-[3-9](?:[.-]|$)/.test(model.toLowerCase());
}

export type GeminiThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";

/** Model-specific levels: https://ai.google.dev/gemini-api/docs/thinking#thinking-levels */
export function mapGeminiThinkingLevel(model: string, effort: EffortLevel): GeminiThinkingLevel {
  const id = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  const lowEffort = effort === "minimal" || effort === "low";
  if (/^gemini-3-pro-image(?:[-@]|$)/.test(id)) return "HIGH";
  if (/^gemini-3-pro-preview(?:[-@]|$)/.test(id)) return lowEffort ? "LOW" : "HIGH";
  if (/^gemini-3\.1-flash-(?:lite-)?image(?:[-@]|$)/.test(id)) return lowEffort ? "MINIMAL" : "HIGH";

  if (effort === "minimal") {
    // Flash 3.7 and 3.8 reject MINIMAL; opt in only the supporting Flash variants and their snapshots.
    const supportsMinimal = /^gemini-(?:3-flash-preview|3\.1-flash-lite|3\.5-flash(?:-lite)?|3\.6-flash)(?:$|@|-(?:preview|latest|\d))/.test(id);
    return supportsMinimal ? "MINIMAL" : "LOW";
  }
  if (effort === "low") return "LOW";
  if (effort === "medium") return "MEDIUM";
  if (effort === "max" && /^gemini-4-(?:neon|hydrogen)(?:[-@]|$)/.test(id)) return "XHIGH";
  return "HIGH";
}

/** Whether Chat Completions accepts reasoning_effort alongside function tools. */
export function supportsOpenAIChatToolEffort(model: string): boolean {
  const normalized = model.toLowerCase();
  // GPT-5.4 mini supports each feature separately, but rejects their combination
  // on /v1/chat/completions. Snapshots use the same model-name prefix.
  return !/^gpt-5\.4-mini(?:-|$)/.test(normalized);
}

/** Prepend behavioral guidance when a model has no native reasoning control. */
export function applyEffortPrompt(systemPrompt: string | undefined, effort: EffortLevel): string | undefined {
  const prefix = EFFORT_PROMPTS[effort];
  if (!prefix) return systemPrompt;
  return systemPrompt ? `${prefix}\n\n${systemPrompt}` : prefix;
}

const GEMINI_THINKING_BUDGETS: Record<EffortLevel, number> = {
  minimal: 0,
  low: 0,
  medium: 1024,
  high: 8192,
  max: 24576,
};

/** Translate Agav effort to Gemini's thinkingConfig thinkingBudget. */
export function mapGeminiThinkingBudget(effort: EffortLevel): number {
  return GEMINI_THINKING_BUDGETS[effort];
}

/** Add more explicit reasoning guidance for local models without native effort controls. */
export function applyOllamaEffortPrompt(systemPrompt: string | undefined, effort: EffortLevel): string | undefined {
  const prefix = OLLAMA_EFFORT_PROMPTS[effort];
  if (!prefix) return systemPrompt;
  return systemPrompt ? `${prefix}\n\n${systemPrompt}` : prefix;
}
