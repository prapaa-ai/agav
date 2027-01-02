import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../config/history.js", () => ({
  listSessions: vi.fn(),
}));
vi.mock("../sessions/history.js", () => ({
  listResumableSessions: vi.fn(),
}));

import { listSessions } from "../config/history.js";
import { listResumableSessions } from "../sessions/history.js";
import { searchCommand, searchHistoryCommand } from "../commands/search-history.js";
import type { CommandContext } from "../commands/types.js";
import type { SessionRecord } from "../config/history.js";

const listSessionsMock = vi.mocked(listSessions);
const listResumableSessionsMock = vi.mocked(listResumableSessions);

const context = {} as CommandContext;

const session = (overrides: Partial<SessionRecord>): SessionRecord => ({
  id: "01234567-89ab-cdef-0123-456789abcdef",
  createdAt: "2026-01-01T00:00:00.000Z",
  model: "test-model",
  provider: "test-provider",
  title: "Untitled session",
  messages: [],
  ...overrides,
});

const textMessage = (text: string) =>
  ({ role: "user", content: [{ type: "text", text }] }) as SessionRecord["messages"][number];

const run = (query: string) => searchCommand.execute(query, context);

describe("commands/search-history", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listSessionsMock.mockResolvedValue([]);
    // By default every saved session is resumable and there are no runtime-only sessions.
    listResumableSessionsMock.mockImplementation(() => listSessionsMock());
    vi.stubEnv("NO_COLOR", "1");
    vi.stubEnv("FORCE_COLOR", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("matches a session by its saved name even when no message text matches", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "aaaaaaaa-1111-2222-3333-444444444444",
        name: "OAuth provider bug",
        title: "generic title",
        messages: [textMessage("nothing relevant here")],
      }),
    ]);

    const result = await run("oauth");

    expect(result.type).toBe("message");
    expect((result as { plainText?: boolean }).plainText).toBe(true);
    const text = (result as { text: string }).text;
    expect(text).toContain('matched name "OAuth provider bug"');
    expect(text).toContain("1 session matches");
    expect(text).toContain("/resume aaaaaaaa");
    // No message matched, so no excerpt may be fabricated.
    expect(text).not.toContain("nothing relevant here");
    // No message matches: the result must not claim any.
    expect(text).not.toMatch(/\d+ match(es)?( ·|$)/);
  });

  it("matches a session by its title when it has no saved name", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "bbbbbbbb-1111-2222-3333-444444444444",
        title: "Refactor tokenizer pipeline",
        messages: [textMessage("unrelated message body")],
      }),
    ]);

    const result = await run("tokenizer");

    const text = (result as { text: string }).text;
    expect(text).toContain('matched title "Refactor tokenizer pipeline"');
    expect(text).not.toContain("unrelated message body");
  });

  it("returns a session once when name/title and messages all match", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "cccccccc-1111-2222-3333-444444444444",
        name: "deploy the gateway",
        title: "deploy the gateway",
        messages: [textMessage("we deploy the gateway on friday")],
      }),
    ]);

    const result = await run("deploy");

    const text = (result as { text: string }).text;
    expect(text).toContain("1 session matches");
    expect(text.match(/1\. deploy the gateway/g)).toHaveLength(1);
    // Both the message match count and the metadata match are shown.
    expect(text).toContain("1 match");
    expect(text).toContain('matched name/title "deploy the gateway"');
    // The message excerpt is still present with highlighted match.
    expect(text).toContain("we [deploy] the gateway on friday");
  });

  it("still matches sessions that have neither a name nor a title hit", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "dddddddd-1111-2222-3333-444444444444",
        messages: [textMessage("the cache eviction bug is back")],
      }),
    ]);

    const result = await run("eviction");

    const text = (result as { text: string }).text;
    expect(text).toContain("1 session matches");
    expect(text).toContain("1 match");
    expect(text).not.toContain("matched ");
    expect(text).toContain("the cache [eviction] bug is back");
  });

  it("reports no sessions when nothing matches", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        name: "alpha",
        title: "beta",
        messages: [textMessage("gamma delta")],
      }),
    ]);

    const result = await run("omega");

    expect(result).toEqual({ type: "message", text: 'No sessions matching "omega".' });
  });

  it("matches name, title, and message text case-insensitively", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "eeeeeeee-1111-2222-3333-444444444444",
        name: "Release Checklist",
        title: "untouched",
        messages: [textMessage("nothing")],
      }),
      session({
        id: "ffffffff-1111-2222-3333-444444444444",
        name: undefined,
        title: "LINUX Build Notes",
        messages: [textMessage("nothing")],
      }),
      session({
        id: "99999999-1111-2222-3333-444444444444",
        title: "untouched",
        messages: [textMessage("The PIPELINE failed")],
      }),
    ]);

    const result = await run("release");

    const text = (result as { text: string }).text;
    expect(text).toContain('matched name "Release Checklist"');
    expect(text).toContain("1 session matches");

    const titleResult = await run("linux");
    expect((titleResult as { text: string }).text).toContain('matched title "LINUX Build Notes"');

    const messageResult = await run("pipeline");
    expect((messageResult as { text: string }).text).toContain("The [PIPELINE] failed");
  });

  it("uses ANSI inverse highlighting when colors are enabled and brackets when disabled", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "1a2b3c4d-1111-2222-3333-444444444444",
        messages: [textMessage("Fix Auth and auth refresh")],
      }),
    ]);

    vi.stubEnv("NO_COLOR", undefined);
    vi.stubEnv("FORCE_COLOR", "1");
    const colored = await run("auth");
    const coloredText = (colored as { text: string }).text;
    expect(coloredText).toContain("Fix \x1b[7mAuth\x1b[27m and \x1b[7mauth\x1b[27m refresh");

    vi.stubEnv("NO_COLOR", "1");
    const plain = await run("auth");
    const plainText = (plain as { text: string }).text;
    expect(plainText).toContain("Fix [Auth] and [auth] refresh");
    expect(plainText).not.toContain("\x1b[");
  });

  it("prints an unambiguous /resume command for each result and preserves order", async () => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "1a2b3c4d-0001-0000-0000-000000000000",
        title: "First match",
        messages: [textMessage("token refresh flow")],
      }),
      session({
        id: "1a2b3c4d-0002-0000-0000-000000000000",
        title: "Unrelated colliding session",
        messages: [textMessage("no hit here")],
      }),
      session({
        id: "99887766-0000-0000-0000-000000000000",
        title: "Second match",
        messages: [textMessage("another token issue")],
      }),
    ]);

    const result = await run("token");
    const text = (result as { text: string }).text;

    expect(text).toContain("2 sessions match");
    expect(text).not.toContain("Tip: /resume");
    expect(text).toContain("/resume 1a2b3c4d-0001");
    expect(text).toContain("/resume 99887766");
    expect(text.indexOf("/resume 1a2b3c4d-0001")).toBeLessThan(text.indexOf("/resume 99887766"));
  });

  it("makes the /resume prefix unambiguous among everything /resume matches, including runtime sessions", async () => {
    const saved = session({ id: "abcdef12-0001-0000-0000-000000000000", title: "Saved", messages: [textMessage("token here")] });
    listSessionsMock.mockResolvedValue([saved]);
    // A detached session that is resumable but not in the saved history, sharing the first 8 characters.
    const runtimeOnly = session({ id: "abcdef12-0002-0000-0000-000000000000", title: "Running in the background" });
    listResumableSessionsMock.mockResolvedValue([saved, runtimeOnly]);

    const text = (await run("token") as { text: string }).text;
    expect(text).toContain("/resume abcdef12-0001");
    expect(text).not.toMatch(/\/resume abcdef12\s/);
  });

  it("highlights the matched text itself after characters whose lowercase form is longer", async () => {
    listSessionsMock.mockResolvedValue([
      session({ id: "11112222-0000-0000-0000-000000000000", title: "Trip", messages: [textMessage("İstanbul parser bug")] }),
    ]);
    const text = (await run("parser") as { text: string }).text;
    expect(text).toContain("İstanbul [parser] bug");
  });

  it("keeps the ten-session limit, counting metadata matches toward it", async () => {
    const many: SessionRecord[] = [];
    for (let i = 0; i < 12; i++) {
      many.push(
        session({
          id: `${String(i).padStart(8, "0")}-1111-2222-3333-444444444444`,
          name: `needle session ${i}`,
          title: `untouched ${i}`,
          messages: [textMessage("no match in messages")],
        }),
      );
    }
    listSessionsMock.mockResolvedValue(many);

    const result = await run("needle");

    const text = (result as { text: string }).text;
    expect(text.split("\n")[0]).toBe('More than 10 sessions match "needle"; showing the first 10:');
    expect(text.match(/needle session/g)).toHaveLength(10);
    expect(text).not.toContain("needle session 10");
    expect(text).not.toContain("needle session 11");
    expect(text).toContain("More matches available. Increase --limit");
  });

  it("raises the limit for multiword searches without warning about nonmatches", async () => {
    listSessionsMock.mockResolvedValue([
      ...Array.from({ length: 11 }, (_, i) => session({ id: String(i), title: `provider bug ${i}` })),
      session({ title: "provider only" }),
    ]);

    const text = (await run("--limit 11 provider bug") as { text: string }).text;
    expect(text.split("\n")[0]).toBe('11 sessions match "provider bug":');
    expect(text).toContain("11. provider bug 10");
    expect(text).not.toContain("More matches available");
  });

  it("warns on an extra match past unrelated sessions through /search-history", async () => {
    listSessionsMock.mockResolvedValue([
      session({ id: "first", messages: [textMessage("fix provider bug")] }),
      session({ id: "other" }),
      session({ id: "last", name: "provider bug" }),
    ]);

    const result = await searchHistoryCommand.execute("--limit 1 provider bug", context);
    const text = (result as { text: string }).text;
    expect(text.split("\n")[0]).toBe('More than 1 session matches "provider bug"; showing the first:');
    expect(text).toContain("fix [provider bug]");
    expect(text).toContain("/resume first");
    expect(text).not.toContain("/resume last");
    expect(text).toContain("More matches available. Increase --limit");
  });

  it.each(["0 bug", "-1 bug", "1.5 bug", "2x bug", "101 bug", ""])(
    "rejects invalid --limit arguments before loading sessions: %s", async (args) => {
      expect(await run(`--limit ${args}`)).toMatchObject({
        text: "--limit must be a whole number from 1 to 100.\nUsage: /search [--limit 1-100] [--titles-only] [--] <query>",
      });
      expect(listSessionsMock).not.toHaveBeenCalled();
    },
  );

  it.each(["--limit 25", "--limit=25"])("asks for a query after a valid limit: %s", async (args) => {
    expect(await run(args)).toMatchObject({
      text: "Enter a search query after --limit.\nUsage: /search [--limit 1-100] [--titles-only] [--] <query>",
    });
    expect(listSessionsMock).not.toHaveBeenCalled();
  });

  it("accepts the maximum limit and keeps flags within the query literal", async () => {
    listSessionsMock.mockResolvedValue([session({ title: "try --limit 5" })]);
    const text = (await run("--limit=100 try --limit 5") as { text: string }).text;
    expect(text).toContain('matched title "try --limit 5"');
  });

  it("preserves the interactive no-argument flow and empty-query usage message", async () => {
    // Headless context: no showResourceTUI, so the bare command falls through
    // to the usage message instead of opening the picker.
    const result = await searchCommand.execute("", context);
    expect(result).toEqual({ type: "message", text: "Usage: /search <keyword>" });
    expect(listSessionsMock).not.toHaveBeenCalled();
  });

  it("keeps /search-history as an exact alias of /search", async () => {
    expect(searchHistoryCommand.name).toBe("search-history");
    expect(searchHistoryCommand.description).toBe(searchCommand.description);

    listSessionsMock.mockResolvedValue([
      session({
        name: "alias probe",
        title: "untouched",
        messages: [textMessage("nothing")],
      }),
    ]);

    const text = (await searchHistoryCommand.execute("alias probe", context)) as { text: string };
    expect(text.text).toContain('matched name "alias probe"');
  });

  it("skips message content getters entirely with --titles-only", async () => {
    const unreadMessage = {
      role: "user" as const,
      get content(): never {
        throw new Error("Message content must not be inspected");
      },
    } as unknown as SessionRecord["messages"][number];

    listSessionsMock.mockResolvedValue([
      session({
        id: "11111111-aaaa-bbbb-cccc-000000000001",
        name: "release-prep",
        title: "Prep notes",
        messages: [unreadMessage],
      }),
      session({
        id: "22222222-aaaa-bbbb-cccc-000000000002",
        name: "unrelated",
        title: "Daily log",
        messages: [unreadMessage],
      }),
    ]);

    const res = (await run("--titles-only release")) as { text: string };
    expect(res.text).toContain("release-prep");
    expect(res.text).toContain("1 msgs");
    expect(res.text).not.toContain("Daily log");
    expect(res.text).not.toMatch(/\b\d+ match(?:es)?\b/);
  });

  it("filters before limiting, keeps newest-first deduplication, and emits unique /resume prefixes", async () => {
    const newestMessageOnly = session({
      id: "aaaaaaaa-0000-0000-0000-000000000001",
      createdAt: "2026-03-01T00:00:00.000Z",
      name: "daily-log",
      title: "Morning sync",
      messages: [textMessage("release mentioned only in transcript")],
    });
    const metaHitBoth = session({
      id: "11111111-aaaa-bbbb-cccc-000000000001",
      createdAt: "2026-02-01T00:00:00.000Z",
      name: "Release Prep",
      title: "Q4 Release Plan",
      messages: [textMessage("release appears inside a message too")],
    });
    const olderMetaHit = session({
      id: "33333333-aaaa-bbbb-cccc-000000000003",
      createdAt: "2026-01-15T00:00:00.000Z",
      title: "Q3 Release Notes",
      messages: [textMessage("nothing here")],
    });
    const collidingRuntimeOnly = session({
      id: "11111111-bbbb-bbbb-cccc-000000000099",
      createdAt: "2026-02-02T00:00:00.000Z",
      title: "Unrelated runtime",
      messages: [],
    });

    listSessionsMock.mockResolvedValue([newestMessageOnly, metaHitBoth, olderMetaHit]);
    listResumableSessionsMock.mockResolvedValue([
      newestMessageOnly,
      metaHitBoth,
      olderMetaHit,
      collidingRuntimeOnly,
    ]);

    const res = (await run("--titles-only --limit=1 release")) as { text: string };
    expect(res.text).toContain("More than 1 session matches");
    expect(res.text).toContain('matched name "Release Prep" and title "Q4 Release Plan"');
    expect(res.text).toContain("/resume 11111111-a");
    expect(res.text).not.toContain("Morning sync");
    expect(res.text).not.toContain("Q3 Release Notes");
    expect(res.text).not.toContain("appears inside");
    expect(res.text).not.toMatch(/\b\d+ match(?:es)?\b/);
    // Appears exactly once even though both name and title matched.
    expect(res.text.match(/Q4 Release Plan/g)?.length).toBe(2); // header + meta matched title

    const all = (await run("--titles-only release")) as { text: string };
    expect(all.text).toContain("2 sessions match");
    expect(all.text.indexOf("Q4 Release Plan")).toBeLessThan(all.text.indexOf("Q3 Release Notes"));
  });

  it.each([
    ["/search", "--titles-only --limit 5 Q4 Release Plan", searchCommand],
    ["/search", "--titles-only --limit=5 Q4 Release Plan", searchCommand],
    ["/search", "--limit 5 --titles-only Q4 Release Plan", searchCommand],
    ["/search", "--limit=5 --titles-only Q4 Release Plan", searchCommand],
    ["/search-history", "--titles-only --limit 5 Q4 Release Plan", searchHistoryCommand],
    ["/search-history", "--titles-only --limit=5 Q4 Release Plan", searchHistoryCommand],
    ["/search-history", "--limit 5 --titles-only Q4 Release Plan", searchHistoryCommand],
    ["/search-history", "--limit=5 --titles-only Q4 Release Plan", searchHistoryCommand],
  ])("supports %s: %s", async (_label, input, command) => {
    listSessionsMock.mockResolvedValue([
      session({
        id: "44444444-aaaa-bbbb-cccc-000000000004",
        title: "Q4 Release Plan",
        messages: [textMessage("ignored transcript")],
      }),
    ]);

    const res = (await command.execute(input, context)) as { text: string };
    expect(res.text).toContain('1 session matches "q4 release plan"');
    expect(res.text).toContain('matched title "Q4 Release Plan"');
  });

  it.each([
    ["--titles-only --limit 0 release", "--limit must be a whole number from 1 to 100."],
    ["--titles-only --limit 101 release", "--limit must be a whole number from 1 to 100."],
    ["--titles-only --limit abc release", "--limit must be a whole number from 1 to 100."],
    ["--titles-only --limit", "--limit must be a whole number from 1 to 100."],
    ["--limit=0 --titles-only release", "--limit must be a whole number from 1 to 100."],
    ["--titles-only", "Enter a search query."],
    ["--titles-only --limit 5", "Enter a search query."],
    ["--limit=5 --titles-only", "Enter a search query."],
    ["--titles-only --", "Enter a search query."],
  ])("rejects invalid combination %j without reading history", async (input, expectedPrefix) => {
    const res = await run(input);
    expect(res).toEqual({
      type: "message",
      text: `${expectedPrefix}\nUsage: /search [--limit 1-100] [--titles-only] [--] <query>`,
    });
    expect(listSessionsMock).not.toHaveBeenCalled();
    expect(listResumableSessionsMock).not.toHaveBeenCalled();
  });

  it("stops flag parsing at repeated options and supports -- for literal flag queries", async () => {
    listSessionsMock.mockResolvedValue([
      session({ id: "55555555-aaaa-bbbb-cccc-000000000005", title: "see --limit 2 release" }),
      session({ id: "66666666-aaaa-bbbb-cccc-000000000006", title: "release notes" }),
      session({ id: "77777777-aaaa-bbbb-cccc-000000000007", title: "bare --limit" }),
      session({ id: "88888888-aaaa-bbbb-cccc-000000000008", title: "literal --limit bad" }),
      session({ id: "99999999-aaaa-bbbb-cccc-000000000009", title: "flag --titles-only docs" }),
    ]);

    const repeatedLimit = (await run("--limit 1 --limit 2 release")) as { text: string };
    expect(repeatedLimit.text).toContain('1 session matches "--limit 2 release"');
    expect(repeatedLimit.text).toContain("see --limit 2 release");
    expect(repeatedLimit.text).not.toContain("release notes");

    const trailingRepeat = (await run("--limit 5 --limit")) as { text: string };
    expect(trailingRepeat.text).toContain('3 sessions match "--limit"');
    expect(trailingRepeat.text).toContain("bare --limit");

    const badRepeat = (await run("--limit 1 --limit bad")) as { text: string };
    expect(badRepeat.text).toContain('1 session matches "--limit bad"');
    expect(badRepeat.text).toContain("literal --limit bad");

    const repeatedTitlesOnly = (await run("--titles-only --titles-only")) as { text: string };
    expect(repeatedTitlesOnly.text).toContain('1 session matches "--titles-only"');
    expect(repeatedTitlesOnly.text).toContain("flag --titles-only docs");

    const sepTitles = (await run("-- --titles-only")) as { text: string };
    expect(sepTitles.text).toContain('1 session matches "--titles-only"');
    expect(sepTitles.text).toContain("flag --titles-only docs");

    const sepWithLimit = (await run("--limit 1 -- --titles-only")) as { text: string };
    expect(sepWithLimit.text).toContain('1 session matches "--titles-only"');
  });
});
