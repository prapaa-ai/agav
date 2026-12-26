import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/temp-output.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/temp-output.js")>();
  const { isolatedTempOutputManager } = await import("./helpers/temp-output.js");
  return { ...actual, tempOutputManager: await isolatedTempOutputManager(actual.TempOutputManager) };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), stat: vi.fn(actual.stat) };
});
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileReadTool, type InflightTextReadMap } from "../tools/file-read.js";
import { fetchUrlTool, setFetchTransport, type Transport } from "../tools/fetch-url.js";
import { ToolRegistry } from "../tools/registry.js";
import type { ToolContext, ToolResult } from "../tools/types.js";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import { ConversationState } from "../agent/conversation.js";
import type { OptimizationPolicy } from "../agent/optimization.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "agav-read-test-")); });
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  setFetchTransport(undefined);
  vi.unstubAllGlobals();
});

async function file(text: string | Buffer, name = "input.txt") {
  const path = join(directory, name);
  await writeFile(path, text);
  return path;
}
function bounded(result: ToolResult) {
  expect(result.isError).toBe(false);
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40_000);
  expect(result.output.split("\n").length).toBeLessThanOrEqual(2000);
  expect(result.contentBlocks).toEqual([{ type: "text", text: result.output }]);
  expect(result.output).not.toContain("�");
}
function continuation(result: ToolResult) {
  const match = result.output.match(/start_line=(\d+)/);
  expect(match).not.toBeNull();
  return Number(match![1]);
}

describe("bounded file reads", () => {
  it("keeps a small nonranged read and synchronized text blocks unchanged", async () => {
    const path = await file("hello\r\nworld\n");
    const result = await fileReadTool.execute({ path });
    bounded(result);
    expect(result.output).toBe("hello\r\nworld\n");
  });

  it("preserves CRLF across stream chunk boundaries", async () => {
    const text = "x".repeat(8191) + "\r\nlast";
    const result = await fileReadTool.execute({ path: await file(text) });
    bounded(result);
    expect(result.output).toBe(text);
  });

  it("counts an unterminated last line when a requested start is outside EOF", async () => {
    const result = await fileReadTool.execute({ path: await file("one\ntwo\nthree"), start_line: 4 });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("outside the file (3 lines)");
  });

  it("keeps inclusive range headers and handles an end past EOF", async () => {
    const path = await file("one\ntwo\nthree\n");
    const result = await fileReadTool.execute({ path, start_line: 2, end_line: 99 });
    bounded(result);
    expect(result.output).toBe(`[Lines 2-3 from ${path}]\ntwo\nthree`);
    const endOnly = await fileReadTool.execute({ path, end_line: 2 });
    expect(endOnly.output).toBe(`[Lines 1-2 from ${path}]\none\ntwo`);
  });

  it.each([false, true])("bounds large text by contiguous whole lines (ranged=%s)", async (ranged) => {
    const rows = Array.from({ length: 20_000 }, (_, i) => `row-${i + 1}: ${"x".repeat(100)}`);
    const path = await file(rows.join("\n"));
    const originalPath = relative(process.cwd(), path);
    const result = await fileReadTool.execute({ path: originalPath, ...(ranged ? { start_line: 3, end_line: 19_999 } : {}) });
    bounded(result);
    const next = continuation(result);
    const start = ranged ? 3 : 1;
    const body = result.output.split("\n\n[Output limited")[0]!.replace(/^\[Lines[^\n]+\]\n/, "").replace(/\n$/, "");
    expect(body).toBe(rows.slice(start - 1, next - 1).join("\n"));
    expect(result.output).toContain(`path=${JSON.stringify(originalPath)}`);
    if (ranged) expect(result.output).toContain("end_line=19999");
    const resumed = await fileReadTool.execute({ path: originalPath, start_line: next, end_line: next });
    expect(resumed.output).toBe(`[Lines ${next}-${next} from ${path}]\n${rows[next - 1]}`);
  });

  it("bounds many short lines by line count", async () => {
    const path = await file("x\n".repeat(3000));
    const result = await fileReadTool.execute({ path });
    bounded(result);
    const next = continuation(result);
    expect(next).toBeGreaterThan(1900);
    expect(next).toBeLessThanOrEqual(2000);
    expect(result.output.split("\n\n[Output limited")[0]).toBe("x\n".repeat(next - 1));
  });

  it("counts UTF8 bytes and keeps emoji whole", async () => {
    const rows = Array.from({ length: 1000 }, () => "😀é".repeat(30));
    const path = await file(rows.join("\n"));
    const result = await fileReadTool.execute({ path });
    bounded(result);
    expect(result.output.split("\n\n[Output limited")[0]).toBe(rows.slice(0, continuation(result) - 1).join("\n") + "\n");
  });

  it.each([false, true])("returns a useful long-line excerpt rather than empty continuation (ranged=%s)", async (ranged) => {
    const path = await file("😀".repeat(600_000) + "\nlast\n");
    const result = await fileReadTool.execute({ path, ...(ranged ? { start_line: 1, end_line: 1 } : {}) });
    bounded(result);
    expect(result.output.startsWith("😀".repeat(100))).toBe(true);
    expect(result.output).toContain("Line 1 is too long");
    expect(result.output).toContain("run_command");
    expect(result.output).toContain(JSON.stringify(path));
    expect(result.output).not.toContain("start_line=1");
    const later = await fileReadTool.execute({ path, start_line: 2 });
    expect(later.output).toBe(`[Lines 2-2 from ${path}]\nlast`);
  });

  it("stops before a large later line without skipping forward to smaller lines", async () => {
    const path = await file("first\n" + "x".repeat(80_000) + "\nlast");
    const result = await fileReadTool.execute({ path });
    bounded(result);
    expect(result.output.startsWith("first\n")).toBe(true);
    expect(result.output).not.toContain("last");
    expect(continuation(result)).toBe(2);
  });

  it("reads ranges near EOF of files larger than 1MiB", async () => {
    const path = await file("skip\n".repeat(300_000) + "target");
    const result = await fileReadTool.execute({ path, start_line: 300_001, end_line: 300_001 });
    bounded(result);
    expect(result.output).toBe(`[Lines 300001-300001 from ${path}]\ntarget`);
  });

  it.each([
    [{ start_line: 0 }, "Line range start must be a positive integer"],
    [{ start_line: 1.5 }, "Line range start must be a positive integer"],
    [{ start_line: "bad" }, "Line range start must be a positive integer"],
    [{ end_line: -1 }, "Line range end must be a positive integer"],
    [{ start_line: 3, end_line: 2 }, "Line range end must be greater than or equal to start"],
    [{ start_line: 4 }, "Line 4 is outside the file (3 lines)"],
    [{ start_page: 1 }, "Page ranges can only be used with PDF or Office documents"],
  ])("preserves validation errors for %j", async (range, error) => {
    const path = await file("one\ntwo\nthree\n");
    const result = await fileReadTool.execute({ path, ...range });
    expect(result.isError).toBe(true);
    expect(result.output).toContain(error);
  });

  it("handles empty files and out-of-file ranges", async () => {
    const path = await file("");
    const result = await fileReadTool.execute({ path });
    bounded(result);
    expect(result.output).toBe("");
    const ranged = await fileReadTool.execute({ path, start_line: 1 });
    expect(ranged.isError).toBe(true);
    expect(ranged.output).toContain("outside the file (0 lines)");
  });

  it("preserves directory rejection and binary rejection", async () => {
    const result = await fileReadTool.execute({ path: directory });
    expect(result.isError).toBe(true);
    expect(result.output).toContain(`Not a file: ${directory}`);
    const path = await file(Buffer.from([0, 1, 2]));
    const binary = await fileReadTool.execute({ path });
    expect(binary.isError).toBe(true);
    expect(binary.output).toContain("Cannot attach binary file");
  });

  it("returns a useful excerpt for a CRLF line at the byte boundary", async () => {
    const path = join(directory, "boundary.txt");
    const budget = 40_000 - Buffer.byteLength(path + path) * 2 - 1024;
    await writeFile(path, "x".repeat(budget - 1) + "\r\nlast");
    const result = await fileReadTool.execute({ path });
    bounded(result);
    expect(result.output.startsWith("xxxx")).toBe(true);
    expect(result.output).toContain("too long");
  });

  it("keeps image range validation in the existing context helper", async () => {
    const path = await file("not an image", "image.png");
    const result = await fileReadTool.execute({ path, start_line: 1 });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Line and page ranges cannot be used with image files");
  });

  it("denies protected paths, including symlink aliases", async () => {
    const protectedPath = join(homedir(), ".ssh", "id_rsa");
    const direct = await fileReadTool.execute({ path: protectedPath });
    expect(direct.isError).toBe(true);
    expect(direct.output).toContain("protected credential path");
    const alias = join(directory, "home-alias");
    await symlink(homedir(), alias);
    const linked = await fileReadTool.execute({ path: join(alias, ".ssh", "id_rsa") });
    expect(linked.isError).toBe(true);
    expect(linked.output).toContain("protected credential path");
  });
});

