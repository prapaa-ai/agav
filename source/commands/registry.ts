import type { SlashCommand, CommandResult, CommandContext } from "./types.js"
import { findClosest } from "../utils/suggestions.js"
import { createHelpCommand } from "./help.js"
import { keysCommand } from "./keys.js"
import { clearCommand, newCommand } from "./clear.js"
import { nameCommand } from "./name.js"
import { modelCommand } from "./model.js"
import { exitCommand } from "./exit.js"
import { detachCommand } from "./detach.js"
import { resumeCommand, historyCommand } from "./history.js"
import { exportCommand } from "./export.js"
import { watchCommand } from "./watch.js"
import { branchCommand } from "./branch.js"
import { compactCommand } from "./compact.js"
import { memoryCommand, rememberCommand, forgetCommand } from "./memory.js"
import { fastCommand, deepCommand } from "./model-routing.js"
import { undoCommand } from "./undo.js"
import { planCommand } from "./plan.js"
import { debugCommand } from "./debug.js"
import { searchCommand, searchHistoryCommand } from "./search-history.js"
import { costEfficientCommand } from "./cost-efficient.js"
import { effortCommand } from "./effort.js"
import { permissionCommand } from "./permission.js"
import { loopCommand } from "./loop.js"
import { scheduleCommand } from "./schedule.js"
import { jobCommand } from "./job.js"
import { workflowsCommand } from "./workflows.js"
import { skillsCommand } from "../skills/commands.js"
import { steerCommand } from "./steer.js"
import { changelogCommand } from "./changelog.js"
import { contextCommand } from "./context.js"
import { usageCommand } from "./usage.js"
import { statusCommand } from "./status.js"
import { agentsCommand } from "./agents.js"
import { agentLockCommand } from "./agent-lock.js"
import { openCommand } from "./open.js"
import { mcpCommand } from "./mcp.js"
import { copyCommand } from "./copy.js"
import { voiceCommand } from "./voice.js"
import { customizeCommand } from "./customize.js"
import { loginCommand, logoutCommand } from "./login.js"
export { MID_TURN_SAFE_COMMANDS, isCommandAllowedMidTurn, getMidTurnBlockReason } from "./mid-turn.js"

/** Store slash commands and dispatch raw user input to the matching handler. */
export class CommandRegistry {
  private commands = new Map<string, SlashCommand>()

  /** Register the built-in command set. */
  constructor() {
    const helpCommand = createHelpCommand(() => this.list())
    this.register(helpCommand)
    this.register(keysCommand)
    this.register(clearCommand)
    this.register(newCommand)
    this.register(nameCommand)
    this.register(modelCommand)
    this.register(effortCommand)
    this.register(costEfficientCommand)
    this.register(permissionCommand)
    this.register(exitCommand)
    this.register(detachCommand)
    this.register(resumeCommand)
    this.register(historyCommand)
    this.register(searchHistoryCommand)
    this.register(exportCommand)
    this.register(watchCommand)
    this.register(branchCommand)
    this.register(compactCommand)
    this.register(memoryCommand)
    this.register(rememberCommand)
    this.register(forgetCommand)
    this.register(fastCommand)
    this.register(deepCommand)
    this.register(undoCommand)
    this.register(planCommand)
    this.register(debugCommand)
    this.register(searchCommand)
    this.register(loopCommand)
    this.register(scheduleCommand)
    this.register(jobCommand)
    this.register(workflowsCommand)
    this.register(skillsCommand)
    this.register(steerCommand)
    this.register(changelogCommand)
    this.register(contextCommand)
    this.register(usageCommand)
    this.register(statusCommand)
    this.register(agentsCommand)
    this.register(agentLockCommand)
    this.register(openCommand)
    this.register(copyCommand)
    this.register(mcpCommand)
    this.register(voiceCommand)
    this.register(customizeCommand)
    this.register(loginCommand)
    this.register(logoutCommand)
  }

  /** Add a command to the registry by name. */
  register(command: SlashCommand): void {
    this.commands.set(command.name, command)
  }

  /** Remove a command from the registry by name. */
  unregister(name: string): void {
    this.commands.delete(name)
  }

  /** Return all registered commands. */
  list(): SlashCommand[] {
    return Array.from(this.commands.values())
  }

  /** Check whether an input line starts with a slash command prefix. */
  isCommand(input: string): boolean {
    return input.startsWith("/")
  }

  /** Execute a slash command input and return its result, if any. */
  async execute(
    input: string,
    context: CommandContext,
  ): Promise<CommandResult | null> {
    if (!this.isCommand(input)) return null

    const parts = input.slice(1).split(/\s+/)
    const name = parts[0]!
    // Workflow JSON and quoted paths must retain their literal whitespace.
    const commandTail = input.slice(1 + name.length)
    const rawArgs = commandTail.trim()
    const literal = name === "workflows" || name === "loop" || (name === "help" && /^--search(?:\s|$)/.test(rawArgs))
    const args = literal ? rawArgs : parts.slice(1).join(" ")

    const command = this.commands.get(name)
    if (!command) {
      const maxDistance = Math.min(3, Math.max(1, Math.floor(name.length / 2)))
      const suggestion = findClosest(name, this.commands.keys(), maxDistance)
      return {
        type: "message",
        text: suggestion
          ? `Unknown command: /${name}. Did you mean /${suggestion}?`
          : `Unknown command: /${name}. Type /help for available commands.`,
      }
    }

    if (name === "memory" && /^show(?: |$)/i.test(args.trim())) {
      return command.execute(input.slice(1 + name.length).trim(), context)
    }

    if (name === "schedule" && /^(?:add|update)(?:\s|$)/i.test(rawArgs)) {
      return command.execute(commandTail.trimStart(), context)
    }

    return command.execute(args, context)
  }
}
