import { EventEmitter } from "node:events";
import stringWidth from "string-width";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The picker's delete/rename helpers are not exercised here; keep disk out of it.
vi.mock("../ink/termio/clipboard.js", () => ({ writeClipboard: vi.fn() }));
vi.mock("../config/history.js", () => ({
  renameSession: vi.fn(async () => null),
  deleteSession: vi.fn(async () => true),
}));

import type { SessionRecord } from "../config/history.js";
import type { Message } from "../providers/types.js";
import { pickSession } from "../utils/session-picker.js";

type FakeStdout = NodeJS.WriteStream & { chunks: string[] };
type FakeStdin = NodeJS.ReadStream & { send: (s: string) => void };

const makeStdout = (): FakeStdout => {
  const emitter = new EventEmitter() as unknown as FakeStdout;
  emitter.chunks = [];
  emitter.isTTY = true;
  emitter.columns = 80;
  emitter.rows = 30;
  emitter.write = ((data: string) => {
    emitter.chunks.push(data);
    return true;
  }) as FakeStdout["write"];
  return emitter;
};

const makeStdin = (): FakeStdin => {
  const emitter = new EventEmitter() as unknown as NodeJS.ReadStream;
  emitter.isTTY = true;
  (emitter as { isRaw: boolean }).isRaw = false;
  emitter.setRawMode = (() => emitter) as NodeJS.ReadStream["setRawMode"];
  emitter.resume = (() => emitter) as NodeJS.ReadStream["resume"];
  emitter.pause = (() => emitter) as NodeJS.ReadStream["pause"];
  const fake = emitter as FakeStdin;
  fake.send = (s: string) => emitter.emit("data", Buffer.from(s));
  return fake;
};

const stripAnsi = (s: string) => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
const tick = () => new Promise((r) => setTimeout(r, 0));

const text = (role: "user" | "assistant", value: string): Message => ({
  role,
  content: [{ type: "text", text: value }],
});

const session = (i: number, messages: Message[]): SessionRecord => ({
  id: `id${String(i).padStart(8, "0")}`,
  createdAt: new Date(2024, 0, 1, 0, 0, i).toISOString(),
  model: "m",
  provider: "p",
  title: `Session ${i}`,
  messages,
});

const conversation = (i: number): SessionRecord =>
  session(i, [
    text("user", `old question ${i}`),
    text("assistant", `old answer ${i}`),
    text("user", `latest question ${i}`),
    text("assistant", `latest answer ${i}`),
  ]);

let origStdin: NodeJS.ReadStream;
let origStdout: NodeJS.WriteStream;
let stdin: FakeStdin;
let stdout: FakeStdout;

beforeEach(() => {
  origStdin = process.stdin;
  origStdout = process.stdout;
  stdin = makeStdin();
  stdout = makeStdout();
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  Object.defineProperty(process, "stdout", { value: stdout, configurable: true });
});

afterEach(() => {
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
});

/** The most recent full frame, split into screen rows. */
const frameLines = () => stdout.chunks.at(-1)!.split("\n");
const frame = () => stripAnsi(stdout.chunks.at(-1)!);