describe("recoverable bounded fetch output", () => {
  it.each([200, 500])("preserves HTTP %s bodies in recoverable logs", async (status) => {
    const text = "START\n" + "😀x".repeat(80_000) + "\nEND";
    async function* body(): AsyncGenerator<Uint8Array> { yield new TextEncoder().encode(text); }
    const transport = vi.fn<Transport>().mockResolvedValue({ status, statusText: status === 200 ? "OK" : "Failure", body: body(), cancel: () => {} });
    setFetchTransport(transport);
    const result = await fetchUrlTool.execute({ url: "https://example.test/", method: "POST", headers: { Authorization: "secret" }, body: "payload" });
    expect(result.isError).toBe(status !== 200);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40_000);
    expect(result.output).toContain("START");
    expect(result.output).toContain("END");
    const path = result.output.match(/Full response saved to: (.+)\n/)![1];
    try { expect(await readFile(path, "utf8")).toBe(text); }
    finally { await rm(dirname(path), { recursive: true, force: true }); }
    expect(transport).toHaveBeenCalledWith("https://example.test/", expect.objectContaining({ method: "POST", headers: { "User-Agent": "Agav-CLI/0.1", Authorization: "secret" }, body: "payload", signal: expect.any(AbortSignal) }));
  });

  it("preserves fetch errors", async () => {
    setFetchTransport(vi.fn<Transport>().mockRejectedValue(new Error("offline")));
    expect(await fetchUrlTool.execute({ url: "https://example.test" })).toEqual({ output: "Fetch failed: offline", isError: true });
  });
});

