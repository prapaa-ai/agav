import type { SlashCommand, CommandResult } from "./types.js"
import { openResourceManager } from "./resource-manager.js"
import { agavHomePath } from "../utils/shell-hints.js"
import {
  loadScheduledTasks,
  addScheduledTask,
  removeScheduledTask,
  setTaskEnabled,
  updateScheduledTask,
  scheduledTaskName,
  getScheduledTask,
  markTaskRun,
} from "../config/scheduler.js"

/**
 * Manage persistent scheduled tasks.
 *
 * Scheduled tasks are stored in configuration and survive restarts. Each task
 * contains a cron expression, a user-visible name, an enabled flag, and the
 * prompt that should be submitted when the schedule matches.
 */
export const scheduleCommand: SlashCommand = {
  name: "schedule",
  description: "Manage persistent scheduled tasks",
  argumentHint: "[list|add|remove|enable|disable|update|run]",
  argumentChoices: ["list", "add", "remove", "enable", "disable", "update", "run"],
  usage: `Usage: /schedule [action]\n\n  /schedule                           Open manager (list in headless mode)\n  /schedule list                      Show all scheduled tasks\n  /schedule add "0 9 * * *" prompt    Add a cron-scheduled task\n  /schedule remove <id>               Remove a task by ID\n  /schedule enable <id>               Enable a disabled task\n  /schedule disable <id>              Disable a task\n  /schedule update <id> [--cron "<cron>"] [--prompt <text>]  Update a task\n  /schedule run <id>                  Run a task once now (schedule unchanged)\n\nCron format: minute hour day-of-month month day-of-week\nTasks persist across sessions in ${agavHomePath("scheduled-tasks.json")}.`,
  /**
   * Handle schedule management actions.
   *
   * Supported actions:
   * - `list` or no args: show configured tasks
   * - `add`: create a task from a quoted 5-field cron expression and prompt
   * - `remove` / `rm` / `delete`: remove a task by id
   * - `enable`: enable a task by id
   * - `disable`: disable a task by id
   *
   * @param args Raw slash-command arguments following `/schedule`.
   * @returns A user-facing message describing the result.
   */
  async execute(args: string, context): Promise<CommandResult> {
    if (!args.trim()) {
      const interactive = openResourceManager("schedule", context);
      if (interactive) return interactive;
    }
    /** Tokenized command arguments used to determine the requested action. */
    const parts = args.trim().split(/\s+/)
    /** Default to listing tasks when no explicit action is provided. */
    const action = parts[0]?.toLowerCase() ?? "list"

    /** List tasks when explicitly requested or when no arguments were provided. */
    if (action === "list" || !args.trim()) {
      const tasks = await loadScheduledTasks()
      if (tasks.length === 0) {
        return { type: "message", text: 'No scheduled tasks. Use /schedule add "<cron>" <prompt>' }
      }
      const lines = tasks.map((t) => {
        /** Human-readable enabled state shown in the task list. */
        const status = t.enabled ? "ON" : "OFF"
        /** Localized last-run timestamp, or `never` for untouched tasks. */
        const lastRun = t.lastRunAt
          ? new Date(t.lastRunAt).toLocaleString()
          : "never"
        return `  ${t.id}  [${status}]  ${t.cron.padEnd(15)} ${t.name}\n       Prompt: ${t.prompt}\n       Last run: ${lastRun}`
      })
      return {
        type: "message",
        text: "Scheduled tasks:\n" + lines.join("\n\n"),
      }
    }

    /** Create a new scheduled task from a quoted cron expression and prompt. */
    if (action === "add") {
      /** Capture a quoted cron expression followed by the prompt text. */
      const cronMatch = args.trim().match(/^add\s+"([^"]+)"\s+([\s\S]+)$/i)
      if (!cronMatch) {
        return {
          type: "message",
          text: 'Usage: /schedule add "<cron>" <prompt>\nExample: /schedule add "0 9 * * 1-5" run morning tests',
        }
      }
      const cron = cronMatch[1]!
      const prompt = cronMatch[2]!
      /** Derive a compact display name without changing the prompt. */
      const name = scheduledTaskName(prompt)
      try {
        const task = await addScheduledTask(name, cron, prompt)
        return {
          type: "message",
          text: `Scheduled task ${task.id} created: "${cron}" -> ${prompt}`,
        }
      } catch (error) {
        return { type: "message", text: error instanceof Error ? error.message : String(error) }
      }
    }

    if (action === "update") {
      const usage = 'Usage: /schedule update <id> [--cron "<cron>"] [--prompt <text>]'
      const input = /^update\s+(\S+)\s+([\s\S]+)$/i.exec(args.trimStart())
      if (!input) return { type: "message", text: usage }
      const [, id, options] = input
      const promptFirst = /^--prompt\s+"([^"]*)"\s+--cron\s+"([^"]*)"\s*$/i.exec(options!)
      const cronFirst = /^(?:--cron\s+"([^"]*)")?(?:(?:^|\s+)--prompt[ \t]([\s\S]*))?\s*$/i.exec(options!)
      const cron = promptFirst ? promptFirst[2] : cronFirst?.[1]
      let prompt = promptFirst ? promptFirst[1] : cronFirst?.[2]
      if (!promptFirst && prompt !== undefined) {
        const quoted = /^"([^"]*)"\s*$/.exec(prompt)
        if (quoted) prompt = quoted[1]
        else if (/(?:^|\s)--(?:cron|prompt)(?:\s|$)/i.test(prompt)) {
          return { type: "message", text: usage }
        }
      }
      if (cron === undefined && prompt === undefined) return { type: "message", text: usage }
      try {
        const task = await updateScheduledTask(id!, { cron, prompt })
        return {
          type: "message",
          text: task ? `Updated task ${task.id}: "${task.cron}" -> ${task.prompt}` : `Task ${id} not found.`,
        }
      } catch (error) {
        return { type: "message", text: error instanceof Error ? error.message : String(error) }
      }
    }

    /** Remove an existing task by id, supporting common delete aliases. */
    if (action === "remove" || action === "rm" || action === "delete") {
      const id = parts[1]
      if (!id) {
        return { type: "message", text: "Usage: /schedule remove <id>" }
      }
      try {
        const removed = await removeScheduledTask(id)
        return {
          type: "message",
          text: removed ? `Removed task ${id}.` : `Task ${id} not found.`,
        }
      } catch (error) {
        return { type: "message", text: error instanceof Error ? error.message : String(error) }
      }
    }

    /** Enable a disabled task so it can run on future schedule matches. */
    if (action === "enable") {
      const id = parts[1]
      if (!id) return { type: "message", text: "Usage: /schedule enable <id>" }
      try {
        const ok = await setTaskEnabled(id, true)
        return {
          type: "message",
          text: ok ? `Enabled task ${id}.` : `Task ${id} not found.`,
        }
      } catch (error) {
        return { type: "message", text: error instanceof Error ? error.message : String(error) }
      }
    }

    /** Disable a task without deleting its saved configuration. */
    if (action === "disable") {
      const id = parts[1]
      if (!id) return { type: "message", text: "Usage: /schedule disable <id>" }
      try {
        const ok = await setTaskEnabled(id, false)
        return {
          type: "message",
          text: ok ? `Disabled task ${id}.` : `Task ${id} not found.`,
        }
      } catch (error) {
        return { type: "message", text: error instanceof Error ? error.message : String(error) }
      }
    }

    /**
     * Run a task once immediately through the scheduler's submit path. The cron
     * expression and enabled flag are left untouched; last-run metadata is written
     * only after the invocation is accepted.
     */
    if (action === "run") {
      const id = parts[1]
      if (!id || parts.length > 2) return { type: "message", text: "Usage: /schedule run <id>" }
      if (!context.submit) return { type: "message", text: "Running a scheduled task is not available here." }
      try {
        const task = await getScheduledTask(id)
        if (!task) return { type: "message", text: `Task ${id} not found.` }
        const accepted = await context.submit(task.prompt, undefined, undefined, undefined, {
          source: "schedule",
          detail: `${task.name} · manual run`,
        })
        if (accepted !== true) {
          return { type: "message", text: `Task ${task.id} was not started: the agent is busy or rejected the prompt.` }
        }
        // The prompt is already running; a failure to record the run must not read as a failed run.
        try {
          await markTaskRun(task.id)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          return { type: "message", text: `Started task ${task.id} once: ${task.prompt}\n(Could not record the run: ${reason})` }
        }
        return { type: "message", text: `Started task ${task.id} once: ${task.prompt}` }
      } catch (error) {
        return { type: "message", text: error instanceof Error ? error.message : String(error) }
      }
    }

    /** Fallback help for unsupported schedule actions. */
    return {
      type: "message",
      text: "Unknown action. Usage: /schedule list | add | remove | enable | disable | update | run",
    }
  },
}
