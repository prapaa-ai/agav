import { watch } from "node:fs"
import { execFile } from "node:child_process"
import { resolve } from "node:path"
import type { SlashCommand, CommandResult, CommandContext } from "./types.js"

let activeWatcher: ReturnType<typeof watch> | null = null
let pendingRun: ReturnType<typeof setTimeout> | null = null
let activeTarget: { pattern: string; command: string } | null = null

function stopWatcher(): void {
  if (pendingRun) clearTimeout(pendingRun)
  pendingRun = null
  activeWatcher?.close()
  activeWatcher = null
  activeTarget = null
}

const WATCH_TIMEOUT_MS = 30_000

/** Text to report for a finished /watch command: its captured output plus a failure or timeout diagnostic. */
export function formatWatchReport(
  filename: string,
  command: string,
  error: (Error & { code?: number | string; killed?: boolean; signal?: string | null }) | null,
  stdout: string,
  stderr: string,
): string | null {
  const output = `${stdout ?? ""}${stderr ?? ""}`.trim()
  let diagnostic = ""
  if (error) {
    if (error.killed || error.signal === "SIGTERM") {
      diagnostic = `timed out after ${WATCH_TIMEOUT_MS / 1000}s`
    } else if (typeof error.code === "number") {
      diagnostic = `failed with exit code ${error.code}`
    } else {
      diagnostic = `failed: ${error.message}`
    }
  }
  if (!output && !diagnostic) return null
  const lines = [`[AUTOMATION /watch] ${filename} changed → ${command}`]
  if (diagnostic) lines.push(`/watch command ${diagnostic}`)
  if (output) lines.push(output)
  return `\n${lines.join("\n")}\n`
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
          execFile("/bin/sh", ["-c", command], { timeout: WATCH_TIMEOUT_MS, cwd: process.cwd() }, (err, stdout, stderr) => {
            const report = formatWatchReport(filename, command, err, stdout, stderr)
            if (report) process.stderr.write(report)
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
