import { watch } from "node:fs"
import { execFile } from "node:child_process"
import { resolve } from "node:path"
import type { SlashCommand, CommandResult, CommandContext } from "./types.js"

let activeWatcher: ReturnType<typeof watch> | null = null
let pendingRun: ReturnType<typeof setTimeout> | null = null
let activeTarget: { pattern: string; command: string } | null = null
let lastRun: { ok: boolean; at: number } | null = null
let runningCommand = false

function stopWatcher(): void {
  if (pendingRun) clearTimeout(pendingRun)
  pendingRun = null
  activeWatcher?.close()
  activeWatcher = null
  activeTarget = null
  lastRun = null
  runningCommand = false
}

function formatAgo(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  return `${Math.floor(minutes / 60)}h ago`
}

/**
 * Footer line for the active watcher, or undefined when none is running.
 * Truncates the command so the line fits `columns` (the footer is one row).
 */
export function getWatchStatusLine(now: number = Date.now(), columns: number = 80): string | undefined {
  if (!activeWatcher || !activeTarget) return undefined
  const outcome = runningCommand
    ? "running…"
    : lastRun
      ? `last run ${lastRun.ok ? "✓" : "✗"} ${formatAgo(now - lastRun.at)}`
      : "no runs yet"
  const target = activeTarget.pattern.replace(/\s+/g, " ")
  const command = activeTarget.command.replace(/\s+/g, " ")
  const prefix = `👁 Watching ${target} → `
  const suffix = ` · ${outcome}`
  // The eye emoji takes two cells but counts as one UTF-16 pair; budget one extra cell.
  const room = columns - 1 - prefix.length - suffix.length - 1
  const shown = command.length <= room ? command : room >= 2 ? `${command.slice(0, room - 1)}…` : "…"
  return `${prefix}${shown}${suffix}`
}

export function matchGlob(
  pattern: string,
  filename: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  // Only Windows uses `\` as a path separator; on POSIX `\` can be a literal filename character.
  const normalizedFilename = platform === "win32" ? filename.replace(/\\/g, "/") : filename
  const regex = pattern.replace(
    /\\[*?\\.+^${}()|[\]]|\/\*\*\/|\/\*\*|\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g,
    (token) => {
      if (token.length === 2 && token[0] === "\\") {
        return `\\${token[1]!}`
      }
      switch (token) {
        case "/**/":
          return "(?:/.*/|/)"
        case "/**":
          return "(?:/.*)?"
        case "**/":
          return "(?:.*/)?"
        case "**":
          return ".*"
        case "*":
          return "[^/]*"
        case "?":
          return "[^/]"
        default:
          return `\\${token}`
      }
    },
  )
  return new RegExp(`^${regex}$`).test(normalizedFilename)
}

function isGlob(path: string): boolean {
  return /[*?{]/.test(path)
}

function getWatchRoot(pattern: string): string {
  const parts = pattern.split("/")
  const staticParts: string[] = []
  for (const part of parts) {
    if (isGlob(part)) break
    staticParts.push(part)
  }
  return staticParts.length > 0 ? staticParts.join("/") : "."
}

export const watchCommand: SlashCommand = {
  name: "watch",
  description: "Watch files and run a command on change",
  argumentHint: "<path|glob> <command>",
  usage: "Usage: /watch <path|glob> <command>\n\n  /watch source npm test          Watch a directory\n  /watch source/**/*.ts npm test   Watch with glob pattern\n  /watch stop                      Stop the active watcher\n\nGlob patterns are supported. Changes are debounced (300ms).",
  async execute(args: string, _context: CommandContext): Promise<CommandResult> {
    const trimmed = args.trim()

    if (trimmed === "stop") {
      if (activeWatcher) {
        stopWatcher()
        return { type: "message", text: "File watcher stopped." }
      }
      return { type: "message", text: "No active watcher." }
    }

    if (!trimmed) {
      const status = activeWatcher && activeTarget
        ? `Active\nWatching: ${activeTarget.pattern}\nCommand: ${activeTarget.command}`
        : "Inactive"
      return {
        type: "message",
        text: `Watcher: ${status}\nUsage: /watch <path|glob> <command>\nExample: /watch source/**/*.ts tsc --noEmit\nStop: /watch stop`,
      }
    }

    const parts = trimmed.split(/\s+/)
    const watchPattern = parts[0]!
    const command = parts.slice(1).join(" ")

    if (!command) {
      return { type: "message", text: "Missing command. Usage: /watch <path|glob> <command>" }
    }

    stopWatcher()

    const hasGlob = isGlob(watchPattern)
    const watchDir = hasGlob ? resolve(getWatchRoot(watchPattern)) : resolve(watchPattern)

    try {
      activeWatcher = watch(watchDir, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        if (filename.includes("node_modules") || filename.includes(".git") || filename.includes("build/")) return

        if (hasGlob) {
          const root = getWatchRoot(watchPattern)
          const fullRelative = root === "." ? filename : `${root}/${filename}`
          if (!matchGlob(watchPattern, fullRelative)) return
        }

        if (pendingRun) clearTimeout(pendingRun)
        pendingRun = setTimeout(() => {
          pendingRun = null
          _context.showStatus(`AUTOMATION  /watch · ${filename} changed → ${command}`)
          const thisWatcher = activeWatcher
          runningCommand = true
          execFile("/bin/sh", ["-c", command], { timeout: 30_000, cwd: process.cwd() }, (err, stdout, stderr) => {
            // Ignore runs that finish after the watcher was stopped or replaced.
            if (thisWatcher && thisWatcher === activeWatcher) {
              runningCommand = false
              lastRun = { ok: !err, at: Date.now() }
            }
            const output = (stdout + stderr).trim()
            let failure = ""
            if (err) {
              failure = err.killed
                ? `${filename} changed → ${command} timed out`
                : `${filename} changed → ${command} failed with exit code ${err.code ?? err.signal ?? "unknown"}`
            }
            if (failure || output) {
              process.stderr.write(`\n[AUTOMATION /watch] ${failure || `${filename} changed → ${command}`}\n${output ? `${output}\n` : ""}`)
            }
          })
        }, 300)
      })
    } catch (err: any) {
      return { type: "message", text: `Watch failed: ${err.message ?? err}` }
    }
    activeTarget = { pattern: watchPattern, command }

    const displayPath = hasGlob ? `${watchPattern} (watching ${watchDir})` : watchPattern
    return {
      type: "message",
      text: `Watching ${displayPath} → ${command}\nUse /watch stop to disable.`,
    }
  },
}
