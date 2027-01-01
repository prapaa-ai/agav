import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { runSessionsCommand } from "../cli/sessions-cli.js";
import * as history from "../config/history.js";

vi.mock("../config/history.js", () => ({
  listSessions: vi.fn(),
  deleteSession: vi.fn(),
  renameSession: vi.fn(),
  restoreSessionImages: vi.fn(async (record: unknown) => record),
}));

describe("sessions-cli", () => {
  let consoleLogMock: any;
  let consoleErrorMock: any;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorMock = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it.each(["show", "delete", "export", "rename"])("narrows %s discovery before loading transcripts", async command => {
    vi.mocked(history.listSessions).mockResolvedValue([]);
    expect(await runSessionsCommand(command, command === "rename" ? ["abc", "New name"] : ["abc"])).toBe(1);
    expect(history.listSessions).toHaveBeenCalledWith("abc");
  });

  it("fails if no command is provided", async () => {
    const exitCode = await runSessionsCommand(undefined, []);
    expect(exitCode).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Usage: agav sessions"));
  });

  it("fails on unknown command", async () => {
    const exitCode = await runSessionsCommand("foobar", []);
    expect(exitCode).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Unknown sessions command 'foobar'"));
  });

  it("fails if unknown flag is passed", async () => {
    const exitCode = await runSessionsCommand("delete", ["123", "--bogus"]);
    expect(exitCode).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Unknown option '--bogus'"));
  });

  it("fails if delete is called without session ID", async () => {
    const exitCode = await runSessionsCommand("delete", []);
    expect(exitCode).toBe(1);
    expect(history.deleteSession).not.toHaveBeenCalled();
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("No session ID provided"));
  });

  it("rejects empty or whitespace-only session ID for delete and does not call deleteSession", async () => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "session-abc-123", title: "Test", createdAt: "", model: "", provider: "", messages: [] },
    ]);

    for (const emptyId of ["", "   ", "\t", "\n"]) {
      const exitCode = await runSessionsCommand("delete", [emptyId]);
      expect(exitCode).toBe(1);
      expect(history.deleteSession).not.toHaveBeenCalled();
      expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("No session ID provided"));
    }
  });

  it("rejects empty or whitespace-only session ID for rm and does not call deleteSession", async () => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "session-abc-123", title: "Test", createdAt: "", model: "", provider: "", messages: [] },
    ]);

    for (const emptyId of ["", "   ", "\t", "\n"]) {
      const exitCode = await runSessionsCommand("rm", [emptyId]);
      expect(exitCode).toBe(1);
      expect(history.deleteSession).not.toHaveBeenCalled();
      expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("No session ID provided"));
    }
  });

  it("fails if extra arguments are provided to delete", async () => {
    const exitCode = await runSessionsCommand("delete", ["id-1", "id-2"]);
    expect(exitCode).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Unexpected argument 'id-2'"));
  });

  it("fails when session is not found", async () => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "session-abc-123", title: "Test", createdAt: "", model: "", provider: "", messages: [] },
    ]);

    const exitCode = await runSessionsCommand("delete", ["nonexistent-id"]);
    expect(exitCode).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Session 'nonexistent-id' not found"));
  });

  it("fails when prefix is ambiguous", async () => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "session-abc-1", title: "Test 1", createdAt: "", model: "", provider: "", messages: [] },
      { id: "session-abc-2", title: "Test 2", createdAt: "", model: "", provider: "", messages: [] },
    ]);

    const exitCode = await runSessionsCommand("delete", ["session-abc"]);
    expect(exitCode).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Ambiguous session ID prefix 'session-abc'"));
  });

  it.each(["delete", "rm"])("%s does not prefer an exact ID that prefixes another ID", async (command) => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "abc", title: "Test 1", createdAt: "", model: "", provider: "", messages: [] },
      { id: "abc-longer", title: "Test 2", createdAt: "", model: "", provider: "", messages: [] },
    ]);

    expect(await runSessionsCommand(command, ["abc"])).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Ambiguous session ID prefix 'abc' matches 2 sessions"));
    expect(history.deleteSession).not.toHaveBeenCalled();
  });

  it("successfully deletes by exact ID", async () => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "session-abc-123", title: "Test", createdAt: "", model: "", provider: "", messages: [] },
    ]);
    vi.mocked(history.deleteSession).mockResolvedValue(true);

    const exitCode = await runSessionsCommand("delete", ["session-abc-123"]);
    expect(exitCode).toBe(0);
    expect(history.deleteSession).toHaveBeenCalledWith("session-abc-123");
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("✓ Deleted session session-abc-123"));
  });

  it("successfully deletes by unique prefix using rm alias", async () => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "abcdef-12345", title: "Test", createdAt: "", model: "", provider: "", messages: [] },
      { id: "zxyvwu-67890", title: "Test 2", createdAt: "", model: "", provider: "", messages: [] },
    ]);
    vi.mocked(history.deleteSession).mockResolvedValue(true);

    const exitCode = await runSessionsCommand("rm", ["abc"]);
    expect(exitCode).toBe(0);
    expect(history.deleteSession).toHaveBeenCalledWith("abcdef-12345");
    expect(consoleLogMock).toHaveBeenCalledWith(expect.stringContaining("✓ Deleted session abcdef-12345"));
  });

  it("handles deletion failure", async () => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "session-abc-123", title: "Test", createdAt: "", model: "", provider: "", messages: [] },
    ]);
    vi.mocked(history.deleteSession).mockResolvedValue(false);

    const exitCode = await runSessionsCommand("delete", ["session-abc-123"]);
    expect(exitCode).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Failed to delete session 'session-abc-123'"));
  });

  describe("delete --dry-run", () => {
    const sessions = [
      { id: "abcdef-12345", title: "Refactor parser\u001b[31m", createdAt: "", model: "", provider: "", messages: [] },
      { id: "abzzzz-67890", title: "Other", createdAt: "", model: "", provider: "", messages: [] },
    ];

    beforeEach(() => vi.mocked(history.listSessions).mockResolvedValue(sessions));

    it.each([
      ["delete", ["abc", "--dry-run"]],
      ["rm", ["--dry-run", "abc"]],
    ])("%s previews the resolved session without deleting", async (command, args) => {
      expect(await runSessionsCommand(command, args)).toBe(0);
      const output = consoleLogMock.mock.calls.flat().join("\n");
      expect(output).toContain("abcdef-12345");
      expect(output).toContain("Title: Refactor parser");
      expect(output).toContain("nothing was removed");
      expect(output).not.toContain("\u001b");
      expect(output).not.toContain("✓ Deleted");
      expect(history.deleteSession).not.toHaveBeenCalled();
    });

    it.each([
      [["missing", "--dry-run"], "Session 'missing' not found"],
      [["ab", "--dry-run"], "Ambiguous session ID prefix 'ab'"],
      [["--dry-run"], "No session ID provided"],
    ])("still fails for %j", async (args, message) => {
      expect(await runSessionsCommand("delete", args)).toBe(1);
      expect(consoleErrorMock.mock.calls.flat().join("\n")).toContain(message);
      expect(consoleLogMock).not.toHaveBeenCalled();
      expect(history.deleteSession).not.toHaveBeenCalled();
    });

    it("rejects --dry-run for show", async () => {
      expect(await runSessionsCommand("show", ["abc", "--dry-run"])).toBe(1);
      expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Unknown option '--dry-run'"));
    });
  });

  describe("show", () => {
    const sessions = [
      { id: "abc", title: "Example", createdAt: "2026-01-02T03:04:05Z", model: "test-model", provider: "test-provider", messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "SECRET_TRANSCRIPT" }] }] },
      { id: "abc-longer", title: "Other", createdAt: "2026-02-01", model: "other", provider: "other", messages: [] },
      { id: "unique-id", title: "Unique", createdAt: "2026-03-01", model: "model", provider: "provider", messages: [] },
    ];

    beforeEach(() => vi.mocked(history.listSessions).mockResolvedValue(sessions));

    it("shows metadata for an exact ID even when it prefixes another ID", async () => {
      const before = JSON.stringify(sessions);
      expect(await runSessionsCommand("show", ["abc"])).toBe(0);
      const output = consoleLogMock.mock.calls.flat().join("\n");
      expect(output).toBe("ID: abc\nTitle: Example\nProvider: test-provider\nModel: test-model\nCreated: 2026-01-02T03:04:05Z\nLast activity: Unknown\nMessages: 1");
      expect(output).not.toContain("SECRET_TRANSCRIPT");
      expect(output).not.toContain("abc-longer");
      expect(JSON.stringify(sessions)).toBe(before);
      expect(history.deleteSession).not.toHaveBeenCalled();
    });

    it("shows the last activity separately from the creation time", async () => {
      vi.mocked(history.listSessions).mockResolvedValue([{ ...sessions[0]!, updatedAt: "2026-04-05T06:07:08Z" }]);
      expect(await runSessionsCommand("show", ["abc"])).toBe(0);
      const output = consoleLogMock.mock.calls.flat().join("\n");
      expect(output).toContain("Created: 2026-01-02T03:04:05Z\nLast activity: 2026-04-05T06:07:08Z\n");
      expect(output).not.toContain("SECRET_TRANSCRIPT");
    });

    it("shows a unique prefix", async () => {
      expect(await runSessionsCommand("show", ["uni"])).toBe(0);
      expect(consoleLogMock.mock.calls.flat().join("\n")).toContain("unique-id");
    });

    it.each([
      ["2025-01-02T03:04:05Z", "2025-01-02T03:04:05Z"],
      [undefined, "Unknown"],
    ])("shows legacy sessions without a creation date", async (updatedAt, expected) => {
      const legacy = { ...sessions[0]!, createdAt: undefined, updatedAt };
      const before = JSON.stringify(legacy);
      vi.mocked(history.listSessions).mockResolvedValue([legacy as unknown as typeof sessions[number]]);
      expect(await runSessionsCommand("show", ["abc"])).toBe(0);
      const output = consoleLogMock.mock.calls.flat().join("\n");
      expect(output).toContain(`Created: ${expected}`);
      expect(output).toContain(`Last activity: ${expected}`);
      expect(output).not.toContain("SECRET_TRANSCRIPT");
      expect(JSON.stringify(legacy)).toBe(before);
      expect(history.deleteSession).not.toHaveBeenCalled();
    });

    it("strips terminal controls from persisted metadata", async () => {
      vi.mocked(history.listSessions).mockResolvedValue([{ ...sessions[0]!, title: "Safe\u001b[31m title\nforged" }]);
      expect(await runSessionsCommand("show", ["abc"])).toBe(0);
      const output = consoleLogMock.mock.calls.flat().join("\n");
      expect(output).toContain("Title: Safe title forged");
      expect(output).not.toContain("\u001b");
    });

    it("strips terminal controls from a rejected ID", async () => {
      expect(await runSessionsCommand("show", ["missing\u001b[31m\nforged"])).toBe(1);
      const output = consoleErrorMock.mock.calls.flat().join("\n");
      expect(output).toContain("missing forged");
      expect(output).not.toContain("\u001b");
    });

    it.each([
      [[], "No session ID provided"],
      [["  "], "No session ID provided"],
      [["missing"], "not found"],
      [["ab"], "Ambiguous session ID prefix"],
      [["abc", "extra"], "Unexpected argument"],
    ])("rejects invalid arguments %j", async (args, message) => {
      expect(await runSessionsCommand("show", args)).toBe(1);
      expect(consoleErrorMock.mock.calls.flat().join("\n")).toContain(message);
      expect(history.deleteSession).not.toHaveBeenCalled();
    });

    describe("--json", () => {
      const parseOutput = () => {
        expect(consoleLogMock).toHaveBeenCalledTimes(1);
        return JSON.parse(consoleLogMock.mock.calls[0][0]);
      };

      it("prints one JSON object with metadata and a numeric message count", async () => {
        expect(await runSessionsCommand("show", ["abc", "--json"])).toBe(0);
        expect(consoleLogMock.mock.calls[0][0]).not.toContain("SECRET_TRANSCRIPT");
        expect(parseOutput()).toEqual({
          id: "abc",
          title: "Example",
          provider: "test-provider",
          model: "test-model",
          createdAt: "2026-01-02T03:04:05Z",
          updatedAt: null,
          messageCount: 1,
        });
        expect(consoleErrorMock).not.toHaveBeenCalled();
        expect(history.deleteSession).not.toHaveBeenCalled();
      });

      it("includes the last activity separately from the creation time", async () => {
        vi.mocked(history.listSessions).mockResolvedValue([{ ...sessions[0]!, updatedAt: "2026-04-05T06:07:08Z" }]);
        expect(await runSessionsCommand("show", ["abc", "--json"])).toBe(0);
        expect(parseOutput()).toMatchObject({ createdAt: "2026-01-02T03:04:05Z", updatedAt: "2026-04-05T06:07:08Z" });
      });

      it("accepts the flag before the ID and resolves a unique prefix", async () => {
        expect(await runSessionsCommand("show", ["--json", "uni"])).toBe(0);
        expect(parseOutput()).toMatchObject({ id: "unique-id", messageCount: 0 });
      });

      it.each([
        ["2025-01-02T03:04:05Z", "2025-01-02T03:04:05Z"],
        [undefined, null],
      ])("falls back for legacy sessions without a creation date", async (updatedAt, expected) => {
        const legacy = { ...sessions[0]!, createdAt: undefined, updatedAt };
        vi.mocked(history.listSessions).mockResolvedValue([legacy as unknown as typeof sessions[number]]);
        expect(await runSessionsCommand("show", ["abc", "--json"])).toBe(0);
        const metadata = parseOutput();
        expect(metadata.createdAt).toBe(expected);
        expect(metadata.updatedAt).toBe(expected);
      });

      it("keeps exact metadata while escaping terminal controls", async () => {
        const title = "Safe\u001b[31m title\n\u009bforged";
        vi.mocked(history.listSessions).mockResolvedValue([{ ...sessions[0]!, title }]);
        expect(await runSessionsCommand("show", ["abc", "--json"])).toBe(0);
        const raw = consoleLogMock.mock.calls[0][0] as string;
        expect(raw).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
        expect(parseOutput().title).toBe(title);
      });

      it.each([
        [["--json"], "No session ID provided"],
        [["missing", "--json"], "not found"],
        [["ab", "--json"], "Ambiguous session ID prefix"],
        [["abc", "extra", "--json"], "Unexpected argument"],
        [["abc", "--json", "--bogus"], "Unknown option '--bogus'"],
      ])("preserves errors for %j", async (args, message) => {
        expect(await runSessionsCommand("show", args)).toBe(1);
        expect(consoleErrorMock.mock.calls.flat().join("\n")).toContain(message);
        expect(consoleLogMock).not.toHaveBeenCalled();
      });
    });
  });

  it.each(["delete", "rm"])("rejects --json for %s without deleting", async (command) => {
    vi.mocked(history.listSessions).mockResolvedValue([
      { id: "session-abc-123", title: "Test", createdAt: "", model: "", provider: "", messages: [] },
    ]);
    expect(await runSessionsCommand(command, ["session-abc-123", "--json"])).toBe(1);
    expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Unknown option '--json'"));
    expect(history.deleteSession).not.toHaveBeenCalled();
  });

  describe("rename", () => {
    const sessions = [
      { id: "abc", title: "Example", createdAt: "", model: "", provider: "", messages: [] },
      { id: "abc-longer", title: "Other", createdAt: "", model: "", provider: "", messages: [] },
      { id: "unique-id", title: "Unique", createdAt: "", model: "", provider: "", messages: [] },
    ];

    let stdoutMock: any;
    const output = () => stdoutMock.mock.calls.map(([chunk]: [unknown]) => String(chunk)).join("");

    beforeEach(() => {
      stdoutMock = vi.spyOn(process.stdout, "write").mockImplementation((_chunk, encodingOrCb, maybeCb) => {
        const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
        cb?.();
        return true;
      });
      vi.mocked(history.listSessions).mockResolvedValue(sessions);
      vi.mocked(history.renameSession).mockImplementation(async (id, name) => ({ ...sessions[0]!, id, title: name }));
    });

    afterEach(() => {
      stdoutMock.mockRestore();
    });

    it("renames an exact ID even when it prefixes another ID", async () => {
      expect(await runSessionsCommand("rename", ["abc", "Fix checkout retries"])).toBe(0);
      expect(history.renameSession).toHaveBeenCalledTimes(1);
      expect(history.renameSession).toHaveBeenCalledWith("abc", "Fix checkout retries");
      expect(output()).toBe("\n✓ Renamed session abc to \"Fix checkout retries\"\n\n");
    });

    it("resolves a unique prefix and trims the name", async () => {
      expect(await runSessionsCommand("rename", ["uni", "  New name  "])).toBe(0);
      expect(history.renameSession).toHaveBeenCalledWith("unique-id", "New name");
      expect(output()).toContain("Renamed session unique-id to \"New name\"");
    });

    it("saves and prints the new name without terminal controls", async () => {
      expect(await runSessionsCommand("rename", ["abc", "Safe\u001b[31m title\nforged"])).toBe(0);
      expect(history.renameSession).toHaveBeenCalledWith("abc", "Safe title forged");
      expect(output()).toContain("\"Safe title forged\"");
      expect(output()).not.toContain("\u001b");
    });

    it.each([
      [[], "No session ID provided"],
      [["  ", "Name"], "No session ID provided"],
      [["abc"], "non-empty session name"],
      [["abc", " \t "], "non-empty session name"],
      [["abc", "\u001b[31m"], "non-empty session name"],
      [["abc", "Fix", "checkout"], "Unexpected argument 'checkout'"],
      [["abc", "Name", "--bogus"], "Unknown option '--bogus'"],
      [["missing", "Name"], "Session 'missing' not found"],
      [["ab", "Name"], "Ambiguous session ID prefix 'ab' matches 2 sessions"],
    ])("rejects invalid arguments %j before writing", async (args, message) => {
      expect(await runSessionsCommand("rename", args)).toBe(1);
      expect(consoleErrorMock.mock.calls.flat().join("\n")).toContain(message);
      expect(stdoutMock).not.toHaveBeenCalled();
      expect(history.renameSession).not.toHaveBeenCalled();
    });

    it("returns 1 when the session could not be renamed", async () => {
      vi.mocked(history.renameSession).mockResolvedValue(null);
      expect(await runSessionsCommand("rename", ["abc", "Name"])).toBe(1);
      expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Failed to rename session 'abc'"));
      expect(stdoutMock).not.toHaveBeenCalled();
    });

    it("returns 1 and reports the reason when the write fails", async () => {
      vi.mocked(history.renameSession).mockRejectedValue(new Error("disk full"));
      expect(await runSessionsCommand("rename", ["abc", "Name"])).toBe(1);
      expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining("Failed to rename session 'abc': disk full"));
      expect(stdoutMock).not.toHaveBeenCalled();
    });

    it("waits for a backpressured confirmation before resolving", async () => {
      let release: (() => void) | undefined;
      stdoutMock.mockImplementation((_chunk: unknown, _encoding: unknown, cb: () => void) => {
        release = cb;
        return false;
      });
      const name = "x".repeat(100_000);
      let resolved = false;
      const result = runSessionsCommand("rename", ["abc", name]).then((code) => {
        resolved = true;
        return code;
      });

      await vi.waitFor(() => expect(release).toBeDefined());
      await new Promise((r) => setTimeout(r, 20));
      expect(history.renameSession).toHaveBeenCalledTimes(1);
      expect(resolved).toBe(false);

      release!();
      expect(await result).toBe(0);
      expect(output()).toBe(`\n✓ Renamed session abc to "${name}"\n\n`);
    });

    it("reports a saved rename whose confirmation could not be written", async () => {
      stdoutMock.mockImplementation((_chunk: unknown, _encoding: unknown, cb: (error: Error) => void) => {
        cb(new Error("write EPIPE"));
        return false;
      });
      expect(await runSessionsCommand("rename", ["abc", "Name"])).toBe(1);
      const errors = consoleErrorMock.mock.calls.flat().join("\n");
      expect(errors).toContain("Session 'abc' was renamed, but the confirmation could not be written: write EPIPE");
      expect(errors).not.toContain("Failed to rename");
      expect(history.renameSession).toHaveBeenCalledTimes(1);
      await expect(vi.mocked(history.renameSession).mock.results[0]!.value).resolves.toMatchObject({ id: "abc", title: "Name" });
    });
  });

  describe("list", () => {
    // listSessions() already returns the most recent session first.
    const listSessionsFixture: history.SessionRecord[] = [
      {
        id: "0f3c9a1e-2b4d-4c6e-8f00-aaaaaaaaaaaa",
        title: "Fix the flaky test",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        createdAt: "2026-01-01T09:00:00Z",
        updatedAt: "2026-01-03T10:20:30Z",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
      {
        id: "7d1e0b52-0000-4000-8000-bbbbbbbbbbbb",
        title: "Old\x1b[31m title\nwith newline",
        provider: "openai",
        model: "gpt-5",
        createdAt: "2026-01-02T08:00:00Z",
        messages: [],
      },
      {
        id: "99999999-0000-4000-8000-cccccccccccc",
        title: "Oldest",
        provider: "ollama",
        model: "qwen3",
        createdAt: "2026-01-01T07:00:00Z",
        messages: [],
      },
    ];

    async function runList(args: string[]): Promise<{ code: number; out: string }> {
      const chunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, _encoding, callback) => {
        chunks.push(String(chunk));
        if (typeof callback === "function") callback();
        return true;
      });
      try {
        const code = await runSessionsCommand("list", args);
        return { code, out: chunks.join("") };
      } finally {
        stdoutSpy.mockRestore();
      }
    }

    it("prints one aligned line per session, most recent first", async () => {
      vi.mocked(history.listSessions).mockResolvedValue(listSessionsFixture);
      const { code, out } = await runList([]);
      expect(code).toBe(0);
      expect(out).toBe([
        "0f3c9a1e  2026-01-03 10:20  claude-sonnet-4-5  Fix the flaky test",
        "7d1e0b52  2026-01-02 08:00  gpt-5              Old title with newline",
        "99999999  2026-01-01 07:00  qwen3              Oldest",
        "",
      ].join("\n"));
    });

    it("says so when there are no saved sessions", async () => {
      vi.mocked(history.listSessions).mockResolvedValue([]);
      const { code, out } = await runList([]);
      expect(code).toBe(0);
      expect(out).toBe("No saved sessions.\n");
    });

    it("limits the list with -n, --max-count and --max-count=", async () => {
      for (const args of [["-n", "2"], ["--max-count", "2"], ["--max-count=2"]]) {
        vi.mocked(history.listSessions).mockResolvedValue(listSessionsFixture);
        const { code, out } = await runList(args);
        expect(code).toBe(0);
        expect(out.trim().split("\n").map((line) => line.slice(0, 8))).toEqual(["0f3c9a1e", "7d1e0b52"]);
      }
    });

    it("prints the same metadata as show --json for each session with --json or --format json", async () => {
      for (const args of [["--json"], ["--format", "json"], ["--format=json", "-n", "1"]]) {
        vi.mocked(history.listSessions).mockResolvedValue(listSessionsFixture);
        const { code, out } = await runList(args);
        expect(code).toBe(0);
        const parsed = JSON.parse(out);
        expect(parsed[0]).toEqual({
          id: "0f3c9a1e-2b4d-4c6e-8f00-aaaaaaaaaaaa",
          title: "Fix the flaky test",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          createdAt: "2026-01-01T09:00:00Z",
          updatedAt: "2026-01-03T10:20:30Z",
          messageCount: 1,
        });
        expect(parsed).toHaveLength(args.includes("-n") ? 1 : 3);
      }
    });

    it("prints the table with --format table or --format=table", async () => {
      vi.mocked(history.listSessions).mockResolvedValue(listSessionsFixture);
      const expected = (await runList([])).out;
      for (const args of [["--format", "table"], ["--format=table"], ["--json", "--format", "table"]]) {
        vi.mocked(history.listSessions).mockResolvedValue(listSessionsFixture);
        const { code, out } = await runList(args);
        expect(code).toBe(0);
        expect(out).toBe(expected);
      }
    });

    it.each([
      ["an empty updatedAt", { updatedAt: "", createdAt: "2026-02-03T04:05:06Z" }, "2026-02-03 04:05"],
      ["an invalid updatedAt", { updatedAt: "not a date", createdAt: "2026-02-03T04:05:06Z" }, "2026-02-03 04:05"],
      ["a whitespace updatedAt", { updatedAt: "  ", createdAt: "2026-02-03T04:05:06Z" }, "2026-02-03 04:05"],
      ["no updatedAt and an invalid createdAt", { createdAt: "nope" }, "unknown"],
      ["an invalid updatedAt and an empty createdAt", { updatedAt: "nope", createdAt: "" }, "unknown"],
    ])("shows the activity time for %s", async (_label, times, activity) => {
      const { updatedAt: _ignored, ...base } = listSessionsFixture[0]!;
      vi.mocked(history.listSessions).mockResolvedValue([{ ...base, ...times } as history.SessionRecord]);
      const { code, out } = await runList([]);
      expect(code).toBe(0);
      expect(out).toBe(`0f3c9a1e  ${activity}  claude-sonnet-4-5  Fix the flaky test\n`);
    });

    it("returns 1 and reports the error when writing the list fails", async () => {
      vi.mocked(history.listSessions).mockResolvedValue(listSessionsFixture);
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((_chunk, _encoding, callback) => {
        if (typeof callback === "function") callback(new Error("EPIPE: broken pipe"));
        return false;
      });
      try {
        const code = await runSessionsCommand("list", []);
        expect(code).toBe(1);
      } finally {
        stdoutSpy.mockRestore();
      }
      expect(consoleErrorMock).toHaveBeenCalledWith("Error: Failed to write session list: EPIPE: broken pipe");
    });

    it("prints an empty JSON array when there are no saved sessions", async () => {
      vi.mocked(history.listSessions).mockResolvedValue([]);
      const { code, out } = await runList(["--json"]);
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual([]);
    });

    it.each([
      [["-n", "0"], "-n requires a positive integer"],
      [["-n"], "-n requires a positive integer"],
      [["--max-count", "abc"], "--max-count requires a positive integer"],
      [["--max-count=1.5"], "--max-count requires a positive integer"],
      [["--format", "yaml"], "Unsupported list format 'yaml'"],
      [["--format"], "--format requires a value (table or json)."],
      [["--format", "-n", "5"], "--format requires a value (table or json)."],
      [["--format="], "--format requires a value (table or json)."],
      [["--bogus"], "Unknown option '--bogus'"],
      [["extra"], "Unexpected argument 'extra'"],
    ])("rejects %j", async (args, message) => {
      vi.mocked(history.listSessions).mockResolvedValue(listSessionsFixture);
      const { code, out } = await runList(args);
      expect(code).toBe(1);
      expect(out).toBe("");
      expect(consoleErrorMock).toHaveBeenCalledWith(expect.stringContaining(message));
      expect(history.listSessions).not.toHaveBeenCalled();
    });

    it("prints the list usage when --format has no value", async () => {
      const { code } = await runList(["--format"]);
      expect(code).toBe(1);
      expect(consoleErrorMock).toHaveBeenCalledWith(
        "\nError: --format requires a value (table or json).\nUsage: agav sessions list [--json|--format table|json] [-n <N>|--max-count <N>]\n",
      );
    });
  });

  describe("export", () => {
    const exportSessions: history.SessionRecord[] = [
      {
        id: "sess-111",
        title: "First",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        createdAt: "2026-01-02T03:04:05Z",
        systemPrompt: "You are Agav.",
        tools: [{
          name: "read_file",
          description: "Read file",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
        }],
        messages: [
          { role: "user", content: [{ type: "text", text: "Read a.ts with sk-abcdefgh123456789" }] },
          {
            role: "assistant",
            reasoning: "Need to inspect a.ts",
            content: [{ type: "tool_use", toolCallId: "t1", toolName: "read_file", toolInput: { path: "a.ts" } }],
          },
          { role: "user", content: [{ type: "tool_result", toolCallId: "t1", toolResult: "ok" }] },
          { role: "assistant", reasoning: "Done", content: [{ type: "text", text: "All good" }] },
        ],
      },
      {
        id: "sess-222",
        title: "Second",
        provider: "openai",
        model: "gpt-5",
        createdAt: "2026-01-03T03:04:05Z",
        messages: [
          { role: "user", content: [{ type: "text", text: "Hello" }] },
          { role: "assistant", reasoning: "Simple greeting", content: [{ type: "text", text: "Hi!" }] },
        ],
      },
      {
        id: "empty-333",
        title: "Empty",
        provider: "ollama",
        model: "qwen3",
        createdAt: "2026-01-04T03:04:05Z",
        messages: [],
      },
    ];

    it("exports a single session by unique prefix to stdout as OpenAI tool-calling JSONL", async () => {
      vi.mocked(history.listSessions).mockResolvedValue(exportSessions);
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, _encoding, callback) => {
        stdoutChunks.push(String(chunk));
        if (typeof callback === "function") callback();
        return true;
      });
      try {
        expect(await runSessionsCommand("export", ["sess-1"])).toBe(0);
      } finally {
        stdoutSpy.mockRestore();
      }
      const lines = stdoutChunks.join("").trim().split("\n");
      expect(lines).toHaveLength(1);
      const row = JSON.parse(lines[0]!);
      expect(row.tools).toHaveLength(1);
      expect(row.messages[0]).toEqual({ role: "system", content: "You are Agav." });
      expect(row.messages[2]).toMatchObject({
        role: "assistant",
        reasoning_content: "Need to inspect a.ts",
        content: null,
        tool_calls: [{ id: "t1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
      });
      expect(row.messages[3]).toEqual({ role: "tool", tool_call_id: "t1", name: "read_file", content: "ok" });
    });

    it("does not report success until stdout flushes the strict OpenAI export", async () => {
      vi.mocked(history.listSessions).mockResolvedValue(exportSessions);
      let flush: (() => void) | undefined;
      let output = "";
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, _encoding, callback) => {
        output = String(chunk);
        flush = callback;
        return false;
      });
      try {
        let done = false;
        const pending = runSessionsCommand("export", ["sess-111", "--format=openai"]).then(code => { done = true; return code; });
        await vi.waitFor(() => expect(flush).toBeDefined());
        expect(done).toBe(false);
        flush!();
        expect(await pending).toBe(0);
        expect(output).not.toContain("reasoning_content");
        expect(JSON.parse(output).messages[3]).toEqual({ role: "tool", tool_call_id: "t1", content: "ok" });
      } finally { spy.mockRestore(); }
    });

    it("batch-exports all non-empty sessions with --all, --output, and --sanitize", async () => {
      const { mkdtemp, readFile, rm } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      vi.mocked(history.listSessions).mockResolvedValue(exportSessions);
      const dir = await mkdtemp(join(tmpdir(), "agav-sessions-export-"));
      const outPath = join(dir, "dataset.jsonl");
      try {
        expect(await runSessionsCommand("export", ["--all", "-o", outPath, "--sanitize"])).toBe(0);
        expect(consoleLogMock).toHaveBeenCalledWith(`Exported 2 sessions to ${outPath}`);
        const content = await readFile(outPath, "utf8");
        expect(content).not.toContain("sk-abcdefgh123456789");
        const lines = content.trim().split("\n");
        expect(lines).toHaveLength(2);
        expect(JSON.parse(lines[0]!).messages[1].content).toContain("***REDACTED***");
        expect(JSON.parse(lines[1]!).messages[1].reasoning_content).toBe("Simple greeting");
        expect(consoleErrorMock.mock.calls.flat().join("\n")).not.toContain("reasoning traces");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("warns on stderr, keeping stdout valid JSONL, when exports lack reasoning traces", async () => {
      const plain = (id: string) => ({
        id, title: id, provider: "openai", model: "gpt-4o", createdAt: "2026-01-05T03:04:05Z",
        messages: [
          { role: "user", content: [{ type: "text", text: "Hello" }] },
          { role: "assistant", content: [{ type: "text", text: "Hi!" }] },
        ],
      });
      vi.mocked(history.listSessions).mockResolvedValue([...exportSessions, plain("plain-444"), plain("plain-555")] as any);
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, _encoding, callback) => {
        stdoutChunks.push(String(chunk));
        if (typeof callback === "function") callback();
        return true;
      });
      try {
        expect(await runSessionsCommand("export", ["plain-444"])).toBe(0);
        expect(consoleErrorMock.mock.calls.flat().join("\n")).toContain(
          "Warning: No reasoning traces: reasoning_content is missing from the only assistant turn.",
        );
        consoleErrorMock.mockClear();
        expect(await runSessionsCommand("export", ["--all"])).toBe(0);
        expect(consoleErrorMock.mock.calls.flat().join("\n")).toContain(
          "Warning: 2 of 4 exported sessions have no reasoning traces (reasoning_content).",
        );
      } finally {
        stdoutSpy.mockRestore();
      }
      for (const line of stdoutChunks.join("").trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
    });

    it.each([
      [[], "Provide a session ID or --all"],
      [["--all", "sess-111"], "Cannot combine --all"],
      [["sess-111", "--format", "csv"], "Unsupported export format"],
      [["sess-111", "--bogus"], "Unknown option"],
      [["sess-"], "Ambiguous session ID prefix"],
      [["missing"], "not found"],
      [["empty-333"], "no exportable messages"],
    ])("rejects invalid export arguments %j", async (args, expected) => {
      vi.mocked(history.listSessions).mockResolvedValue(exportSessions);
      expect(await runSessionsCommand("export", args)).toBe(1);
      expect(consoleErrorMock.mock.calls.flat().join("\n")).toContain(expected);
    });
  });
});
