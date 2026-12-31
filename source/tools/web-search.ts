import type { ToolDefinition, ToolResult } from "./types.js";

/** Same bound as fetch_url; covers both the request and reading the body. */
export const SEARCH_TIMEOUT_MS = 30_000;

const DEFAULT_MAX_RESULTS = 8;
const MAX_RESULTS = 30;

/** A puzzle that DuckDuckGo shows after too many searches, usually with status 202. */
const CHALLENGE = /anomaly-modal|challenge-form/;

export const webSearchTool: ToolDefinition = {
  schema: {
    name: "web_search",
    description:
      "Search the web for information. Returns a list of search results with titles, URLs, and snippets.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search query",
        },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: MAX_RESULTS,
          description: `Maximum results to return (default: ${DEFAULT_MAX_RESULTS})`,
        },
      },
      required: ["query"],
    },
  },

  async execute(input): Promise<ToolResult> {
    const query = input.query;
    if (typeof query !== "string" || !query.trim()) {
      return { output: "A non-empty search query is required.", isError: true };
    }
    const requestedLimit = input.max_results;
    if (requestedLimit !== undefined && (
      typeof requestedLimit !== "number" ||
      !Number.isSafeInteger(requestedLimit) ||
      requestedLimit < 1 ||
      requestedLimit > MAX_RESULTS
    )) {
      return { output: `max_results must be an integer between 1 and ${MAX_RESULTS}`, isError: true };
    }
    const limit = requestedLimit ?? DEFAULT_MAX_RESULTS;

    try {
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Agav-CLI/0.1",
        },
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      });

      if (!res.ok) {
        return { output: `Search failed: HTTP ${res.status}`, isError: true };
      }

      const html = await res.text();
      const results = parseResults(html);

      if (res.status === 202 || (results.length === 0 && CHALLENGE.test(html))) {
        return {
          output: "Search failed: DuckDuckGo asked for a bot check instead of answering. Try again later, or open a known page with fetch_url.",
          isError: true,
        };
      }
      if (results.length === 0) {
        return { output: "No results found.", isError: false };
      }

      const formatted = results
        .slice(0, limit)
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
        .join("\n\n");

      return { output: formatted, isError: false };
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        return { output: `Search timed out after ${SEARCH_TIMEOUT_MS / 1000}s.`, isError: true };
      }
      return {
        output: `Search failed: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  },
};

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** Extract result rows from DuckDuckGo's lightweight HTML response. */
function parseResults(html: string): SearchResult[] {
  const results: SearchResult[] = [];

  const linkRegex = /<a[^>]+class="result__a"[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs;
  const snippetRegex = /<a[^>]+class="result__snippet"[^>]*>(.*?)<\/a>/s;

  const links = [...html.matchAll(linkRegex)];

  for (let i = 0; i < links.length; i++) {
    const link = links[i]!;
    let url = link[1] ?? "";
    const title = stripTags(link[2] ?? "");
    // Only look for a snippet between this result's link and the next one,
    // so a result without a snippet never borrows a later result's text.
    const start = link.index! + link[0].length;
    const end = links[i + 1]?.index ?? html.length;
    const snippet = stripTags(html.slice(start, end).match(snippetRegex)?.[1] ?? "");

    // DuckDuckGo wraps URLs in a redirect
    const uddg = url.match(/uddg=([^&]+)/);
    if (uddg) {
      try {
        url = decodeURIComponent(uddg[1]!);
      } catch {
        // One undecodable redirect should not discard the other results.
        continue;
      }
    }

    if (title && url) {
      results.push({ title, url, snippet });
    }
  }

  return results;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    // In one pass: `&amp;lt;` is the text `&lt;`, not `<`.
    .replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (entity, hex?: string, decimal?: string, name?: string) => {
      if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : entity;
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}
