import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import { formatKeys } from "../utils/key-labels.js";

/** Handles the /exit command. */
export const exitCommand: SlashCommand = {
  name: "exit",
  description: "Exit Agav",
  autoSubmit: true,
  usage: `Usage: /exit\n\nSaves the current session and exits. You can also press ${formatKeys("ctrl+c")}.\nResume later with: agav --resume`,
  async execute(_args: string, context: CommandContext): Promise<CommandResult> {
    context.exit();
    return { type: "exit" };
  },
};
