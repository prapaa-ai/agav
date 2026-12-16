import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import { formatKeybindings, loadKeybindings } from "../config/keybindings.js";

export const keysCommand: SlashCommand = {
  name: "keys",
  description: "List keyboard shortcuts",
  usage: "Usage: /keys [filter]\n\n  /keys          List every keyboard shortcut, grouped by area\n  /keys scroll   List the shortcuts whose action, group, description, or keys contain \"scroll\"\n\nShortcuts changed in keybindings.json are marked (customized).",
  argumentHint: "[filter]",
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const bindings = context.keybindings ?? await loadKeybindings();
    return { type: "message", text: formatKeybindings(bindings, args), plainText: true };
  },
};
