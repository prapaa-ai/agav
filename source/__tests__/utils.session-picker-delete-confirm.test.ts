import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

const renameSession = vi.fn(async (id: string, name: string) => ({
  id,
  createdAt: new Date().toISOString(),
  model: "m",
  provider: "p",
  title: name,
  name,
  messages: [],
}));
const deleteSession = vi.fn(async () => true);

vi.mock("../ink/termio/clipboard.js", () => ({
  writeClipboard: vi.fn(),
}));

vi.mock("../config/history.js", () => ({
  renameSession: (...args: unknown[]) =>
    (renameSession as unknown as (...a: unknown[]) => unknown)(...args),
  deleteSession: (...args: unknown[]) =>
    (deleteSession as unknown as (...a: unknown[]) => unknown)(...args),
}));

import type { SessionRecord } from "../config/history.js";
import { pickSession } from "../utils/session-picker.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

type FakeStdout = NodeJS.WriteStream & { chunks: string[] };
type FakeStdin = NodeJS.ReadStream & { send: (s: string) => void };

const makeStdout = (): FakeStdout => {
  const emitter = new EventEmitter() as unknown as FakeStdout;
  emitter.chunks = [];
  emitter.isTTY = true;
  emitter.columns = 80;
  emitter.rows = 24;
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
  emitter.setRawMode = ((raw: boolean) => {
    (emitter as { isRaw: boolean }).isRaw = raw;
    return emitter;
  }) as NodeJS.ReadStream["setRawMode"];
  emitter.resume = (() => emitter) as NodeJS.ReadStream["resume"];
  emitter.pause = (() => emitter) as NodeJS.ReadStream["pause"];
  emitter.read = (() => null) as NodeJS.ReadStream["read"];
  const fake = emitter as FakeStdin;
  fake.send = (s: string) => emitter.emit("data", Buffer.from(s));
  return fake;
};

const tick = () => new Promise((r) => setTimeout(r, 0));

const makeSessions = (): SessionRecord[] => [
  {
    id: "aaaaaaaa1111",
    createdAt: new Date("2024-01-01T00:00:00Z").toISOString(),
    model: "m",
    provider: "p",
    title: "First session",
    messages: [],
  },
  {
    id: "bbbbbbbb2222",
    createdAt: new Date("2024-01-02T00:00:00Z").toISOString(),
    model: "m",
    provider: "p",
    title: "Second session",
    messages: [],
  },
];

let origStdin: NodeJS.ReadStream;
let origStdout: NodeJS.WriteStream;
let stdin: FakeStdin;
let stdout: FakeStdout;
let activePromise: Promise<unknown> | null = null;

beforeEach(() => {
  renameSession.mockClear();
  deleteSession.mockClear();
  origStdin = process.stdin;
  origStdout = process.stdout;
  stdin = makeStdin();
  stdout = makeStdout();
  activePromise = null;
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  Object.defineProperty(process, "stdout", { value: stdout, configurable: true });
});

afterEach(async () => {
  if (activePromise) {
    stdin.send("q");
    await activePromise;
    activePromise = null;
  }
  Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
});

describe("session picker delete confirmation", () => {
  it("requires a second d press on the same row before deleting", async () => {
    const sessions = makeSessions();
    const promise = (activePromise = pickSession(sessions));
    await tick();

    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("d");
    await tick();
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith(sessions[0]!.id);

    stdin.send("q");
    expect(await promise).toBeNull();
    activePromise = null;
  });

  it("cancels pending delete when selection changes", async () => {
    const sessions = makeSessions();
    const promise = (activePromise = pickSession(sessions));
    await tick();

    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("j");
    await tick();
    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("k");
    await tick();
    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("d");
    await tick();
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith(sessions[0]!.id);

    stdin.send("q");
    expect(await promise).toBeNull();
    activePromise = null;
  });

  it("cancels pending delete when another key is pressed", async () => {
    const sessions = makeSessions();
    const promise = (activePromise = pickSession(sessions));
    await tick();

    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("x");
    await tick();
    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("d");
    await tick();
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith(sessions[0]!.id);

    stdin.send("q");
    expect(await promise).toBeNull();
    activePromise = null;
  });

  it("cancels pending delete on mouse interaction", async () => {
    const sessions = makeSessions();
    const promise = (activePromise = pickSession(sessions));
    await tick();

    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    // Left press on the second session row (row 9), release off-row so it selects without resuming.
    stdin.send("\x1b[<0;10;9M\x1b[<0;10;4m");
    await tick();

    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("d");
    await tick();
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith(sessions[1]!.id);

    stdin.send("q");
    expect(await promise).toBeNull();
    activePromise = null;
  });

  it("still refuses to delete a running session on repeated d presses", async () => {
    const sessions = makeSessions();
    sessions[0]!.runtime = { generation: "g", status: "running", pendingCount: 0, cwd: "/work" };
    const promise = (activePromise = pickSession(sessions));
    await tick();

    stdin.send("d");
    await tick();
    stdin.send("d");
    await tick();
    expect(deleteSession).not.toHaveBeenCalled();

    stdin.send("q");
    expect(await promise).toBeNull();
    activePromise = null;
  });
});
