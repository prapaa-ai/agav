import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import crypto from "node:crypto";
import { join } from "node:path";
import * as config from "../config/config.js";
import { deleteSession, loadSession, renameSession, saveSession } from "../config/history.js";
import { runSessionsCommand } from "../cli/sessions-cli.js";
import type { Message } from "../providers/types.js";

const PAYLOAD = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agav-history-assets-"));
  vi.spyOn(config, "getAgavDir").mockReturnValue(root);
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

const imageMessages = (data: string): Message[] => [
  { role: "user", content: [{ type: "text", text: "look at this" }] },
  { role: "assistant", content: [{ type: "tool_use", toolCallId: "t1", toolName: "read_file", toolInput: {} }] },
  { role: "user", content: [{ type: "tool_result", toolCallId: "t1", toolResult: "preview",
    toolResultContent: [{ type: "image", imageData: data, imageMediaType: "image/png", imageWidth: 1, imageHeight: 1 }] }] },
];

describe("history image sidecars", () => {
  it("keeps image payloads out of the session JSON and restores them on load", async () => {
    const id = await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-images");
    const json = await readFile(join(root, "history", `${id}.json`), "utf8");
    expect(json).not.toContain(PAYLOAD);
    expect(json).toMatch(/"imageRef": "[a-f0-9]{64}"/);

    const sidecars = await readdir(join(root, "history", "assets"));
    expect(sidecars).toHaveLength(1);
    expect(await readFile(join(root, "history", "assets", sidecars[0]!), "utf8")).toBe(PAYLOAD);

    const loaded = await loadSession(id);
    const image = loaded!.messages[2]!.content[0]!.toolResultContent![0]!;
    expect(image.imageData).toBe(PAYLOAD);
    expect(image.imageRef).toBeUndefined();
  });

  it("keeps legacy inline images loadable", async () => {
    const legacy = { id: "legacy-inline", title: "Legacy", model: "m", provider: "anthropic", messages: imageMessages(PAYLOAD) };
    await mkdir(join(root, "history"), { recursive: true });
    await writeFile(join(root, "history", "legacy-inline.json"), JSON.stringify(legacy));
    const loaded = await loadSession("legacy-inline");
    expect(loaded!.messages[2]!.content[0]!.toolResultContent![0]!.imageData).toBe(PAYLOAD);
  });

  it("keeps shared sidecars and collects them after the last reference expires", async () => {
    const first = await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-a");
    const second = await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-b");
    expect(await deleteSession(first)).toBe(true);
    const assets = join(root, "history", "assets");
    const [sidecar] = await readdir(assets);
    expect(sidecar).toBeDefined();
    expect(await readdir(assets)).toHaveLength(1);
    expect(await readFile(join(assets, sidecar!), "utf8")).toBe(PAYLOAD);

    const stale = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(join(assets, sidecar!), stale, stale);
    expect(await deleteSession(second)).toBe(true);
    expect(await readdir(assets)).toHaveLength(0);
  });

  it("keeps a recent orphan sidecar briefly, then collects it on a later save", async () => {
    const id = await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-drop");
    const assets = join(root, "history", "assets");
    expect(await readdir(assets)).toHaveLength(1);
    await saveSession(imageMessages(PAYLOAD).slice(0, 1), "model", "anthropic", id);
    expect(await readdir(assets)).toHaveLength(1);

    // Until the kept sidecar's grace period ends, ordinary saves skip the sweep,
    // so even a stale orphan survives them.
    const orphan = join(assets, "b".repeat(64) + ".b64");
    await writeFile(orphan, PAYLOAD);
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(orphan, stale, stale);
    await saveSession([], "model", "anthropic", "sess-in-grace");
    expect(await readdir(assets)).toHaveLength(2);

    // Once it ends, the next ordinary save sweeps and collects both.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    await saveSession([], "model", "anthropic", "sess-gc-trigger");
    expect(await readdir(assets)).toHaveLength(0);
  });

  it("skips the sidecar sweep on a save that drops no image", async () => {
    const id = await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-no-sweep");
    const assets = join(root, "history", "assets");
    const [sidecar] = await readdir(assets);
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(join(assets, sidecar!), stale, stale);
    const orphan = join(assets, "a".repeat(64) + ".b64");
    await writeFile(orphan, PAYLOAD);
    await utimes(orphan, stale, stale);
    await saveSession(imageMessages(PAYLOAD), "model", "anthropic", id);
    expect(await readdir(assets)).toHaveLength(2);
  });

  it("refreshes a reused sidecar so another process's collector sees it as recent", async () => {
    await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-touch");
    const assets = join(root, "history", "assets");
    const [sidecar] = await readdir(assets);
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(join(assets, sidecar!), stale, stale);
    await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-touch");
    expect((await stat(join(assets, sidecar!))).mtimeMs).toBeGreaterThan(stale.getTime());
  });

  it("removes an old sidecar when a later save drops its image message", async () => {
    const id = await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-drop-old");
    const assets = join(root, "history", "assets");
    const [sidecar] = await readdir(assets);
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(join(assets, sidecar!), stale, stale);
    await saveSession(imageMessages(PAYLOAD).slice(0, 1), "model", "anthropic", id);
    expect(await readdir(join(root, "history", "assets"))).toHaveLength(0);
  });

  it("hashes an unchanged image once across repeat saves", async () => {
    const messages = imageMessages(PAYLOAD);
    const hash = vi.spyOn(crypto, "createHash");
    const id = await saveSession(messages, "model", "anthropic", "sess-hash-once");
    await saveSession(messages, "model", "anthropic", id);
    await saveSession([...messages], "model", "anthropic", id);
    expect(hash.mock.calls.filter(([algorithm]) => algorithm === "sha256")).toHaveLength(1);
  });

  it("hashes a block again when its image data is replaced", async () => {
    const messages = imageMessages(PAYLOAD);
    const id = await saveSession(messages, "model", "anthropic", "sess-rehash");
    const block = messages[2]!.content[0]!.toolResultContent![0]!;
    block.imageData = PAYLOAD.replace("iVBOR", "iVBOX");
    await saveSession(messages, "model", "anthropic", id);
    const restored = await loadSession(id);
    expect(restored?.messages[2]?.content[0]?.toolResultContent?.[0]?.imageData).toBe(block.imageData);
  });

  it("exports image payloads from sidecars, not their references", async () => {
    const messages: Message[] = [...imageMessages(PAYLOAD), { role: "assistant", content: [{ type: "text", text: "It is a single pixel." }] }];
    const id = await saveSession(messages, "model", "anthropic", "sess-export");
    const chunks: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk, _encoding, callback) => {
      chunks.push(String(chunk));
      if (typeof callback === "function") callback();
      return true;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runSessionsCommand("export", [id, "--format=openai"])).toBe(0);
    } finally {
      write.mockRestore();
    }
    const output = chunks.join("");
    expect(output).toContain(`data:image/png;base64,${PAYLOAD}`);
    expect(output).not.toContain("imageRef");
  });

  it("returns restored image payloads from renameSession", async () => {
    const id = await saveSession(imageMessages(PAYLOAD), "model", "anthropic", "sess-rename");
    const renamed = await renameSession(id, "Renamed");
    expect(renamed!.messages[2]!.content[0]!.toolResultContent![0]!.imageData).toBe(PAYLOAD);
  });
});
