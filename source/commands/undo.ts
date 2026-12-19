import type { SlashCommand, CommandResult } from "./types.js"
import { performUndo, performUndoAt, previewUndoAt, hasUndo, getUndoStack } from "../utils/undo.js"
import { computeDiff } from "../utils/diff.js"

const USAGE =
  "Usage: /undo [list|show <n>|<n>]\n\n" +
  "/undo        Restores the previous version of the last file modified by the agent.\n" +
  "/undo <n>    Restores the change numbered <n> in /undo list, keeping newer changes.\n" +
  "/undo list   Lists the tracked changes without reverting any.\n" +
  "/undo show <n>  Shows the diff /undo <n> would apply, without changing files.\n" +
  "Only tracks file writes and edits from the current session."

/** Describe what reverting the entry at `index` would change, without touching files. */
async function showEntry(index: number, n: number): Promise<CommandResult> {
  try {
    const preview = await previewUndoAt(index)
    if (!preview) {
      return { type: "message", text: "Undo preview failed." }
    }
    const header = `Undo entry ${n}: ${preview.tool} → ${preview.path}`
    if (preview.restore === null) {
      if (preview.current === null) {
        return { type: "message", text: `${header}\nThe file was created by this change and no longer exists; reverting changes nothing.` }
      }
      return { type: "message", text: `${header}\nThe file was created by this change; reverting would delete it.` }
    }
    if (preview.current === preview.restore) {
      return { type: "message", text: `${header}\nThe file already matches the content reverting would restore.` }
    }
    const lines = computeDiff(preview.current ?? "", preview.restore).map((line) => {
      if (line.type === "separator") return line.text
      return `${line.type === "add" ? "+" : line.type === "remove" ? "-" : " "} ${line.text}`
    })
    const note = preview.current === null ? "\nThe file no longer exists; reverting would recreate it." : ""
    return {
      type: "message",
      text: `${header}${note}\nDiff from the current file to the restored content:\n${lines.join("\n")}`,
      plainText: true,
    }
  } catch (err) {
    return {
      type: "message",
      text: `Undo preview failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/** Revert the most recent tracked file change, or the selected stack entry. */
export const undoCommand: SlashCommand = {
  name: "undo",
  description: "Revert the last file change",
  autoSubmit: true,
  argumentChoices: ["list", "show"],
  usage: USAGE,
  async execute(args: string): Promise<CommandResult> {
    const target = args.trim()

    if (target === "list") {
      const stack = getUndoStack()
      if (stack.length === 0) {
        return { type: "message", text: "No changes to undo." }
      }
      const lines = stack.map((e, i) => {
        const ago = Math.round((Date.now() - e.timestamp) / 1000)
        return `  ${stack.length - i}. ${e.tool} → ${e.path} (${ago}s ago)`
      })
      return { type: "message", text: "Undo stack:\n" + lines.join("\n") }
    }

    const show = /^show(\s|$)/.test(target)
    const entryArg = show ? target.slice(4).trim() : target

    if (show || /^\d+$/.test(target) || /^[+-]?[\d.]/.test(target)) {
      const stack = getUndoStack()
      if (stack.length === 0) {
        return { type: "message", text: "Nothing to undo." }
      }
      // Only plain digits select an entry; signed, fractional, or suffixed
      // values are malformed and must never mutate files.
      const n = /^\d+$/.test(entryArg) ? Number(entryArg) : NaN
      if (!Number.isInteger(n) || n < 1 || n > stack.length) {
        return {
          type: "message",
          text: `Invalid undo entry: ${target}. Use /undo list to see entry numbers (1-${stack.length}).\n\n${USAGE}`,
        }
      }
      if (show) {
        return showEntry(stack.length - n, n)
      }
      // List numbers count 1 = most recent, so entry <n> sits at index length - n.
      try {
        const result = await performUndoAt(stack.length - n)
        if (!result) {
          return { type: "message", text: "Undo failed." }
        }
        return {
          type: "message",
          text: `Reverted ${result.tool} on ${result.path}`,
        }
      } catch (err) {
        return {
          type: "message",
          text: `Undo failed: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    }

    if (target !== "") {
      return { type: "message", text: `Unknown argument: ${target}\n\n${USAGE}` }
    }

    if (!hasUndo()) {
      return { type: "message", text: "Nothing to undo." }
    }

    try {
      const result = await performUndo()
      if (!result) {
        return { type: "message", text: "Undo failed." }
      }

      return {
        type: "message",
        text: `Reverted ${result.tool} on ${result.path}`,
      }
    } catch (err) {
      return {
        type: "message",
        text: `Undo failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  },
}