describe("resume picker session preview", () => {
  it("shows the last prompt and reply of the highlighted session and follows the selection", async () => {
    const promise = pickSession([conversation(0), conversation(1), conversation(2)]);
    await tick();
    expect(frame()).toContain("You:  latest question 0");
    expect(frame()).toContain("Agav: latest answer 0");
    expect(frame()).not.toContain("old question");

    stdin.send("\x1b[B");
    expect(frame()).toContain("You:  latest question 1");
    expect(frame()).toContain("Agav: latest answer 1");
    expect(frame()).not.toContain("latest question 0");

    stdin.send("\x1b[A");
    expect(frame()).toContain("latest question 0");
    stdin.send("q");
    await promise;
  });

  it("marks a missing prompt or reply instead of leaving it blank", async () => {
    const promise = pickSession([session(0, [text("user", "only a prompt")]), session(1, [])]);
    await tick();
    expect(frame()).toContain("You:  only a prompt");
    expect(frame()).toMatch(/Agav: \(none\)/);

    stdin.send("\x1b[B");
    expect(frame()).toMatch(/You:  \(none\)/);
    expect(frame()).toMatch(/Agav: \(none\)/);
    stdin.send("q");
    await promise;
  });

  it("strips control characters and escape sequences from previewed text", async () => {
    const hostile = session(0, [
      text("user", "hello\x1b[2J\x1b]52;c;ZXZpbA==\x07 there\r\nnext\x00line"),
      text("assistant", "‮reversed‬\ttabbed"),
    ]);
    const promise = pickSession([hostile]);
    await tick();
    const raw = stdout.chunks.at(-1)!;
    // Only the picker's own line erase and SGR styling may remain in the frame.
    expect(raw.replaceAll(/\x1b\[(?:2K|[0-9;]*m)/g, "")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f‪-‮]|\x1b/);
    expect(stripAnsi(raw)).toContain("hello");
    expect(stripAnsi(raw)).toContain("there nextline");
    expect(stripAnsi(raw)).toContain("reversed tabbed");
    stdin.send("q");
    await promise;
  });

  it("cuts a long prompt to two lines ending in an ellipsis within the terminal width", async () => {
    stdout.columns = 60;
    const long = session(0, [text("user", "word ".repeat(200)), text("assistant", "z".repeat(500))]);
    const promise = pickSession([long]);
    await tick();
    const lines = frameLines().map(stripAnsi);
    const you = lines.findIndex((l) => l.includes("You:"));
    expect(you).toBeGreaterThan(-1);
    expect(lines[you]).toMatch(/word/);
    expect(lines[you + 1]).toMatch(/\.\.\.$/);
    expect(lines[you + 2]).toMatch(/^\s+Agav: z+$/);
    expect(lines[you + 3]).toMatch(/z\.\.\.$/);
    for (const line of lines) expect(stringWidth(line)).toBeLessThan(stdout.columns);
    stdin.send("q");
    await promise;
  });

  it("measures wide characters in cells", async () => {
    stdout.columns = 40;
    const wide = session(0, [text("user", "项目".repeat(100)), text("assistant", "👩‍💻".repeat(100))]);
    const promise = pickSession([wide]);
    await tick();
    for (const line of frameLines().map(stripAnsi)) expect(stringWidth(line)).toBeLessThan(stdout.columns);
    stdin.send("q");
    await promise;
  });

  it("hides the preview when the terminal is too short to keep the list usable", async () => {
    stdout.rows = 15;
    const promise = pickSession([conversation(0), conversation(1)]);
    await tick();
    expect(frame()).not.toContain("latest question");
    expect(frame()).not.toContain("Agav:");
    expect(frame()).toContain("Session 0");
    stdin.send("q");
    await promise;
  });

  it("shows and hides the preview as the terminal is resized", async () => {
    stdout.rows = 15;
    const promise = pickSession([conversation(0), conversation(1)]);
    await tick();
    expect(frame()).not.toContain("latest question 0");
    stdout.rows = 30;
    stdout.emit("resize");
    expect(frame()).toContain("latest question 0");
    stdout.rows = 14;
    stdout.emit("resize");
    expect(frame()).not.toContain("latest question 0");
    stdin.send("q");
    await promise;
  });

  it("keeps the frame height stable and inside the terminal while the selection moves", async () => {
    const sessions = [conversation(0), session(1, []), conversation(2), session(3, [text("user", "x".repeat(900))])];
    const promise = pickSession(sessions);
    await tick();
    const heights = new Set<number>();
    for (let i = 0; i < 6; i++) {
      const lines = frameLines();
      heights.add(lines.length);
      expect(stdout.chunks.at(-1)!.endsWith("\n")).toBe(false);
      stdin.send(i < 3 ? "\x1b[B" : "\x1b[A");
    }
    expect(heights.size).toBe(1);
    expect([...heights][0]!).toBeLessThanOrEqual(stdout.rows);
    stdin.send("q");
    await promise;
  });

  it("does not move the session rows or break click mapping", async () => {
    const sessions = Array.from({ length: 6 }, (_, i) => conversation(i));
    const promise = pickSession(sessions);
    await tick();
    const lines = frameLines().map(stripAnsi);
    // Header is 7 lines, so session 0 is on terminal row 8 and session 2 on row 10.
    expect(lines[7]).toContain("Session 0");
    expect(lines[9]).toContain("Session 2");
    stdin.send("\x1b[<0;5;10M");
    stdin.send("\x1b[<0;5;10m");
    expect((await promise) as SessionRecord).toMatchObject({ id: sessions[2]!.id });
  });

  it("scrolls a long list within the rows left above the preview", async () => {
    stdout.rows = 24;
    const sessions = Array.from({ length: 40 }, (_, i) => conversation(i));
    const promise = pickSession(sessions);
    await tick();
    const lines = frameLines().map(stripAnsi);
    const rows = lines.filter((l) => /Session \d+/.test(l)).length;
    expect(rows).toBeGreaterThan(0);
    const lastRow = lines.map((l, i) => (/Session \d+/.test(l) ? i : -1)).reduce((a, b) => Math.max(a, b));
    expect(lines.findIndex((l) => l.includes("You:"))).toBeGreaterThan(lastRow);
    for (let i = 0; i < 30; i++) stdin.send("\x1b[B");
    expect(frame()).toContain("❯ Session 30");
    expect(frame()).toContain("latest question 30");
    stdin.send("q");
    await promise;
  });

  it("keeps the preview while filtering and clears it when nothing matches", async () => {
    const promise = pickSession([conversation(0), conversation(1)]);
    await tick();
    stdin.send("/");
    stdin.send("Session 1");
    expect(frame()).toContain("latest question 1");
    expect(frame()).not.toContain("latest question 0");
    stdin.send("zzz");
    expect(frame()).toContain("No sessions match");
    expect(frame()).not.toContain("latest question");
    expect(frame()).not.toContain("You:");
    stdin.send("\x1b");
    stdin.send("q");
    await promise;
  });
});
