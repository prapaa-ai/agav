import { describe, it, expect, vi, beforeEach } from "vitest";
import { runSessionsCommand } from "../cli/sessions-cli.js";
import * as history from "../config/history.js";

vi.mock("../config/history.js", () => ({
  listSessions: vi.fn(),
  deleteSession: vi.fn(),
}));

describe("sessions-cli", () => {
  let consoleLogMock: any;
  let consoleErrorMock: any;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorMock = vi.spyOn(console, "error").mockImplementation(() => {});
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
      expect(output).toBe("ID: abc\nTitle: Example\nProvider: test-provider\nModel: test-model\nCreated: 2026-01-02T03:04:05Z\nMessages: 1");
      expect(output).not.toContain("SECRET_TRANSCRIPT");
      expect(output).not.toContain("abc-longer");
      expect(JSON.stringify(sessions)).toBe(before);
      expect(history.deleteSession).not.toHaveBeenCalled();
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
          messageCount: 1,
        });
        expect(consoleErrorMock).not.toHaveBeenCalled();
        expect(history.deleteSession).not.toHaveBeenCalled();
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
        expect(parseOutput().createdAt).toBe(expected);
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
});
