import type { SlashCommand, CommandResult, CommandContext } from "./types.js"
import { contextWindowSwitchWarning } from "./context-usage.js"
import type { AgavConfig } from "../config/config.js"
import { DEFAULT_DEEP_MODELS, DEFAULT_FAST_MODELS, resolveModelChoice } from "../config/provider-defaults.js"
import { recordRecentModel } from "../config/recent-models.js"
import { vertexLocationUnsupported } from "../config/startup.js"

/** The configured model for the active provider, or its built-in default. */
function chooseModel(
  key: "fastModel" | "deepModel",
  config: AgavConfig,
  defaults: Record<string, string>,
): { model: string; source: string } {
  const resolved = resolveModelChoice(
    key === "fastModel" ? config.fastModel : config.deepModel,
    config.provider,
    defaults[config.provider] ?? defaults.openai!,
  );
  return { model: resolved.model, source: resolved.configured ? `${key} in your config` : "built-in default" };
}

/** Switch to the configured fast model for the active provider. */
export const fastCommand: SlashCommand = {
  name: "fast",
  description: "Switch to a fast, lightweight model",
  autoSubmit: true,
  usage: "Usage: /fast\n\nSwitches to the fastest model for the current provider.\nSet fastModel in config.json to choose the model yourself.\nUse for simple questions, quick lookups, or when speed matters more than depth.",
  async execute(_args: string, context: CommandContext): Promise<CommandResult> {
    const { model, source } = chooseModel("fastModel", context.config, DEFAULT_FAST_MODELS)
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
    const { model, source } = chooseModel("deepModel", context.config, DEFAULT_DEEP_MODELS)
    const location = context.config.vertexAILocation || "global"
    if (vertexLocationUnsupported(context.config.provider, model, context.config.vertexAILocation)) {
      return { type: "message", text: `Cannot select ${model} with vertexAILocation "${location}". Opus 5.5 requires a global or multi-region endpoint. Set vertexAILocation to "global", "us", or "eu", or select a regional model with /model. Your location has not been changed.` }
    }
    const error = context.setModel(model)
    if (error) return { type: "message", text: error }
    await recordRecentModel(context.config.provider, model)
    const warning = await contextWindowSwitchWarning(context, model)
    return { type: "message", text: `Switched to deep model: ${model} (${source})${warning ? `\n\n${warning}` : ""}` }
  },
}
