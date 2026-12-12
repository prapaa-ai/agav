import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../config/config.js";
import { findLatestSession, listSessions } from "../config/history.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agav-latest-session-"));
  dir = join(root, "history");
  await mkdir(dir, { recursive: true });
  vi.spyOn(config, "getAgavDir").mockReturnValue(root);
  vi.mocked(fs.readFile).mockClear();
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

const session = (id: string, updatedAt: string) => ({
  id, title: id, model: `${id}-model`, provider: "openai", messages: [], createdAt: "2024-01-01T00:00:00.000Z", updatedAt,
});

/** Write a history file whose mtime is the given ISO time (or the recorded time by default). */
async function write(name: string, content: unknown, mtime?: string) {
  const path = join(dir, `${name}.json`);
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
  const time = new Date(mtime ?? (content as { updatedAt: string }).updatedAt);
  await utimes(path, time, time);
}

const historyReads = () => vi.mocked(fs.readFile).mock.calls
  .map(([path]) => String(path))
  .filter(path => path.startsWith(dir));

describe("findLatestSession", () => {
  it("returns null when there is no history", async () => {
    expect(await findLatestSession()).toBeNull();
  });

  it("reads only the newest session instead of every transcript", async () => {
    for (let i = 1; i <= 9; i++) await write(`s${i}`, session(`s${i}`, `2025-01-0${i}T00:00:00.000Z`));

    const latest = await findLatestSession();

    expect(latest).toMatchObject({ id: "s9", provider: "openai", model: "s9-model" });
    expect(historyReads()).toEqual([join(dir, "s9.json")]);
    expect(latest).toEqual((await listSessions())[0]);
  });

  it("skips malformed and unreadable newer files", async () => {
    await write("valid", session("valid", "2025-01-01T00:00:00.000Z"));
    await write("bad-json", "not json", "2025-02-01T00:00:00.000Z");
    await write("bad-shape", { id: 1, title: "x", model: "m", provider: "openai", messages: [] }, "2025-03-01T00:00:00.000Z");
    await mkdir(join(dir, "directory.json"));

    expect(await findLatestSession()).toMatchObject({ id: "valid" });
    expect((await listSessions())[0]).toMatchObject({ id: "valid" });
  });

  it("orders by the recorded time when a file was touched without updating it", async () => {
    // e.g. a draft-only save rewrites an older session after a newer one was saved.
    await write("newer", session("newer", "2025-02-01T00:00:00.000Z"));
    await write("touched", session("touched", "2025-01-01T00:00:00.000Z"), "2025-03-01T00:00:00.000Z");
    await write("oldest", session("oldest", "2024-06-01T00:00:00.000Z"));

    expect(await findLatestSession()).toMatchObject({ id: "newer" });
    expect(historyReads()).toEqual([join(dir, "touched.json"), join(dir, "newer.json")]);
    expect((await listSessions())[0]).toMatchObject({ id: "newer" });
  });

  it("tolerates filesystems that truncate mtime to whole seconds", async () => {
    await write("a", session("a", "2025-01-01T10:00:00.700Z"), "2025-01-01T10:00:00.000Z");
    await write("b", session("b", "2025-01-01T10:00:00.900Z"), "2025-01-01T10:00:00.000Z");

    expect(await findLatestSession()).toMatchObject({ id: "b" });
    expect((await listSessions())[0]).toMatchObject({ id: "b" });
  });

  it("falls back to createdAt for legacy records like listSessions", async () => {
    await write("legacy", { id: "legacy", title: "legacy", model: "m", provider: "anthropic", messages: [], createdAt: "2025-05-01T00:00:00.000Z" },
      "2025-05-01T00:00:00.000Z");
    await write("other", session("other", "2025-04-01T00:00:00.000Z"));

    expect(await findLatestSession()).toMatchObject({ id: "legacy", provider: "anthropic" });
  });
});
