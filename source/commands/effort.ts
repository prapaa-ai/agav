import { EFFORT_LEVELS, isEffortLevel, type EffortLevel } from "../config/config.js";
import type { SlashCommand, CommandResult, CommandContext } from "./types.js";

export const EFFORT_HELP: Record<EffortLevel, string> = {
  minimal: "Minimal reasoning effort",
  low: "Fast, concise responses",
  medium: "Balanced",
  high: "Careful, thorough reasoning (default)",
  max: "Maximum depth and verification",
};

/** Handles the /effort command. */
export const effortCommand: SlashCommand = {
  name: "effort",
  description: "Show or change reasoning effort",
  argumentHint: "[minimal|low|medium|high|max]",
  argumentChoices: EFFORT_LEVELS,
  usage:
    "Usage: /effort [level]\n\n" +
    "  /effort          Open the effort picker\n" +
    EFFORT_LEVELS.map((level) => `  ${`/effort ${level}`.padEnd(15)}  ${EFFORT_HELP[level]}`).join("\n"),
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    let effort = args.trim().toLowerCase();

    if (!effort && context.showEffortPicker && !context.isLoading) {
      context.setPickerActive(true);
      let selected: EffortLevel | undefined;
      try {
        selected = await new Promise<EffortLevel | undefined>((resolve) => context.showEffortPicker!(resolve));
      } finally {
        context.setPickerActive(false);
      }
      if (selected === undefined) return { type: "none" };
      effort = selected;
    }

    if (!effort) {
      return { type: "message", text: `Current effort: ${context.config.effort}` };
    }
    if (!isEffortLevel(effort)) {
      return {
        type: "message",
        text: `Invalid effort level: ${effort}. Use ${EFFORT_LEVELS.join(", ")}.`,
      };
    }

    context.setEffort(effort);
    return { type: "message", text: `Effort changed to: ${effort}` };
  },
};
