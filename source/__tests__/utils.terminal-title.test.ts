import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { canSetTerminalTitle, createTerminalTitle, formatTerminalTitle, LONG_TURN_BELL_MS, ringAttentionBell } from "../utils/terminal-title.js";

function fakeStream(isTTY = true) {
  const writes: string[] = [];
  return { writes, stream: { isTTY, write: (chunk: string) => { writes.push(chunk); return true; } } as unknown as NodeJS.WriteStream };
}

describe("formatTerminalTitle", () => {
  it("uses the session name, or the project directory when the session has none", () => {
    expect(formatTerminalTitle("fix login", "/home/me/agav", "idle")).toBe("Agav · fix login");
    expect(formatTerminalTitle(undefined, "/home/me/agav", "idle")).toBe("Agav · agav");
    expect(formatTerminalTitle("   ", join(sep, "work", "shop"), "idle")).toBe("Agav · shop");
  });

  it("falls back to the full path when the directory has no base name", () => {
    expect(formatTerminalTitle(undefined, "/", "idle")).toBe("Agav · /");
    expect(formatTerminalTitle(undefined, "", "idle")).toBe("Agav");
  });

  it("prefixes the title while a turn runs or a confirmation waits", () => {
    expect(formatTerminalTitle("x", "/p", "running")).toBe("… Agav · x");
    expect(formatTerminalTitle("x", "/p", "confirm")).toBe("! Agav · x");
  });

  it("removes control characters that could end the title sequence", () => {
    expect(formatTerminalTitle("a\x07b\x1b]0;evil\x1b\\c\nd\x9ce", "/p", "idle")).toBe("Agav · a b ]0;evil \\c d e");
  });
});

describe("canSetTerminalTitle", () => {
  it("requires a TTY that is not TERM=dumb", () => {
    expect(canSetTerminalTitle({ isTTY: true }, { TERM: "xterm-256color" })).toBe(true);
    expect(canSetTerminalTitle({ isTTY: true }, {})).toBe(true);
    expect(canSetTerminalTitle({ isTTY: false }, { TERM: "xterm" })).toBe(false);
    expect(canSetTerminalTitle({}, { TERM: "xterm" })).toBe(false);
    expect(canSetTerminalTitle({ isTTY: true }, { TERM: "dumb" })).toBe(false);
  });
});

describe("createTerminalTitle", () => {
  it("saves the title on startup, sets it, and restores it once", () => {
    const { writes, stream } = fakeStream();
    const title = createTerminalTitle(stream, undefined, { TERM: "xterm" })!;
    expect(writes).toEqual(["\x1b[22;0t"]);
    title.set("Agav · one");
    title.set("Agav · one");
    title.set("… Agav · one");
    expect(writes.slice(1)).toEqual(["\x1b]0;Agav · one\x07", "\x1b]0;… Agav · one\x07"]);
    title.restore();
    title.restore();
    title.set("Agav · late");
    expect(writes.slice(3)).toEqual(["\x1b[23;0t"]);
  });

  it("strips control characters from a title passed in directly", () => {
    const { writes, stream } = fakeStream();
    createTerminalTitle(stream, true, {})!.set("a\x07\x1b\\b");
    expect(writes[1]).toBe("\x1b]0;a \\b\x07");
  });

  it.each([
    ["the option is off", true, false, { TERM: "xterm" }],
    ["stdout is not a TTY", false, undefined, { TERM: "xterm" }],
    ["TERM is dumb", true, true, { TERM: "dumb" }],
  ])("writes nothing when %s", (_name, isTTY, enabled, env) => {
    const { writes, stream } = fakeStream(isTTY);
    expect(createTerminalTitle(stream, enabled, env)).toBeUndefined();
    expect(writes).toEqual([]);
  });
});

describe("ringAttentionBell", () => {
  it("rings on approval prompts by default and when set to approvals or always", () => {
    for (const mode of [undefined, "approvals", "always"] as const) {
      const { writes, stream } = fakeStream(true);
      expect(ringAttentionBell(stream, mode, "confirm", undefined, { TERM: "xterm" })).toBe(true);
      expect(writes).toEqual(["\x07"]);
    }
  });

  it("never rings when off, non-TTY, or TERM=dumb", () => {
    const off = fakeStream(true);
    expect(ringAttentionBell(off.stream, "off", "confirm", undefined, { TERM: "xterm" })).toBe(false);
    expect(off.writes).toEqual([]);

    const nonTty = fakeStream(false);
    expect(ringAttentionBell(nonTty.stream, "always", "confirm", undefined, { TERM: "xterm" })).toBe(false);
    expect(nonTty.writes).toEqual([]);

    const dumb = fakeStream(true);
    expect(ringAttentionBell(dumb.stream, "always", "confirm", undefined, { TERM: "dumb" })).toBe(false);
    expect(dumb.writes).toEqual([]);
  });

  it("rings on turn_end only when always and duration exceeds 30s", () => {
    const approvalsMode = fakeStream(true);
    expect(ringAttentionBell(approvalsMode.stream, "approvals", "turn_end", LONG_TURN_BELL_MS + 1, { TERM: "xterm" })).toBe(false);
    expect(approvalsMode.writes).toEqual([]);

    const shortTurn = fakeStream(true);
    expect(ringAttentionBell(shortTurn.stream, "always", "turn_end", LONG_TURN_BELL_MS, { TERM: "xterm" })).toBe(false);
    expect(shortTurn.writes).toEqual([]);

    const longTurn = fakeStream(true);
    expect(ringAttentionBell(longTurn.stream, "always", "turn_end", LONG_TURN_BELL_MS + 1, { TERM: "xterm" })).toBe(true);
    expect(longTurn.writes).toEqual(["\x07"]);
  });
});
