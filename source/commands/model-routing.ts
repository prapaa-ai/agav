import type { SlashCommand, CommandResult, CommandContext } from "./types.js"
import { contextWindowSwitchWarning } from "./context-usage.js"
import type { AgavConfig, ModelChoice } from "../config/config.js"
import { recordRecentModel } from "../config/recent-models.js"
import { BEDROCK_HAIKU, BEDROCK_OPUS } from "../config/bedrock.js"

/** Default fast-model choices keyed by provider name. */
const FAST_MODELS: Record<string, string> = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  openrouter: "nvidia/nemotron-3.5-lightning:free",
  nvidia: "nvidia/nemotron-3.5-bolt-e4b",
  deepseek: "deepseek-flash",
  gemini: "gemini-3.8-flash",
  "vertex-ai": "vertex/gemini-3.8-flash",
  ollama: "gemma4:e4b",
}

/** Default deep-model choices keyed by provider name. */
const DEEP_MODELS: Record<string, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-6.1-sol",
  openrouter: "anthropic/claude-fable-5.1",
  nvidia: "nvidia/nemotron-3-ultra-550b-a55b",
  deepseek: "deepseek-v4-pro",
  gemini: "gemini-3.1-pro-preview",
  "vertex-ai": "vertex/claude-opus-5-5",
  ollama: "qwen3.8:27b",
}

/** The configured model for the active provider, or its built-in default. */
function chooseModel(
  key: "fastModel" | "deepModel",
  config: AgavConfig,
  defaults: Record<string, string>,
): { model: string; source: string } {
  const choice: ModelChoice | null | undefined = config[key]
  const configured: unknown = typeof choice === "string" ? choice : choice?.[config.provider]
  // A config file is edited by hand, so the value can be anything.
  if (typeof configured === "string" && configured.trim()) {
    return { model: configured.trim(), source: `${key} in your config` }
  }
  if (config.provider === "bedrock") {
    // Only system inference profiles carry a scope. Never infer one from
    // the suffix of an application profile or change the actual request ARN.
    const idOrArn = config.model.replace(/^arn:aws(?:-[a-z0-9-]+)?:bedrock:[a-z0-9-]+:\d{12}:inference-profile\//, "")
    const scope = /^(us|eu|apac|jp|au|global)\.anthropic\./.exec(idOrArn)?.[1]
    const id = key === "fastModel" ? BEDROCK_HAIKU : BEDROCK_OPUS
    return { model: scope ? `${scope}.${id}` : "", source: "built-in default" }
  }
  return { model: defaults[config.provider] ?? defaults.openai!, source: "built-in default" }
}

/** Switch to the configured fast model for the active provider. */
export const fastCommand: SlashCommand = {
  name: "fast",
  description: "Switch to a fast, lightweight model",
  autoSubmit: true,
  usage: "Usage: /fast\n\nSwitches to the fastest model for the current provider.\nSet fastModel in config.json to choose the model yourself.\nUse for simple questions, quick lookups, or when speed matters more than depth.",
  async execute(_args: string, context: CommandContext): Promise<CommandResult> {
    const { model, source } = chooseModel("fastModel", context.config, FAST_MODELS)
    if (!model) return { type: "message", text: "Set fastModel.bedrock to a model ID or inference profile first." }
    const error = context.setModel(model)
    if (error) return { type: "message", text: error }
    await recordRecentModel(context.config.provider, model)
    const warning = await contextWindowSwitchWarning(context, model)
    return { type: "message", text: `Switched to fast model: ${model} (${source})${warning ? `\n\n${warning}` : ""}` }
  },
}

/** Switch to the configured deep model for the active provider. */
export const deepCommand: SlashCommand = {
  name: "deep",
  description: "Switch to a powerful model for complex tasks",
  autoSubmit: true,
  usage: "Usage: /deep\n\nSwitches to the most capable model for the current provider.\nSet deepModel in config.json to choose the model yourself.\nUse for complex reasoning, large refactors, or architecture decisions.",
  async execute(_args: string, context: CommandContext): Promise<CommandResult> {
    const { model, source } = chooseModel("deepModel", context.config, DEEP_MODELS)
    if (!model) return { type: "message", text: "Set deepModel.bedrock to a model ID or inference profile first." }
    const location = context.config.vertexAILocation || "global"
    if (context.config.provider === "vertex-ai" && model === DEEP_MODELS["vertex-ai"] && !["global", "us", "eu"].includes(location)) {
      return { type: "message", text: `Cannot select ${model} with vertexAILocation "${location}". Opus 5.5 requires a global or multi-region endpoint. Set vertexAILocation to "global", "us", or "eu", or select a regional model with /model. Your location has not been changed.` }
    }
    const error = context.setModel(model)
    if (error) return { type: "message", text: error }
    await recordRecentModel(context.config.provider, model)
    const warning = await contextWindowSwitchWarning(context, model)
    return { type: "message", text: `Switched to deep model: ${model} (${source})${warning ? `\n\n${warning}` : ""}` }
  },
}