describe("read_file explicit text encoding", () => {
  it("decodes Latin-1 with the existing inclusive line range", async () => {
    const path = await file(Buffer.from("first\ncafé\nthird", "latin1"));
    expect((await fileReadTool.execute({ path })).isError).toBe(true);
    const result = await fileReadTool.execute({ path, encoding: "latin1", start_line: 2, end_line: 2 });
    expect(result.output).toBe(`[Lines 2-2 from ${path}]\ncafé`);
    bounded(result);
  });

  it.each(["utf-16le", "utf-16be"])("decodes %s across a stream chunk boundary", async (encoding) => {
    const text = "x".repeat(4095) + "😀\nlast";
    const bytes = Buffer.from(text, "utf16le");
    const path = await file(encoding === "utf-16be" ? bytes.swap16() : bytes);
    const result = await fileReadTool.execute({ path, encoding });
    expect(result.output).toBe(text);
    bounded(result);
  });

  it("fails on malformed bytes and rejects binary control bytes", async () => {
    expect(await fileReadTool.execute({ path: await file(Buffer.from([0x61])), encoding: "utf-16le" }))
      .toMatchObject({ isError: true, output: expect.stringContaining("Invalid text") });
    expect(await fileReadTool.execute({ path: await file(Buffer.from([0x61, 0, 0x62])), encoding: "latin1" }))
      .toMatchObject({ isError: true, output: expect.stringContaining("binary") });
  });

  it("rejects unsupported encodings before opening the file", async () => {
    expect(await fileReadTool.execute({ path: join(directory, "missing"), encoding: "base64" }))
      .toMatchObject({ isError: true, output: expect.stringContaining("Invalid encoding") });
  });
});

