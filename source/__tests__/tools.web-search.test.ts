import { afterEach, describe, expect, it, vi } from "vitest";

import { SEARCH_TIMEOUT_MS, webSearchTool } from "../tools/web-search.js";

const search = () => webSearchTool.execute({ query: "agav" });

/** A fetch that never settles on its own and only rejects when its signal aborts. */
function hangingFetch() {
  return vi.fn((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // would hang forever, which is the bug
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  );
}

describe("tools/web_search", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("aborts a hung request after SEARCH_TIMEOUT_MS and reports a timeout", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const fetchMock = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const pending = search();
    expect(timeout).toHaveBeenCalledWith(SEARCH_TIMEOUT_MS);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);

    // What AbortSignal.timeout does when the deadline passes.
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

    await expect(pending).resolves.toEqual({ output: "Search timed out after 30s.", isError: true });
  });

  it("keeps reporting other network errors as search failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    await expect(search()).resolves.toEqual({ output: "Search failed: fetch failed", isError: true });
  });

  it("defaults to eight parsed results and allows a smaller or larger limit", async () => {
    const html = Array.from({ length: 10 }, (_, i) =>
      `<a class="result__a" href="https://example.com/${i + 1}">Item ${i + 1}</a>`,
    ).join("");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html)));
    const titles = (output: string) => output.split("\n").filter((line) => /^\d+\./.test(line));
    expect(titles((await search()).output)).toEqual(Array.from({ length: 8 }, (_, i) => `${i + 1}. Item ${i + 1}`));
    expect(titles((await webSearchTool.execute({ query: "agav", max_results: 2 })).output)).toEqual(["1. Item 1", "2. Item 2"]);
    expect(titles((await webSearchTool.execute({ query: "agav", max_results: 30 })).output)).toHaveLength(10);
  });

  it.each([0, -1, 1.5, "2", null, 31, Number.MAX_SAFE_INTEGER + 1])(
    "reports an invalid max_results (%s) before fetching",
    async (max_results) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(""));
      vi.stubGlobal("fetch", fetchMock);
      const result = await webSearchTool.execute({ query: "agav", max_results });
      expect(result).toEqual({ output: "max_results must be an integer between 1 and 30", isError: true });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["absent", {}],
    ["empty", { query: "" }],
    ["whitespace-only", { query: " \t\n " }],
    ["a number", { query: 42 }],
    ["null", { query: null }],
  ])("returns a validation error before fetching when the query is %s", async (_label, input) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(""));
    vi.stubGlobal("fetch", fetchMock);
    const result = await webSearchTool.execute(input as Record<string, unknown>);
    expect(result).toEqual({ output: "A non-empty search query is required.", isError: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a nonblank query unchanged", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(""));
    vi.stubGlobal("fetch", fetchMock);
    await webSearchTool.execute({ query: "  agav cli " });
    expect(fetchMock).toHaveBeenCalledWith(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent("  agav cli ")}`,
      expect.anything(),
    );
  });

  it("returns parsed results for a normal response", async () => {
    const html =
      '<a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F&rut=x">Example <b>Site</b></a>' +
      '<a class="result__snippet" href="#">An &amp; example</a>';
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(html, { status: 200 })));

    await expect(search()).resolves.toEqual({
      output: "1. Example Site\n   https://example.com/\n   An & example",
      isError: false,
    });
  });

  it("keeps each snippet with its own result when one has no snippet", async () => {
    const row = (n: number, snippet?: string) =>
      `<div class="result"><a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F${n}%3Fa%3D1&rut=x">Item ${n}</a>` +
      (snippet ? `<a class="result__snippet" href="#">${snippet}</a>` : "") +
      "</div>";
    const html = row(1, "First") + row(2) + row(3, "Third") + row(4, "Fourth");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html)));

    await expect(search()).resolves.toEqual({
      output: [
        "1. Item 1\n   https://example.com/1?a=1\n   First",
        "2. Item 2\n   https://example.com/2?a=1\n   ",
        "3. Item 3\n   https://example.com/3?a=1\n   Third",
        "4. Item 4\n   https://example.com/4?a=1\n   Fourth",
      ].join("\n\n"),
      isError: false,
    });

    const capped = await webSearchTool.execute({ query: "agav", max_results: 3 });
    expect(capped.output).toBe(
      "1. Item 1\n   https://example.com/1?a=1\n   First\n\n" +
        "2. Item 2\n   https://example.com/2?a=1\n   \n\n" +
        "3. Item 3\n   https://example.com/3?a=1\n   Third",
    );
  });

  it("skips a result whose redirect cannot be decoded and keeps the rest", async () => {
    const row = (n: number, target = `https%3A%2F%2Fexample.com%2F${n}`) =>
      `<a class="result__a" href="https://duckduckgo.com/l/?uddg=${target}&rut=x">Item ${n}</a>` +
      `<a class="result__snippet" href="#">Snippet ${n}</a>`;
    const html = row(1) + row(2, "https%3A%2F%2Fexample.com%2F%E0%A4%A") + row(3) + row(4);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html)));

    await expect(webSearchTool.execute({ query: "agav", max_results: 2 })).resolves.toEqual({
      output: "1. Item 1\n   https://example.com/1\n   Snippet 1\n\n2. Item 3\n   https://example.com/3\n   Snippet 3",
      isError: false,
    });
  });

  it("decodes the entities of a title and a snippet once", async () => {
    const html =
      '<a class="result__a" href="https://example.com/">What do &amp;lt; and &#38;gt; stand for?</a>' +
      '<a class="result__snippet" href="#"><b>&amp;lt;</b> is &lt;&nbsp;&#x2014; &quot;it&#39;s&quot; &apos;&#x1F600;&apos; &euro; &#x110000; AT&T &; </a>';
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(html)));

    await expect(search()).resolves.toEqual({
      output: `1. What do &lt; and &gt; stand for?\n   https://example.com/\n   &lt; is < \u2014 "it's" '\u{1F600}' &euro; &#x110000; AT&T &;`,
      isError: false,
    });
  });

  it.each([
    ["with status 202", '<form id="challenge-form"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></form>', 202],
    ["with status 200", '<form id="challenge-form"></form>', 200],
    ["without a page", "", 202],
  ])("reports a bot check %s as an error", async (_label, html, status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(html, { status })));
    const result = await search();
    expect(result.isError).toBe(true);
    expect(result.output).toContain("bot check");
  });

  it("keeps results that only mention the bot check", async () => {
    const html = '<a class="result__a" href="https://example.com/">What is anomaly-modal?</a>';
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(html)));
    await expect(search()).resolves.toMatchObject({ isError: false });
  });

  it("reports no results when every redirect is undecodable", async () => {
    const html = '<a class="result__a" href="https://duckduckgo.com/l/?uddg=%ZZ&rut=x">Broken</a>';
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html)));

    await expect(search()).resolves.toEqual({ output: "No results found.", isError: false });
  });
});
