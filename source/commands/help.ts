import type { SlashCommand, CommandResult } from "./types.js";
import { formatMidTurnSafeCommands } from "./mid-turn.js";
import { findClosest } from "../utils/suggestions.js";

const CATEGORIES: Record<string, string[]> = {
  "Chat": ["clear", "new", "model", "effort", "cost-efficient", "fast", "deep", "compact", "status", "ps", "export", "copy", "open", "voice"],
  "Sessions": ["resume", "history", "search", "search-history", "branch", "name", "detach"],
  "Agents": ["agents", "agent"],
  "Skills": ["skills"],
  "Workflow": ["plan", "steer", "loop", "schedule", "watch", "job", "workflows"],
  "Memory": ["memory", "remember", "forget"],
  "Appearance": ["customize"],
  "Safety": ["undo", "permission"],
  "Integrations": ["mcp"],
  "Account": ["login", "logout"],
  "Debug": ["context", "usage", "debug", "changelog", "exit", "help", "keys"],
};

const VIRTUAL_COMMANDS: Record<string, { description: string; usage: string }> = {
  ps: {
    description: "Run a side query while the agent is working",
    usage: "Usage: /ps <question>\n\n  /ps what file is the config in?\n  /ps explain this error\n\nRuns an independent query that doesn't interrupt the active agent turn.\nUseful for quick lookups while waiting for a long task to complete.",
  },
};

export function createHelpCommand(
  getCommands: () => SlashCommand[],
): SlashCommand {
  return {
    name: "help",
    description: "Show available commands",
    usage: "Usage: /help [command]\n       /help --search <query>\n       /help --category <name>",
    async execute(args: string): Promise<CommandResult> {
      const commands = getCommands();
      const commandMap = new Map(commands.map((c) => [c.name, c]));

      const query = args.trim().replace(/^\//, "");
      const search = /^--search(?:\s+([\s\S]+))?$/.exec(query);
      if (search) {
        const phrase = search[1]?.trim();
        if (!phrase) {
          return { type: "message", text: "Usage: /help --search <query>" };
        }
        const needle = phrase.toLowerCase();
        const nameNeedle = needle.replace(/^\//, "");
        const descriptions = new Map(Object.entries(VIRTUAL_COMMANDS).map(([name, cmd]) => [name, cmd.description]));
        for (const [name, cmd] of commandMap) descriptions.set(name, cmd.description);
        const matches = [...descriptions]
          .filter(([name, description]) =>
            (nameNeedle && name.toLowerCase().includes(nameNeedle)) || description.toLowerCase().includes(needle)
          )
          .map(([name, description]) => `/${name} — ${description.replace(/^\[agent\] /, "")}`);
        return {
          type: "message",
          text: matches.length ? matches.join("\n") : `No commands match "${phrase}".`,
        };
      }

      const categoryOption = /^--category(?:\s+([\s\S]+))?$/.exec(query);
      const category = categoryOption && Object.keys(CATEGORIES).find(
        (name) => name.toLowerCase() === categoryOption[1]?.trim().toLowerCase(),
      );
      if (categoryOption && !category) {
        return { type: "message", text: `Available categories: ${Object.keys(CATEGORIES).join(", ")}` };
      }

      if (query && !category) {
        const cmd = commandMap.get(query);
        const virtual = VIRTUAL_COMMANDS[query];
        if (!cmd && !virtual) {
          const maxDistance = Math.min(3, Math.max(1, Math.floor(query.length / 2)));
          const candidates = [...commandMap.keys(), ...Object.keys(VIRTUAL_COMMANDS)];
          const suggestion = findClosest(query, candidates, maxDistance);
          return { type: "message", text: suggestion
            ? `Unknown command: /${query}. Did you mean /${suggestion}?`
            : `Unknown command: /${query}` };
        }
        if (cmd) {
          const lines = [`/${cmd.name} — ${cmd.description}`];
          if (cmd.usage) {
            lines.push("", cmd.usage);
          }
          return { type: "message", text: lines.join("\n") };
        }
        const lines = [`/${query} — ${virtual!.description}`, "", virtual!.usage];
        return { type: "message", text: lines.join("\n") };
      }

      const listed = new Set<string>();
      const sections: string[] = [];

      for (const [sectionCategory, names] of Object.entries(CATEGORIES)) {
        if (category && sectionCategory !== category) continue;
        const lines: string[] = [];
        for (const name of names) {
          const cmd = commandMap.get(name);
          const virtual = VIRTUAL_COMMANDS[name];
          if (cmd) {
            lines.push(`    /${cmd.name.padEnd(14)} ${cmd.description}`);
            listed.add(name);
          } else if (virtual) {
            lines.push(`    /${name.padEnd(14)} ${virtual.description}`);
            listed.add(name);
          }
        }
        if (lines.length > 0) {
          sections.push(`  ${sectionCategory}\n${lines.join("\n")}`);
        }
      }

      if (category) {
        return { type: "message", text: sections[0] ?? `No commands available in ${category}.` };
      }

      const unlisted = commands.filter((c) => !listed.has(c.name) && !Object.values(CATEGORIES).flat().includes(c.name));
      const agentCmds = unlisted.filter((c) => c.description.startsWith("[agent]"));
      const skillCmds = unlisted.filter((c) => !c.description.startsWith("[agent]"));
      if (agentCmds.length > 0) {
        const lines = agentCmds.map((c) => `    /${c.name.padEnd(14)} ${c.description.replace("[agent] ", "")}`);
        sections.push(`  Agent commands\n${lines.join("\n")}`);
      }
      if (skillCmds.length > 0) {
        const lines = skillCmds.map((c) => `    /${c.name.padEnd(14)} ${c.description}`);
        sections.push(`  Skill commands\n${lines.join("\n")}`);
      }

      sections.push(`  While Agav is working: ${formatMidTurnSafeCommands()}`);
      sections.push("\n  Tip: /help <command> for detailed usage · /help --search <query> to find commands · /help --category <name> to browse categories");

      return {
        type: "message",
        text: sections.join("\n\n"),
      };
    },
  };
}
