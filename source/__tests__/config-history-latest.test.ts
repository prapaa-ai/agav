import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../config/config.js";
import { deleteSession, findLatestSession, getSessionCacheBytes, listSessions, renameSession, restoreSessionImages, saveSession, setSessionCacheMaxBytes } from "../config/history.js";
import { LIST_CONCURRENCY } from "../sessions/store.js";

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

describe("listSessions cache", () => {
  it("reads only prefix candidates and skips malformed matches", async () => {
    await write("abc-one", session("abc-one", "2025-01-01"));
    await write("abc-bad", "{", "2025-01-02");
    await write("other", session("other", "2025-01-03"));
    expect((await listSessions("abc")).map(s => s.id)).toEqual(["abc-one"]);
    expect(historyReads().sort()).toEqual(["abc-bad.json", "abc-one.json"].map(name => join(dir, name)));
    vi.mocked(fs.readFile).mockClear();
    expect(await listSessions("other")).toHaveLength(1);
    expect(await listSessions("abc")).toHaveLength(1);
    expect(historyReads()).toEqual([join(dir, "other.json")]);
  });

  it("re-parses only new or changed files on later calls", async () => {
    await write("a", session("a", "2025-01-01T00:00:00.000Z"));
    await write("b", session("b", "2025-01-02T00:00:00.000Z"));
    await write("bad", "not json", "2025-01-03T00:00:00.000Z");
    const first = await listSessions();
    expect(first.map(s => s.id)).toEqual(["b", "a"]);

    vi.mocked(fs.readFile).mockClear();
    expect(await listSessions()).toEqual(first);
    expect(historyReads()).toEqual([]);

    await write("a", { ...session("a", "2025-01-05T00:00:00.000Z"), title: "changed title" });
    await write("c", session("c", "2025-01-04T00:00:00.000Z"));
    await rm(join(dir, "b.json"));
    vi.mocked(fs.readFile).mockClear();
    const second = await listSessions();
    expect(second.map(s => [s.id, s.title])).toEqual([["a", "changed title"], ["c", "c"]]);
    expect(historyReads().sort()).toEqual([join(dir, "a.json"), join(dir, "c.json")]);
  });

  it("reads history files with bounded concurrency, keeping directory order", async () => {
    // Equal timestamps leave the stable sort in directory order.
    for (let i = 0; i < 20; i++) await write(`s${i}`, session(`s${i}`, "2025-01-01T00:00:00.000Z"));
    await write("bad", "not json", "2025-01-01T00:00:00.000Z");
    const readFile = vi.mocked(fs.readFile).getMockImplementation()!;
    let active = 0, peak = 0;
    vi.mocked(fs.readFile).mockImplementation((async (...args: Parameters<typeof readFile>) => {
      if (!String(args[0]).startsWith(dir)) return readFile(...args);
      peak = Math.max(peak, ++active);
      try { await new Promise(resolve => setTimeout(resolve, 5)); return await readFile(...args); }
      finally { active--; }
    }) as typeof readFile);
    const listed = await listSessions().finally(() => vi.mocked(fs.readFile).mockImplementation(readFile));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(LIST_CONCURRENCY);
    const order = (await fs.readdir(dir)).filter(file => file !== "bad.json").map(file => file.replace(/\.json$/, ""));
    expect(listed.map(s => s.id)).toEqual(order);
  });

  it("matches an uncached read for malformed files that are later fixed", async () => {
    await write("x", "{\"id\": 1}", "2025-01-01T00:00:00.000Z");
    expect(await listSessions()).toEqual([]);
    await write("x", session("x", "2025-01-02T00:00:00.000Z"));
    expect((await listSessions()).map(s => s.id)).toEqual(["x"]);
  });

  it("re-reads a same-size rewrite that keeps a coarse mtime", async () => {
    // A recent file may be rewritten within the same mtime tick (1-2 s on HFS+, ext3, FAT).
    const tick = new Date(Math.floor(Date.now() / 1000) * 1000);
    const path = join(dir, "s.json");
    await writeFile(path, JSON.stringify({ ...session("s", "2025-01-01T00:00:00.000Z"), title: "AAAA" }));
    await utimes(path, tick, tick);
    expect((await listSessions())[0]?.title).toBe("AAAA");
    await writeFile(path, JSON.stringify({ ...session("s", "2025-01-01T00:00:00.000Z"), title: "BBBB" }));
    await utimes(path, tick, tick);
    expect((await listSessions())[0]?.title).toBe("BBBB");
  });

  it("does not leak caller mutations into later results", async () => {
    await write("a", session("a", "2025-01-01T00:00:00.000Z"));
    const [first] = await listSessions();
    first!.title = "mutated";
    expect((await listSessions())[0]?.title).toBe("a");
  });

  it("rejects in-place changes to shared messages", async () => {
    await write("a", session("a", "2025-01-01T00:00:00.000Z"));
    const [first] = await listSessions();
    expect(() => first!.messages.push({ role: "user", content: "x" } as never)).toThrow(TypeError);
    expect((await listSessions())[0]?.messages).toEqual([]);
  });

  it("serves a session with a sidecar image from the cache and restores the image without changing the cached record", async () => {
    // Saves keep image payloads in sidecar files, so listings hold only the reference.
    const payload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const id = await saveSession([
      { role: "user", content: [{ type: "text", text: "look" }] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "t1", toolResult: "preview",
        toolResultContent: [{ type: "image", imageData: payload, imageMediaType: "image/png" }] }] },
    ], "model", "anthropic", "image-session");
    const file = join(dir, `${id}.json`);
    const old = new Date("2025-01-01T00:00:00.000Z");
    await utimes(file, old, old);
    await listSessions();

    vi.mocked(fs.readFile).mockClear();
    const [listed] = await listSessions();
    expect(historyReads()).not.toContain(file);
    const image = (record: typeof listed) => record!.messages[1]!.content[0]!.toolResultContent![0]!;
    expect(image(listed).imageData).toBeUndefined();
    expect((await restoreSessionImages(listed!)).messages[1]!.content[0]!.toolResultContent![0]!.imageData).toBe(payload);
    expect(image((await listSessions())[0]).imageData).toBeUndefined();
  });

  it("caps the cache by total file size and re-reads evicted files", async () => {
    // One history dir per listing keeps the least-recently-used order deterministic.
    const roots = ["one", "two", "three"].map(name => join(root, name));
    for (const [i, profile] of roots.entries()) {
      await mkdir(join(profile, "history"), { recursive: true });
      const path = join(profile, "history", "s.json");
      await writeFile(path, JSON.stringify(session(`s${i}`, "2025-01-01T00:00:00.000Z")));
      await utimes(path, new Date("2025-01-01"), new Date("2025-01-01"));
    }
    const size = (await fs.stat(join(roots[0]!, "history", "s.json"))).size;
    const reads = () => vi.mocked(fs.readFile).mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(root));
    const previous = setSessionCacheMaxBytes(2 * size);
    try {
      for (const profile of roots) {
        vi.mocked(config.getAgavDir).mockReturnValue(profile);
        await listSessions();
      }
      expect(getSessionCacheBytes()).toBeLessThanOrEqual(2 * size);
      expect(reads()).toHaveLength(3);

      vi.mocked(fs.readFile).mockClear();
      vi.mocked(config.getAgavDir).mockReturnValue(roots[2]!);
      await listSessions();
      expect(reads()).toEqual([]);

      vi.mocked(config.getAgavDir).mockReturnValue(roots[0]!);
      expect((await listSessions()).map(s => [s.id, s.model])).toEqual([["s0", "s0-model"]]);
      expect(reads()).toEqual([join(roots[0]!, "history", "s.json")]);
      expect(getSessionCacheBytes()).toBeLessThanOrEqual(2 * size);
    } finally {
      setSessionCacheMaxBytes(previous);
    }
  });

  it("keeps serving a cached subset when history is larger than the cap", async () => {
    for (const id of ["a", "b", "c"]) await write(id, session(id, "2025-01-01T00:00:00.000Z"));
    const size = (await fs.stat(join(dir, "a.json"))).size;
    const previous = setSessionCacheMaxBytes(2 * size);
    try {
      expect((await listSessions()).map(s => s.id).sort()).toEqual(["a", "b", "c"]);
      expect(historyReads()).toHaveLength(3);
      expect(getSessionCacheBytes()).toBeLessThanOrEqual(2 * size);

      // The cached files stay cached; only the file that did not fit is re-read.
      const reread: string[][] = [];
      for (let i = 0; i < 3; i++) {
        vi.mocked(fs.readFile).mockClear();
        expect((await listSessions()).map(s => s.id).sort()).toEqual(["a", "b", "c"]);
        reread.push(historyReads());
        expect(getSessionCacheBytes()).toBe(2 * size);
      }
      expect(reread[0]).toHaveLength(1);
      expect(reread[1]).toEqual(reread[0]);
      expect(reread[2]).toEqual(reread[0]);
    } finally {
      setSessionCacheMaxBytes(previous);
    }
  });

  it("shows renames and deletions right away", async () => {
    await write("legacy.one", session("legacy.one", "2025-01-01T00:00:00.000Z"));
    await write("legacy.two", session("legacy.two", "2025-01-02T00:00:00.000Z"));
    await listSessions();
    await renameSession("legacy.one", "renamed");
    expect((await listSessions()).map(s => [s.id, s.title])).toEqual([["legacy.one", "renamed"], ["legacy.two", "legacy.two"]]);
    await deleteSession("legacy.two");
    expect((await listSessions()).map(s => s.id)).toEqual(["legacy.one"]);
  });
});
