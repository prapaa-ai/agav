import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { canRingTerminalBell, canSetTerminalTitle, createTerminalBell, createTerminalTitle, formatTerminalTitle } from "../utils/terminal-title.js";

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

describe("terminal bell helpers", () => {
  it("rings BEL through the title stream only while TTY and not restored", () => {
    const { writes, stream } = fakeStream(true);
    const title = createTerminalTitle(stream, true, { TERM: "xterm" })!;
    title.bell?.();
    expect(writes).toEqual(["\x1b[22;0t", "\x07"]);
    title.restore();
    title.bell?.();
    expect(writes).toEqual(["\x1b[22;0t", "\x07", "\x1b[23;0t"]);
  });

  it("creates a standalone TTY bell even when terminalTitle is disabled, and skips non-TTY streams", () => {
    const tty = fakeStream(true);
    const bell = createTerminalBell(tty.stream);
    expect(bell).toBeTypeOf("function");
    bell?.();
    expect(tty.writes).toEqual(["\x07"]);

    const piped = fakeStream(false);
    expect(canRingTerminalBell(piped.stream)).toBe(false);
    expect(createTerminalBell(piped.stream)).toBeUndefined();
    expect(piped.writes).toEqual([]);
  });
});