describe("C03 Lean in-flight text read coalescing", () => {
  const realCreateReadStream = vi.mocked(fs.createReadStream).getMockImplementation()!;
  const realOpen = vi.mocked(fsPromises.open).getMockImplementation()!;
  const realStat = vi.mocked(fsPromises.stat).getMockImplementation()!;

  beforeEach(() => {
    vi.mocked(fs.createReadStream).mockImplementation(realCreateReadStream);
    vi.mocked(fsPromises.open).mockImplementation(realOpen);
    vi.mocked(fsPromises.stat).mockImplementation(realStat);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.mocked(fs.createReadStream).mockImplementation(realCreateReadStream);
    vi.mocked(fsPromises.open).mockImplementation(realOpen);
    vi.mocked(fsPromises.stat).mockImplementation(realStat);
  });

  function leanContext(inflightTextReads: InflightTextReadMap = new Map()): ToolContext {
    return {
      optimizationPolicy: { version: 1, mode: "lean", source: "session" },
      inflightTextReads,
    };
  }

  /** Hold the first `createReadStream` call open until `release()` is called. */
  function gateFirstReadStream() {
    let resolveStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => { resolveStarted = r; });
    const gate = new Promise<void>((r) => { release = r; });
    vi.mocked(fs.createReadStream).mockImplementationOnce(((p: fs.PathLike, opts?: Parameters<typeof fs.createReadStream>[1]) => {
      const encoding = typeof opts === "object" && opts !== null ? opts.encoding : undefined;
      const passthrough = new PassThrough(encoding ? { encoding } : undefined);
      resolveStarted();
      void gate.then(() => {
        const inner = realCreateReadStream(p, opts);
        inner.on("error", (err) => passthrough.destroy(err));
        inner.pipe(passthrough);
      });
      return passthrough as unknown as fs.ReadStream;
    }) as typeof fs.createReadStream);
    return { started, release };
  }

  function createLoopProvider(calls: Array<{ id: string; input: Record<string, unknown> }>): LLMProvider {
    const streams: StreamEvent[][] = [
      [
        ...calls.flatMap((c): StreamEvent[] => [
          { type: "tool_call_start", toolCallId: c.id, toolName: "read_file" },
          { type: "tool_call_delta", toolCallId: c.id, argsJson: JSON.stringify(c.input) },
          { type: "tool_call_end", toolCallId: c.id },
        ]),
        { type: "message_end", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ];
    return {
      name: "mock",
      stream: vi.fn(() => {
        const events = streams.shift() ?? [];
        return (async function* () {
          for (const event of events) yield event;
        })();
      }),
    };
  }

  async function runReadLoop(
    calls: Array<{ id: string; input: Record<string, unknown> }>,
    mode?: "lean",
  ): Promise<AgentEvent[]> {
    const registry = new ToolRegistry();
    registry.registerBuiltin(fileReadTool);
    const conversation = new ConversationState();
    conversation.addUserMessage("read files");
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider: createLoopProvider(calls),
      conversation,
      toolRegistry: registry,
      model: "mock-model",
      iterationsBudget: { remaining: 5, total: 5 },
      ...(mode ? { optimizationPolicy: { version: 1, mode, source: "session" } } : {}),
    })) {
      events.push(event);
    }
    return events;
  }

  /** Resolves once `inflight.get` has been called `count` times (deterministic follower join). */
  function waitForInflightLookups(inflight: InflightTextReadMap, count: number): Promise<void> {
    let seen = 0;
    const origGet = inflight.get.bind(inflight);
    return new Promise<void>((resolve) => {
      inflight.get = ((key: string) => {
        seen++;
        if (seen >= count) {
          inflight.get = origGet;
          resolve();
        }
        return origGet(key);
      }) as InflightTextReadMap["get"];
    });
  }

  it("coalesces concurrent identical Lean text reads with fewer physical reads and independent outputs/blocks", async () => {
    const path = await file("alpha\nbeta\ngamma\n");
    const inflight: InflightTextReadMap = new Map();
    const ctx = leanContext(inflight);
    const { started, release } = gateFirstReadStream();
    const followerJoined = waitForInflightLookups(inflight, 2);

    const p1 = fileReadTool.execute({ path, start_line: 1, end_line: 2 }, ctx);
    await started;
    const p2 = fileReadTool.execute({ path, start_line: 1, end_line: 2 }, ctx);
    await followerJoined;
    release();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1.isError).toBe(false);
    expect(r1.output).toBe(`[Lines 1-2 from ${path}]\nalpha\nbeta`);
    // Independent result and content block objects per call.
    expect(r1).not.toBe(r2);
    expect(r1.contentBlocks).not.toBe(r2.contentBlocks);
    expect(r1.contentBlocks![0]).not.toBe(r2.contentBlocks![0]);
    (r1.contentBlocks![0] as { type: "text"; text: string }).text = "mutated";
    expect((r2.contentBlocks![0] as { type: "text"; text: string }).text).toBe(r2.output);
    // Proof of fewer physical reads: 1 stream + 1 probe open instead of 2 each.
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);
    expect(fsPromises.open).toHaveBeenCalledTimes(1);
    // No settled result caching.
    expect(inflight.size).toBe(0);
  });

  it("does not cache settled results across sequential Lean reads", async () => {
    const path = await file("hello\n");
    const inflight: InflightTextReadMap = new Map();
    const ctx = leanContext(inflight);

    const r1 = await fileReadTool.execute({ path }, ctx);
    expect(inflight.size).toBe(0);
    const r2 = await fileReadTool.execute({ path }, ctx);
    expect(r1).toEqual(r2);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce outside Lean or with reads disabled even when given a shared map", async () => {
    const path = await file("unchanged\n");
    const inflight: InflightTextReadMap = new Map();

    const disabled: ToolContext = {
      optimizationPolicy: { version: 1, mode: "lean", source: "session", disabledLeanFeatures: ["reads"] },
      inflightTextReads: inflight,
    };
    for (const ctx of [
      undefined,
      { optimizationPolicy: { version: 1 as const, source: "unset" as const }, inflightTextReads: inflight },
      disabled,
    ]) {
      vi.clearAllMocks();
      const { started, release } = gateFirstReadStream();
      const p1 = fileReadTool.execute({ path }, ctx);
      await started;
      const p2 = fileReadTool.execute({ path }, ctx);
      release();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual(r2);
      expect(fs.createReadStream).toHaveBeenCalledTimes(2);
      expect(inflight.size).toBe(0);
    }
  });

  it("coalesces within one Lean runAgentLoop only, not unset or across separate Lean loops", async () => {
    const path = await file("loop-content\n");
    const calls = [
      { id: "c1", input: { path } },
      { id: "c2", input: { path } },
    ];

    // Lean loop: 2 concurrent identical read_file calls -> 1 physical read, 2 tool_result events.
    const { started, release } = gateFirstReadStream();
    const leanPromise = runReadLoop(calls, "lean");
    await started;
    // Yield a microtask so the second call in Promise.all joins the in-flight entry.
    await new Promise((r) => setTimeout(r, 15));
    release();
    const leanEvents = await leanPromise;
    const leanResults = leanEvents.filter((e) => e.type === "tool_result");
    expect(leanResults).toHaveLength(2);
    expect(leanResults.map((e) => e.toolCallId)).toEqual(["c1", "c2"]);
    expect(leanResults[0]!.output).toBe("loop-content\n");
    expect(leanResults[1]!.output).toBe("loop-content\n");
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Unset loops: no coalescing (2 physical reads each).
    for (const mode of [undefined] as const) {
      vi.clearAllMocks();
      const g = gateFirstReadStream();
      const loopPromise = runReadLoop(calls, mode);
      await g.started;
      await new Promise((r) => setTimeout(r, 15));
      g.release();
      const events = await loopPromise;
      expect(events.filter((e) => e.type === "tool_result")).toHaveLength(2);
      expect(fs.createReadStream).toHaveBeenCalledTimes(2);
    }

    // Two concurrent Lean loops have independent scoped maps (no cross-loop sharing).
    vi.clearAllMocks();
    const g = gateFirstReadStream();
    const loopA = runReadLoop([{ id: "a1", input: { path } }], "lean");
    await g.started;
    const loopB = runReadLoop([{ id: "b1", input: { path } }], "lean");
    g.release();
    await Promise.all([loopA, loopB]);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce when range, encoding, or requested path differ", async () => {
    const path = await file("one\ntwo\nthree\n");
    const alias = join(directory, "alias.txt");
    await symlink(path, alias);
    const ctx = leanContext();

    // Different range
    let g = gateFirstReadStream();
    let p1 = fileReadTool.execute({ path, start_line: 1, end_line: 2 }, ctx);
    await g.started;
    let p2 = fileReadTool.execute({ path, start_line: 1, end_line: 3 }, ctx);
    g.release();
    await Promise.all([p1, p2]);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Different encoding
    vi.clearAllMocks();
    g = gateFirstReadStream();
    p1 = fileReadTool.execute({ path, encoding: "utf-8" }, ctx);
    await g.started;
    p2 = fileReadTool.execute({ path, encoding: "latin1" }, ctx);
    g.release();
    await Promise.all([p1, p2]);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Different requested path pointing to same canonical file
    vi.clearAllMocks();
    g = gateFirstReadStream();
    p1 = fileReadTool.execute({ path }, ctx);
    await g.started;
    p2 = fileReadTool.execute({ path: alias }, ctx);
    g.release();
    await Promise.all([p1, p2]);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("falls back to an independent fresh read on partial/truncated output", async () => {
    const path = await file("x\n".repeat(3000));
    const inflight: InflightTextReadMap = new Map();
    const ctx = leanContext(inflight);
    const { started, release } = gateFirstReadStream();
    const followerJoined = waitForInflightLookups(inflight, 2);

    const p1 = fileReadTool.execute({ path }, ctx);
    await started;
    const p2 = fileReadTool.execute({ path }, ctx);
    await followerJoined;
    release();

    const [r1, r2] = await Promise.all([p1, p2]);
    bounded(r1);
    bounded(r2);
    expect(r1).toEqual(r2);
    expect(r1.output).toContain("[Output limited");
    // Follower must not reuse a truncated result -> 2 physical reads.
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("falls back to an independent fresh read on read error", async () => {
    const path = await file("recoverable\n");
    const inflight: InflightTextReadMap = new Map();
    const ctx = leanContext(inflight);
    const followerJoined = waitForInflightLookups(inflight, 2);
    let resolveStarted!: () => void;
    let triggerError!: () => void;
    const started = new Promise<void>((r) => { resolveStarted = r; });
    const gate = new Promise<void>((r) => { triggerError = r; });

    vi.mocked(fs.createReadStream).mockImplementationOnce((() => {
      const passthrough = new PassThrough({ encoding: "utf8" });
      resolveStarted();
      void gate.then(() => {
        passthrough.destroy(new Error("transient EIO"));
      });
      return passthrough as unknown as fs.ReadStream;
    }) as typeof fs.createReadStream);

    const p1 = fileReadTool.execute({ path }, ctx);
    await started;
    const p2 = fileReadTool.execute({ path }, ctx);
    await followerJoined;
    triggerError();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.isError).toBe(true);
    expect(r1.output).toContain("transient EIO");
    // Follower falls back to an independent fresh read and succeeds.
    expect(r2.isError).toBe(false);
    expect(r2.output).toBe("recoverable\n");
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("verifies stability after sharing and falls back to fresh read when file changes mid-flight", async () => {
    const path = await file("version-1\n");
    const inflight: InflightTextReadMap = new Map();
    const ctx = leanContext(inflight);
    const { started, release } = gateFirstReadStream();
    const followerJoined = waitForInflightLookups(inflight, 2);

    const p1 = fileReadTool.execute({ path }, ctx);
    await started;
    const p2 = fileReadTool.execute({ path }, ctx);
    await followerJoined;
    await writeFile(path, "version-2-updated\n");
    release();

    const [, r2] = await Promise.all([p1, p2]);
    expect(r2.isError).toBe(false);
    expect(r2.output).toBe("version-2-updated\n");
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("rechecks authorization and falls back when a symlink retargets mid-flight to a protected path", async () => {
    const benignRoot = join(directory, "benign-root");
    await mkdir(join(benignRoot, ".ssh"), { recursive: true });
    await writeFile(join(benignRoot, ".ssh", "id_rsa"), "benign\n");
    const dirAlias = join(directory, "root-alias");
    await symlink(benignRoot, dirAlias);
    const targetPath = join(dirAlias, ".ssh", "id_rsa");
    const inflight: InflightTextReadMap = new Map();
    const ctx = leanContext(inflight);
    const { started, release } = gateFirstReadStream();
    const followerJoined = waitForInflightLookups(inflight, 2);

    const p1 = fileReadTool.execute({ path: targetPath }, ctx);
    await started;
    const p2 = fileReadTool.execute({ path: targetPath }, ctx);
    await followerJoined;
    await unlink(dirAlias);
    await symlink(homedir(), dirAlias);
    release();

    const [, r2] = await Promise.all([p1, p2]);
    expect(r2.isError).toBe(true);
    expect(r2.output).toContain("protected credential path");
  });

  it("bypasses coalescing on uncertain version identity and non-regular/media files", async () => {
    const path = await file("uncertain\n");
    const ctx = leanContext();

    // Simulate uncertain bigint stat identity.
    vi.mocked(fsPromises.stat).mockImplementation((async (p: fs.PathLike, opts?: fs.StatOptions) => {
      const result = await realStat(p, opts);
      if (opts && typeof opts === "object" && "bigint" in opts && opts.bigint) {
        return { ...result, isFile: () => true, mtimeNs: undefined } as unknown as fs.BigIntStats;
      }
      return result;
    }) as typeof fsPromises.stat);

    const g = gateFirstReadStream();
    const p1 = fileReadTool.execute({ path }, ctx);
    await g.started;
    const p2 = fileReadTool.execute({ path }, ctx);
    g.release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.output).toBe("uncertain\n");
    expect(r2.output).toBe("uncertain\n");
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Media extension bypasses coalescing.
    vi.mocked(fsPromises.stat).mockImplementation(realStat);
    const imgPath = await file("not-a-real-png", "sample.png");
    const imgRes = await fileReadTool.execute({ path: imgPath, start_line: 1 }, ctx);
    expect(imgRes.isError).toBe(true);
    expect(ctx.inflightTextReads!.size).toBe(0);
  });
});

describe("C03 Lean loop-local text range cache", () => {
  const realCreateReadStream = vi.mocked(fs.createReadStream).getMockImplementation()!;
  const realOpen = vi.mocked(fsPromises.open).getMockImplementation()!;
  const realStat = vi.mocked(fsPromises.stat).getMockImplementation()!;

  beforeEach(() => {
    vi.mocked(fs.createReadStream).mockImplementation(realCreateReadStream);
    vi.mocked(fsPromises.open).mockImplementation(realOpen);
    vi.mocked(fsPromises.stat).mockImplementation(realStat);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.mocked(fs.createReadStream).mockImplementation(realCreateReadStream);
    vi.mocked(fsPromises.open).mockImplementation(realOpen);
    vi.mocked(fsPromises.stat).mockImplementation(realStat);
  });

  function leanContext(inflightTextReads: InflightTextReadMap = new Map()): ToolContext {
    return {
      optimizationPolicy: { version: 1, mode: "lean", source: "session" },
      inflightTextReads,
    };
  }

  function createMultiRoundLoopProvider(
    rounds: Array<Array<{ id: string; input: Record<string, unknown> }>>,
  ): LLMProvider {
    const streams: StreamEvent[][] = [
      ...rounds.map((calls): StreamEvent[] => [
        ...calls.flatMap((c): StreamEvent[] => [
          { type: "tool_call_start", toolCallId: c.id, toolName: "read_file" },
          { type: "tool_call_delta", toolCallId: c.id, argsJson: JSON.stringify(c.input) },
          { type: "tool_call_end", toolCallId: c.id },
        ]),
        { type: "message_end", stopReason: "tool_use" },
      ]),
      [
        { type: "text_delta", text: "done" },
        { type: "message_end", stopReason: "end_turn" },
      ],
    ];
    return {
      name: "mock",
      stream: vi.fn(() => {
        const events = streams.shift() ?? [];
        return (async function* () {
          for (const event of events) yield event;
        })();
      }),
    };
  }

  async function runMultiRoundReadLoop(
    rounds: Array<Array<{ id: string; input: Record<string, unknown> }>>,
    mode?: "lean",
    disabledLeanFeatures?: OptimizationPolicy["disabledLeanFeatures"],
  ): Promise<AgentEvent[]> {
    const registry = new ToolRegistry();
    const execute = vi.fn(fileReadTool.execute);
    registry.registerBuiltin({ ...fileReadTool, execute });
    const conversation = new ConversationState();
    conversation.addUserMessage("read ranges");
    const events: AgentEvent[] = [];
    for await (const event of runAgentLoop({
      provider: createMultiRoundLoopProvider(rounds),
      conversation,
      toolRegistry: registry,
      model: "mock-model",
      iterationsBudget: { remaining: 5, total: 5 },
      ...(mode ? { optimizationPolicy: { version: 1, mode, source: "session", disabledLeanFeatures } } : {}),
    })) {
      events.push(event);
    }
    if (disabledLeanFeatures?.includes("reads")) {
      for (const [, context] of execute.mock.calls) expect(context?.inflightTextReads).toBeUndefined();
    }
    return events;
  }

  it("reuses contained subranges from complete reads without settled inflight entries", async () => {
    const path = await file("l1\nl2\nl3\nl4\nl5\n");
    const inflight: InflightTextReadMap = new Map();
    const ctx = leanContext(inflight);

    // Complete non-ranged read populates loop-local range cache.
    const full = await fileReadTool.execute({ path }, ctx);
    expect(full.output).toBe("l1\nl2\nl3\nl4\nl5\n");
    expect(inflight.size).toBe(0);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Contained ranged subrange hits cache with zero extra stream reads.
    const sub1 = await fileReadTool.execute({ path, start_line: 2, end_line: 4 }, ctx);
    bounded(sub1);
    expect(sub1.output).toBe(`[Lines 2-4 from ${path}]\nl2\nl3\nl4`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);
    expect(inflight.size).toBe(0);

    // Open-ended and end-past-EOF subranges reuse cached EOF metadata.
    const openEnd = await fileReadTool.execute({ path, start_line: 4 }, ctx);
    expect(openEnd.output).toBe(`[Lines 4-5 from ${path}]\nl4\nl5`);
    const pastEof = await fileReadTool.execute({ path, start_line: 4, end_line: 99 }, ctx);
    expect(pastEof.output).toBe(`[Lines 4-5 from ${path}]\nl4\nl5`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Independent result and content block objects per call.
    expect(openEnd).not.toBe(pastEof);
    expect(openEnd.contentBlocks).not.toBe(pastEof.contentBlocks);
    (openEnd.contentBlocks![0] as { type: "text"; text: string }).text = "mutated";
    expect((pastEof.contentBlocks![0] as { type: "text"; text: string }).text).toBe(pastEof.output);

    // Out-of-range start still produces the authoritative error.
    const oob = await fileReadTool.execute({ path, start_line: 6 }, ctx);
    expect(oob.isError).toBe(true);
    expect(oob.output).toContain("Line 6 is outside the file (5 lines)");
  });

  it("reuses overlapping ranges by fetching only missing spans and merging", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    const path = await file(lines.join("\n") + "\n");
    const ctx = leanContext();

    // Seed middle span [10, 15].
    const mid = await fileReadTool.execute({ path, start_line: 10, end_line: 15 }, ctx);
    expect(mid.output).toBe(`[Lines 10-15 from ${path}]\n${lines.slice(9, 15).join("\n")}`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Prefix overlap [5, 12] -> fetches missing [5, 9], merges to [5, 15].
    const left = await fileReadTool.execute({ path, start_line: 5, end_line: 12 }, ctx);
    expect(left.output).toBe(`[Lines 5-12 from ${path}]\n${lines.slice(4, 12).join("\n")}`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Now [6, 14] is completely contained -> 0 new streams.
    const mergedLeft = await fileReadTool.execute({ path, start_line: 6, end_line: 14 }, ctx);
    expect(mergedLeft.output).toBe(`[Lines 6-14 from ${path}]\n${lines.slice(5, 14).join("\n")}`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Suffix overlap [13, 18] -> fetches missing [16, 18], merges to [5, 18].
    const right = await fileReadTool.execute({ path, start_line: 13, end_line: 18 }, ctx);
    expect(right.output).toBe(`[Lines 13-18 from ${path}]\n${lines.slice(12, 18).join("\n")}`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(3);

    // Now [5, 18] is completely contained -> 0 new streams.
    const mergedAll = await fileReadTool.execute({ path, start_line: 5, end_line: 18 }, ctx);
    expect(mergedAll.output).toBe(`[Lines 5-18 from ${path}]\n${lines.slice(4, 18).join("\n")}`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(3);
  });

  it("handles overlapping suffix reads that extend past EOF cleanly", async () => {
    const path = await file("a\nb\nc\nd\ne\n");
    const ctx = leanContext();

    // Exact [1, 5] read stops at end_line=5 before observing EOF.
    const r1 = await fileReadTool.execute({ path, start_line: 1, end_line: 5 }, ctx);
    expect(r1.output).toBe(`[Lines 1-5 from ${path}]\na\nb\nc\nd\ne`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Overlapping [3, 20] probes [6, 20], discovers EOF=5, returns [3, 5].
    const r2 = await fileReadTool.execute({ path, start_line: 3, end_line: 20 }, ctx);
    expect(r2.output).toBe(`[Lines 3-5 from ${path}]\nc\nd\ne`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Subsequent open-ended [2, EOF] now hits cache with 0 new streams.
    const r3 = await fileReadTool.execute({ path, start_line: 2 }, ctx);
    expect(r3.output).toBe(`[Lines 2-5 from ${path}]\nb\nc\nd\ne`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("preserves encoding isolation and CRLF non-ranged semantics", async () => {
    const latinPath = await file(Buffer.from("first\ncafé\nthird", "latin1"), "latin.txt");
    const ctx = leanContext();

    const l1 = await fileReadTool.execute({ path: latinPath, encoding: "latin1", start_line: 1, end_line: 3 }, ctx);
    expect(l1.output).toBe(`[Lines 1-3 from ${latinPath}]\nfirst\ncafé\nthird`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Same encoding subrange hits cache.
    const l2 = await fileReadTool.execute({ path: latinPath, encoding: "latin1", start_line: 2, end_line: 2 }, ctx);
    expect(l2.output).toBe(`[Lines 2-2 from ${latinPath}]\ncafé`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Different encoding (default UTF-8 detection) must not reuse latin1 cache.
    const utf8 = await fileReadTool.execute({ path: latinPath, start_line: 2, end_line: 2 }, ctx);
    expect(utf8.isError).toBe(true);

    // CRLF file: non-ranged preserves CRLF, ranged normalizes to LF, subsequent non-ranged still reads fresh.
    vi.clearAllMocks();
    const crlfPath = await file("alpha\r\nbeta\r\ngamma\r\n", "crlf.txt");
    const full1 = await fileReadTool.execute({ path: crlfPath }, ctx);
    expect(full1.output).toBe("alpha\r\nbeta\r\ngamma\r\n");
    const sub = await fileReadTool.execute({ path: crlfPath, start_line: 1, end_line: 2 }, ctx);
    expect(sub.output).toBe(`[Lines 1-2 from ${crlfPath}]\nalpha\nbeta`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);
    const full2 = await fileReadTool.execute({ path: crlfPath }, ctx);
    expect(full2.output).toBe("alpha\r\nbeta\r\ngamma\r\n");
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("invalidates on external edits, openability revocation, symlink retargeting, and uncertain stat", async () => {
    const path = await file("v1-a\nv1-b\nv1-c\n", "mutable.txt");
    const ctx = leanContext();

    await fileReadTool.execute({ path, start_line: 1, end_line: 3 }, ctx);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // External edit invalidates old version -> fresh read returns v2.
    await writeFile(path, "v2-a\nv2-b\nv2-c-longer\n");
    const afterEdit = await fileReadTool.execute({ path, start_line: 2, end_line: 3 }, ctx);
    expect(afterEdit.output).toBe(`[Lines 2-3 from ${path}]\nv2-b\nv2-c-longer`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Openability failure (EACCES) prevents serving stale cached content.
    vi.mocked(fsPromises.open).mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    vi.mocked(fsPromises.open).mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    const denied = await fileReadTool.execute({ path, start_line: 2, end_line: 2 }, ctx);
    expect(denied.isError).toBe(true);
    expect(denied.output).toContain("EACCES");

    // Re-seed cache, then simulate uncertain bigint stat -> bypasses cache and reads fresh.
    vi.clearAllMocks();
    await fileReadTool.execute({ path, start_line: 1, end_line: 3 }, ctx);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);
    vi.mocked(fsPromises.stat).mockImplementationOnce((async (p: fs.PathLike, opts?: fs.StatOptions) => {
      const result = await realStat(p, opts);
      if (opts && typeof opts === "object" && "bigint" in opts && opts.bigint) {
        return { ...result, isFile: () => true, mtimeNs: undefined } as unknown as fs.BigIntStats;
      }
      return result;
    }) as typeof fsPromises.stat);
    const uncertain = await fileReadTool.execute({ path, start_line: 1, end_line: 2 }, ctx);
    expect(uncertain.isError).toBe(false);
    expect(uncertain.output).toBe(`[Lines 1-2 from ${path}]\nv2-a\nv2-b`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    // Symlink retargeting to another file or protected credential path.
    vi.clearAllMocks();
    const benignRoot = join(directory, "benign-root-cache");
    await mkdir(join(benignRoot, ".ssh"), { recursive: true });
    await writeFile(join(benignRoot, ".ssh", "id_rsa"), "target-A-1\ntarget-A-2\n");
    const benignRootB = join(directory, "benign-root-cache-b");
    await mkdir(join(benignRootB, ".ssh"), { recursive: true });
    await writeFile(join(benignRootB, ".ssh", "id_rsa"), "target-B-1\ntarget-B-2\n");
    const dirAlias = join(directory, "dir-alias-cache");
    await symlink(benignRoot, dirAlias);
    const linkedPath = join(dirAlias, ".ssh", "id_rsa");

    const fromA = await fileReadTool.execute({ path: linkedPath, start_line: 1, end_line: 2 }, ctx);
    expect(fromA.output).toBe(`[Lines 1-2 from ${linkedPath}]\ntarget-A-1\ntarget-A-2`);
    await unlink(dirAlias);
    await symlink(benignRootB, dirAlias);
    const fromB = await fileReadTool.execute({ path: linkedPath, start_line: 1, end_line: 2 }, ctx);
    expect(fromB.output).toBe(`[Lines 1-2 from ${linkedPath}]\ntarget-B-1\ntarget-B-2`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);

    await unlink(dirAlias);
    await symlink(homedir(), dirAlias);
    const protectedRes = await fileReadTool.execute({ path: linkedPath, start_line: 1, end_line: 1 }, ctx);
    expect(protectedRes.isError).toBe(true);
    expect(protectedRes.output).toContain("protected credential path");
  });

  it("never caches truncated/partial reads", async () => {
    const path = await file("x\n".repeat(3000), "large.txt");
    const ctx = leanContext();

    const truncated = await fileReadTool.execute({ path, start_line: 1, end_line: 2500 }, ctx);
    bounded(truncated);
    expect(truncated.output).toContain("[Output limited");
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Subrange must read fresh since previous read was truncated.
    const sub = await fileReadTool.execute({ path, start_line: 1, end_line: 5 }, ctx);
    expect(sub.output).toBe(`[Lines 1-5 from ${path}]\nx\nx\nx\nx\nx`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("scopes range cache to one Lean runAgentLoop and honors reads rollback", async () => {
    const path = await file("r1\nr2\nr3\nr4\nr5\n", "loop-range.txt");
    const rounds = [
      [{ id: "t1", input: { path, start_line: 1, end_line: 5 } }],
      [{ id: "t2", input: { path, start_line: 2, end_line: 4 } }],
    ];

    // Single Lean loop across two rounds: round 2 reuses round 1's cached range (1 stream total).
    const leanEvents = await runMultiRoundReadLoop(rounds, "lean");
    const leanResults = leanEvents.filter((e) => e.type === "tool_result");
    expect(leanResults.map((e) => e.toolCallId)).toEqual(["t1", "t2"]);
    expect(leanResults[1]!.output).toBe(`[Lines 2-4 from ${path}]\nr2\nr3\nr4`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Separate Lean loop has no cross-loop reuse (reads fresh).
    vi.clearAllMocks();
    await runMultiRoundReadLoop([[{ id: "t3", input: { path, start_line: 2, end_line: 4 } }]], "lean");
    expect(fs.createReadStream).toHaveBeenCalledTimes(1);

    // Baseline and rolled-back Lean mode never use the range cache (2 streams each).
    for (const mode of [undefined, "lean"] as const) {
      vi.clearAllMocks();
      const events = await runMultiRoundReadLoop(rounds, mode, mode === "lean" ? ["reads"] : undefined);
      expect(events.filter((e) => e.type === "tool_result")).toHaveLength(2);
      expect(fs.createReadStream).toHaveBeenCalledTimes(2);
    }
  });

  it("caps loop cache memory via LRU eviction across many files", async () => {
    const ctx = leanContext();
    const paths: string[] = [];
    for (let i = 0; i < 20; i++) {
      const p = await file(`f${i}-1\nf${i}-2\nf${i}-3\n`, `cap-${i}.txt`);
      paths.push(p);
      await fileReadTool.execute({ path: p, start_line: 1, end_line: 3 }, ctx);
    }
    expect(fs.createReadStream).toHaveBeenCalledTimes(20);

    // Most recent file is still cached -> 0 new streams.
    const recent = await fileReadTool.execute({ path: paths[19]!, start_line: 2, end_line: 2 }, ctx);
    expect(recent.output).toBe(`[Lines 2-2 from ${paths[19]}]\nf19-2`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(20);

    // Oldest file was evicted -> misses and reads fresh (+1 stream).
    const oldest = await fileReadTool.execute({ path: paths[0]!, start_line: 2, end_line: 2 }, ctx);
    expect(oldest.output).toBe(`[Lines 2-2 from ${paths[0]}]\nf0-2`);
    expect(fs.createReadStream).toHaveBeenCalledTimes(21);
  });
});
