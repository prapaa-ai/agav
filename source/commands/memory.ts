import type { SlashCommand, CommandResult } from "./types.js"
import { openResourceManager } from "./resource-manager.js"
import {
  saveMemory,
  loadMemories,
  searchMemories,
  renameMemory,
  deleteMemory,
  deleteAllMemories,
  getProjectMemoryPath,
  type MemoryType,
} from "../config/memory.js"

/** Manage stored memories from the command palette. */
export const memoryCommand: SlashCommand = {
  name: "memory",
  description: "Manage persistent memories",
  argumentHint: "[list|add|search|show|delete|rename|clear|path]",
  argumentChoices: ["list", "add", "search", "show", "delete", "rename", "clear", "path"],
  usage: "Usage: /memory <action>\n\n  /memory              Open manager (list in headless mode)\n  /memory list [--type user|feedback|project|reference]  Print saved memories\n  /memory add <text>   Save a new memory\n  /memory search <q>   Find memories by name, description or content\n  /memory show <name>  Read one memory by its exact stored name (see /memory list)\n  /memory delete <name> Delete memory by name\n  /memory rename <old-name> <new-name>  Rename a memory (keeps type, description and content)\n  /memory clear        Delete all memories\n  /memory path         Show the memory storage path\n\nMemories persist across sessions and are injected into the system prompt.",
  async execute(args: string, context): Promise<CommandResult> {
    if (!args.trim()) {
      const interactive = openResourceManager("memory", context);
      if (interactive) return interactive;
    }
    const parts = args.trim().split(/\s+/)
    const action = parts[0]?.toLowerCase() || "list"

    if (action === "list" || !args.trim()) {
      const type = parts[1] === "--type" ? parts[2] : undefined
      if (args.trim() && parts.length > 1 && (
        parts.length !== 3 || (type !== "user" && type !== "feedback" && type !== "project" && type !== "reference")
      )) {
        return { type: "message", text: "Usage: /memory list [--type user|feedback|project|reference]" }
      }
      const all = await loadMemories()
      const memories = type ? all.filter((memory) => memory.type === type) : all
      if (type && memories.length === 0) {
        return { type: "message", text: `No memories of type "${type}".` }
      }
      if (memories.length === 0) {
        return { type: "message", text: "No memories saved. Memories are auto-saved by the LLM when it detects preferences, corrections, or project context." }
      }
      const lines = memories.map((m) => {
        return `  [${m.type}] ${m.name}\n    ${m.description}`
      })
      return {
        type: "message",
        text: `Memories${type ? ` of type "${type}"` : ""} (${memories.length}):\n${lines.join("\n")}\n\n/memory delete <name> to remove · /memory clear to remove all`,
      }
    }

    if (action === "add") {
      const rest = parts.slice(1).join(" ").trim()
      if (!rest) {
        return { type: "message", text: "Usage: /memory add <text to remember>" }
      }
      const type: MemoryType = rest.toLowerCase().startsWith("prefer") ? "feedback"
        : rest.toLowerCase().startsWith("always") || rest.toLowerCase().startsWith("never") || rest.toLowerCase().startsWith("don't") ? "feedback"
        : "project"
      const slug = rest.slice(0, 30).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
      await saveMemory({ name: slug, description: rest.slice(0, 80), type, content: rest })
      return { type: "message", text: `Saved memory: ${slug}` }
    }

    if (action === "search") {
      const query = args.trim().slice(parts[0].length).trim()
      if (!query) {
        return { type: "message", text: "Usage: /memory search <query>\n\nMatches memory names, descriptions and content, ignoring case; the whole query is one phrase." }
      }
      const memories = await loadMemories()
      if (memories.length === 0) {
        return { type: "message", text: "No memories saved yet, so there is nothing to search." }
      }
      const matches = searchMemories(memories, query)
      if (matches.length === 0) {
        return { type: "message", text: `No memories match "${query}" (searched ${memories.length}).` }
      }
      const lines = matches.map(({ memory, excerpt }) => `  [${memory.type}] ${memory.name}\n    ${excerpt}`)
      return {
        type: "message",
        text: `Memories matching "${query}" (${matches.length} of ${memories.length}):\n${lines.join("\n")}`,
      }
    }

    if (action === "show") {
      const name = args.trim().slice(parts[0].length).trim()
      if (!name) {
        return { type: "message", text: "Usage: /memory show <name> (use the exact name from /memory list)" }
      }
      const matches = (await loadMemories()).filter((entry) => entry.name === name)
      const [memory] = matches
      if (!memory) {
        return { type: "message", text: `Memory "${name}" not found.` }
      }
      if (matches.length > 1) {
        return { type: "message", text: `More than one memory is named "${name}".` }
      }
      const header = `[${memory.type}] ${memory.name}`
      const label = memory.description ? `${header}\n${memory.description}` : header
      return { type: "message", text: `${label}\n\n${memory.content}` }
    }

    if (action === "delete" || action === "rm") {
      const name = parts.slice(1).join(" ").trim()
      if (!name) return { type: "message", text: "Usage: /memory delete <name>" }
      const deleted = await deleteMemory(name)
      return { type: "message", text: deleted ? `Deleted memory: ${name}` : `Memory "${name}" not found.` }
    }

    if (action === "rename") {
      const [oldName, ...rest] = parts.slice(1);
      const newName = rest.join(" ").trim();
      if (!oldName || !newName) {
        return { type: "message", text: "Usage: /memory rename <old-name> <new-name>" };
      }
      const result = await renameMemory(oldName, newName);
      return {
        type: "message",
        text: result.ok ? `Renamed memory "${oldName}" to "${newName}".` : result.error,
      };
    }

    if (action === "clear") {
      const count = await deleteAllMemories()
      return { type: "message", text: count > 0 ? `Cleared ${count} memories.` : "No memories to clear." }
    }

    if (action === "path") {
      return { type: "message", text: `Memory directory: ${await getProjectMemoryPath()}` }
    }

    return { type: "message", text: "Usage: /memory [list|add|search|show|delete|rename|clear|path]" }
  },
}

/** Save a new memory using free-form text. */
export const rememberCommand: SlashCommand = {
  name: "remember",
  description: "Save a memory",
  argumentHint: "<text>",
  usage: "Usage: /remember <text>\n\n  /remember prefer tabs over spaces\n  /remember this project uses pnpm\n\nShortcut for /memory add. Memories persist across sessions.",
  async execute(args: string, context): Promise<CommandResult> {
    return memoryCommand.execute(`add ${args}`, context)
  },
}

/** List memories or delete one by name. */
export const forgetCommand: SlashCommand = {
  name: "forget",
  description: "Delete a memory by name",
  argumentHint: "[name]",
  usage: "Usage: /forget [name]\n\n  /forget              List all memories (same as /memory list)\n  /forget prefer-tabs  Delete the memory named 'prefer-tabs'\n\nShortcut for /memory delete.",
  async execute(args: string, context): Promise<CommandResult> {
    if (!args.trim()) return memoryCommand.execute("list", context)
    return memoryCommand.execute(`delete ${args}`, context)
  },
}
