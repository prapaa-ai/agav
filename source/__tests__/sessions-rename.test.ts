import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as config from "../config/config.js";
import { loadSession, saveSession } from "../config/history.js";
import { main } from "../main.js";
import { listResumableSessions } from "../sessions/history.js";
import type { Message } from "../providers/types.js";

// Real history storage in a temporary Agav home, driven through main().
class ExitExpected extends Error {}

const originalArgv = process.argv;
const originalCwd = process.cwd();
const messages: Message[] = [
  { role: "user", content: [{ type: "text", text: "Fix the checkout" }] },
  { role: "assistant", content: [{ type: "text", text: "Done" }] },
];
const usage = { inputTokens: 12, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 };

let root: string;
let stdout: string;
let stderr: string;

async function agav(...args: string[]): Promise<unknown> {
  stdout = "";
  stderr = "";
  let exitCode: unknown;
  vi.mocked(process.exit).mockImplementation((code) => {
    exitCode = code;
    throw new ExitExpected();
  });
  process.argv = [process.execPath, "agav", ...args];
  await expect(main()).rejects.toThrow(ExitExpected);
  return exitCode;
}

/** Every saved session file, byte for byte. */
async function savedFiles(): Promise<Record<string, string>> {
  const dir = join(root, "history");
  const files = (await readdir(dir)).filter((file) => file.endsWith(".json")).sort();
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file, await readFile(join(dir, file), "utf8")])));
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agav-sessions-rename-")));
  vi.spyOn(config, "getAgavDir").mockReturnValue(root);
  vi.spyOn(process, "exit");
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCb, maybeCb) => {
    stdout += String(chunk);
    const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
    cb?.();
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((text) => { stdout += `${text}\n`; });
  vi.spyOn(console, "error").mockImplementation((text) => { stderr += `${text}\n`; });

  await saveSession(messages, "model-a", "anthropic", "abc", usage, undefined, "Before", "parent-1");
  await saveSession(messages, "model-b", "openai", "abc-longer", usage, undefined, "Neighbor");
  await saveSession(messages, "model-c", "openai", "unique-id", usage, undefined, "Unique");
});

afterEach(async () => {
  process.argv = originalArgv;
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("agav sessions rename", () => {
  it.each([
    ["an exact ID that prefixes another ID", "abc", "abc"],
    ["a unique prefix", "uni", "unique-id"],
  ])("saves the cleaned name for %s and keeps everything else", async (_label, given, id) => {
    const before = await loadSession(id);
    const filesBefore = await savedFiles();

    expect(await agav("sessions", "rename", given, "  \u001b[31mArreglar\u001b[0m el\npago 支払い 🛒\u0007 ")).toBe(0);
    const title = "Arreglar el pago 支払い 🛒";
    expect(stdout).toBe(`\n✓ Renamed session ${id} to "${title}"\n\n`);
    expect(stderr).toBe("");

    expect(await agav("sessions", "show", id, "--json")).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ id, title, createdAt: before!.createdAt, messageCount: messages.length });
    expect((await listResumableSessions()).find((session) => session.id === id)).toMatchObject({ title, name: title });

    const { updatedAt: _before, ...kept } = before!;
    const { updatedAt: _after, ...after } = (await loadSession(id))!;
    expect(after).toEqual({ ...kept, title, name: title });
    expect(after).toMatchObject({ messages, tokenUsage: usage });
    if (id === "abc") expect(after.parentId).toBe("parent-1");

    const { [`${id}.json`]: _renamed, ...others } = await savedFiles();
    const { [`${id}.json`]: _original, ...othersBefore } = filesBefore;
    expect(others).toEqual(othersBefore);
  });

  it.each([
    [["abc", "New", "--search"], "--search is not supported with \"agav sessions rename\""],
    [["abc", "--search", "New"], "--search is not supported with \"agav sessions rename\""],
    [["abc", "New", "--model=gpt-5"], "--model is not supported with \"agav sessions rename\""],
    [["abc", "New", "--name", "Other"], "--name is not supported with \"agav sessions rename\""],
    [["abc", "New", "-c", "effort=low"], "-c is not supported with \"agav sessions rename\""],
    [["abc", "New", "--bogus"], "Unknown option '--bogus'"],
    [["abc", "New", "--", "--search"], "Unknown option '--search'"],
    [["abc", "  "], "non-empty session name"],
    [["abc", "New", "name"], "Unexpected argument 'name'"],
    [["missing", "New"], "Session 'missing' not found"],
    [["ab", "New"], "Ambiguous session ID prefix 'ab' matches 2 sessions"],
  ])("rejects %j without changing saved sessions", async (args, message) => {
    const before = await savedFiles();
    expect(await agav("sessions", "rename", ...args)).toBe(1);
    expect(stderr).toContain(message);
    expect(stdout).toBe("");
    expect(await savedFiles()).toEqual(before);
  });

  it("rejects an agent option given before the command", async () => {
    const before = await savedFiles();
    expect(await agav("--search", "sessions", "rename", "abc", "New")).toBe(1);
    expect(stderr).toContain("--search is not supported");
    expect(await savedFiles()).toEqual(before);
  });

  it.each([[["--cwd", "DIR"]], [["--cwd=DIR"]]])("still accepts %j", async (option) => {
    expect(await agav("sessions", "rename", "abc", "New", ...option.map((arg) => arg.replace("DIR", root)))).toBe(0);
    expect(process.cwd()).toBe(root);
    expect((await loadSession("abc"))!.title).toBe("New");
  });

  it.each(["--help", "-h"])("%s prints help without renaming", async (flag) => {
    const before = await savedFiles();
    expect(await agav("sessions", "rename", "abc", "New", flag)).toBe(0);
    expect(stdout).toContain("agav sessions rename <id-or-prefix> <name>");
    expect(await savedFiles()).toEqual(before);
  });

  it("leaves agent options on the other sessions commands alone", async () => {
    expect(await agav("sessions", "show", "abc", "--search")).toBe(0);
    expect(stdout).toContain("Title: Before");
  });
});
