import type { SlashCommand, CommandResult } from "./types.js"
import { listSessions } from "../config/history.js"
import { listResumableSessions } from "../sessions/history.js"
import { resolveUseColor } from "../utils/color.js"
import { openResourceManager } from "./resource-manager.js"

const MIN_PREFIX_LENGTH = 8

/** Return the shortest ID prefix (at least `minLength`) unique among `allIds`. */
function uniqueIdPrefix(id: string, allIds: readonly string[], minLength = MIN_PREFIX_LENGTH): string {
  const start = Math.min(minLength, id.length)
  for (let len = start; len < id.length; len++) {
    const prefix = id.slice(0, len)
    if (!allIds.some((other) => other !== id && other.startsWith(prefix))) {
      return prefix
    }
  }
  return id
}

/** Highlight all case-insensitive occurrences of `query` in `text`. */
function highlightSnippet(text: string, query: string, useColor: boolean): string {
  if (!query) return text

  const open = useColor ? "\x1b[7m" : "["
  const close = useColor ? "\x1b[27m" : "]"

  // Match on the original text: lowercasing can change a string's length (İ becomes
  // two code units), which would shift indexes found in a lowercased copy.
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")
  return text.replace(pattern, (match) => open + match + close)
}

/** Search saved session history for a keyword match. */
export const searchCommand: SlashCommand = {
  name: "search",
  description: "Search past sessions by keyword, name, or title",
  argumentHint: "<query>",
  usage: "Usage: /search <query>\n\n  /search OAuth\n  /search provider bug\n\nSearches saved session messages, names, and titles for the given keyword.\nResults show matching sessions with context.",
  async execute(args: string, context): Promise<CommandResult> {
    if (!args.trim()) {
      const interactive = openResourceManager("search-history", context);
      if (interactive) return interactive;
    }
    const query = args.trim().toLowerCase()
    if (!query) {
      return { type: "message", text: "Usage: /search <keyword>" }
    }

    const sessions = await listSessions()
    const matches: Array<{
      id: string
      title: string
      date: string
      msgs: number
      snippets: string[]
      matchCount: number
      metaMatch: string
    }> = []

    const useColor = resolveUseColor(process.env, process.stderr.isTTY)

    for (const session of sessions) {
      let matchCount = 0
      const snippets: string[] = []

      for (const msg of session.messages) {
        for (const block of msg.content) {
          const text = block.text ?? block.toolResult ?? ""
          const lower = text.toLowerCase()
          if (!lower.includes(query)) continue

          matchCount++
          if (snippets.length < 3) {
            const idx = lower.indexOf(query)
            const start = Math.max(0, idx - 50)
            const end = Math.min(text.length, idx + query.length + 50)
            const rawSnippet =
              (start > 0 ? "…" : "") +
              text.slice(start, end).replace(/\n/g, " ") +
              (end < text.length ? "…" : "")
            snippets.push(highlightSnippet(rawSnippet, query, useColor))
          }
        }
      }

      // Metadata match: the saved session name (when present) and/or title.
      const name = session.name?.trim()
      const title = session.title?.trim()
      const nameHit = name ? name.toLowerCase().includes(query) : false
      const titleHit = title ? title.toLowerCase().includes(query) : false
      const metaParts: string[] = []
      if (nameHit && titleHit && name === title) {
        metaParts.push(`name/title "${name}"`)
      } else {
        if (nameHit) metaParts.push(`name "${name}"`)
        if (titleHit) metaParts.push(`title "${title}"`)
      }
      const metaMatch = metaParts.length > 0 ? `matched ${metaParts.join(" and ")}` : ""

      if (matchCount > 0 || metaMatch) {
        matches.push({
          id: session.id,
          title: session.title,
          date: new Date(session.createdAt).toLocaleString(),
          msgs: session.messages.length,
          snippets,
          matchCount,
          metaMatch,
        })
      }

      if (matches.length >= 10) break
    }

    if (matches.length === 0) {
      return { type: "message", text: `No sessions matching "${query}".` }
    }

    // /resume matches prefixes against every resumable session, which includes
    // detached runtime sessions not in the saved history, so check against those too.
    const resumable = await listResumableSessions().catch(() => [])
    const allIds = [...new Set([...sessions.map((s) => s.id), ...resumable.map((s) => s.id)])]
    const lines = matches.map((m, i) => {
      const prefix = uniqueIdPrefix(m.id, allIds)
      const header = `  ${i + 1}. ${m.title}`
      const facts = [`${m.msgs} msgs`, m.date]
      if (m.matchCount > 0) facts.push(`${m.matchCount} match${m.matchCount > 1 ? "es" : ""}`)
      if (m.metaMatch) facts.push(m.metaMatch)
      const meta = `     ${facts.join(" · ")}`
      const context = m.snippets.map((s) => `     ${s}`).join("\n")
      const resume = `     /resume ${prefix}`
      return context ? `${header}\n${meta}\n${context}\n${resume}` : `${header}\n${meta}\n${resume}`
    })

    const summary = matches.length === 1
      ? `1 session matches "${query}":`
      : `${matches.length} sessions match "${query}":`

    return {
      type: "message",
      text: `${summary}\n\n${lines.join("\n\n")}`,
      plainText: true,
    }
  },
}

export const searchHistoryCommand: SlashCommand = { ...searchCommand, name: "search-history" }
