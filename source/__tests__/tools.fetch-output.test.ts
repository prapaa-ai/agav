import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/temp-output.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/temp-output.js")>();
  const { isolatedTempOutputManager } = await import("./helpers/temp-output.js");
  return { ...actual, tempOutputManager: await isolatedTempOutputManager(actual.TempOutputManager) };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdtempSync: vi.fn(actual.mkdtempSync),
    writeSync: vi.fn(actual.writeSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { fetchUrlTool, sameOrigin, setFetchTransport, stripCredentials, type Transport } from "../tools/fetch-url.js";

const directories = new Set<string>();
const encoder = new TextEncoder();
const execute = () => fetchUrlTool.execute({ url: "https://example.com/private" });

/**
 * Install a fake transport that streams the given chunks. Exercises the capture
 * path without real network access; the SSRF guard is tested directly against
 * `assertSafeUrl` in utils.safe-url.test.ts.
 */
function respond(chunks: Uint8Array[], status = 200, statusText = "OK", rawHeaders?: string[]) {
  const cancel = vi.fn();
  let cancelled = false;
  async function* body(): AsyncGenerator<Uint8Array> {
    for (const chunk of chunks) {
      if (cancelled) return;
      yield chunk;
    }
  }
  const transport = vi.fn<Transport>().mockResolvedValue({
    status, statusText, rawHeaders, body: body(),
    cancel: () => { cancelled = true; cancel(); },
  });
  setFetchTransport(transport);
  return { transport, cancel };
}

function savedPath(output: string): string {
  const path = output.match(/(?:Full|Partial) response saved to: (.+)\n/)?.[1];
  expect(path).toBeDefined();
  directories.add(dirname(path!));
  return path!;
}

afterEach(() => {
  for (const call of vi.mocked(mkdtempSync).mock.results) {
    if (call.type === "return" && typeof call.value === "string") directories.add(call.value);
  }
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
  setFetchTransport(undefined);
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("bounded streamed HTTP response", () => {
  it("keeps small output unchanged and streams without spilling", async () => {
    respond([encoder.encode("hello"), encoder.encode(" world")]);
    expect(await execute()).toEqual({ output: "HTTP 200 OK\nhello world", isError: false });
    expect(mkdtempSync).not.toHaveBeenCalled();
  });

  it("handles an empty response body", async () => {
    const transport = vi.fn<Transport>().mockResolvedValue({ status: 204, statusText: "No Content", cancel: () => {} });
    setFetchTransport(transport);
    expect(await execute()).toEqual({ output: "HTTP 204 No Content\n", isError: false });
  });

  it("preserves non-success HTTP status and body", async () => {
    respond([encoder.encode("not found")], 404, "Not Found");
    expect(await execute()).toEqual({ output: "HTTP 404 Not Found\nnot found", isError: true });
  });

  it.each([undefined, null])("exposes HEAD and reports status without iterating the response body (%j)", async (body) => {
    const iterate = vi.fn(() => { throw new Error("HEAD body must not be read"); });
    const cancel = vi.fn();
    const transport = vi.fn<Transport>().mockResolvedValue({
      status: 200, statusText: "OK", body: { [Symbol.asyncIterator]: iterate }, cancel,
    });
    setFetchTransport(transport);

    expect(fetchUrlTool.schema.inputSchema).toMatchObject({
      properties: { method: { enum: expect.arrayContaining(["HEAD"]) } },
    });
    await expect(fetchUrlTool.execute({ url: "https://example.com/", method: "HEAD", body }))
      .resolves.toEqual({ output: "HTTP 200 OK\n", isError: false });
    expect(transport).toHaveBeenCalledWith("https://example.com/", expect.objectContaining({ method: "HEAD", body: undefined }));
    expect(iterate).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(["", "body"])("rejects a supplied HEAD body before making a request (%j)", async (body) => {
    const { transport } = respond([]);
    expect(await fetchUrlTool.execute({ url: "https://example.com/", method: "HEAD", body }))
      .toEqual({ output: "HEAD requests cannot include a body.", isError: true });
    expect(transport).not.toHaveBeenCalled();
  });

  it("passes method, body, and timeout with the default User-Agent", async () => {
    const { transport } = respond([encoder.encode("created")], 201, "Created");
    const result = await fetchUrlTool.execute({
      url: "https://example.com/private", method: "POST",
      headers: { Authorization: "Bearer secret", "User-Agent": "custom" }, body: "payload",
    });
    expect(result.isError).toBe(false);
    expect(transport).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledWith("https://example.com/private", {
      method: "POST", headers: { Authorization: "Bearer secret", "User-Agent": "custom" },
      body: "payload", signal: expect.any(AbortSignal),
    });
  });

  it("decodes multibyte Unicode and BOM across independently delivered chunks", async () => {
    const expected = "é😀漢字\nending";
    const bytes = encoder.encode("\ufeff" + expected);
    respond(Array.from(bytes, (byte) => Uint8Array.of(byte)));
    expect(await execute()).toEqual({ output: `HTTP 200 OK\n${expected}`, isError: false });
  });

  it("decodes a body in the charset of its Content-Type header", async () => {
    const bytes = Uint8Array.of(0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4);
    respond([bytes], 200, "OK", ["Server", "content-type", "content-TYPE", "text/html; charset=koi8-r"]);
    expect(await execute()).toEqual({ output: "HTTP 200 OK\nПривет", isError: false });
  });

  it("keeps the start of a page when the read fails before its charset is known", async () => {
    async function* body(): AsyncGenerator<Uint8Array> {
      yield Uint8Array.from([...encoder.encode("<meta charset=shift_jis>"), 0x89, 0xbf, 0x8a, 0x69]);
      throw new Error("socket closed");
    }
    setFetchTransport(vi.fn<Transport>().mockResolvedValue({
      status: 200, statusText: "OK", rawHeaders: ["Content-Type", "text/html"], body: body(), cancel: () => {},
    }));
    const result = await execute();
    expect(result.isError).toBe(true);
    expect(result.output).toContain("HTTP 200 OK\n<meta charset=shift_jis>価格\nWarning: response read failed: socket closed");
  });

  it("flushes an incomplete final UTF8 sequence", async () => {
    respond([encoder.encode("before "), Uint8Array.of(0xe2, 0x82)]);
    expect((await execute()).output).toBe("HTTP 200 OK\nbefore �");
  });

  it("spills only above 38,000 decoded UTF8 bytes", async () => {
    respond([encoder.encode("é".repeat(19_000))]);
    expect((await execute()).output).toBe("HTTP 200 OK\n" + "é".repeat(19_000));
    expect(mkdtempSync).not.toHaveBeenCalled();
    const expected = "é".repeat(19_001);
    respond([encoder.encode(expected)]);
    const result = await execute();
    expect(readFileSync(savedPath(result.output), "utf8")).toBe(expected);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40_000);
  });

  it("saves the entire large response privately and publishes atomically", async () => {
    const expected = "FIRST\n" + "x".repeat(500_000) + "\nLAST";
    respond([encoder.encode(expected)]);
    const result = await execute();
    expect(result.isError).toBe(false);
    expect(result.output).toMatch(/^HTTP 200 OK\nFIRST\n/);
    expect(result.output).toContain("\nLAST");
    expect(result.output).toContain("read_file");
    expect(result.output).toContain("grep_search");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40_000);
    const path = savedPath(result.output);
    expect(readFileSync(path, "utf8")).toBe(expected);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(readdirSync(dirname(path))).toEqual(["output.log"]);
    expect(renameSync).toHaveBeenCalledWith(path.replace(/output.log$/, "output.tmp"), path);
  });

  it("keeps preview boundaries valid for Unicode", async () => {
    const expected = "😀漢é".repeat(20_000);
    const bytes = encoder.encode(expected);
    respond([bytes.subarray(0, 91_001), bytes.subarray(91_001)]);
    const result = await execute();
    expect(result.output).not.toContain("�");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40_000);
    expect(readFileSync(savedPath(result.output), "utf8")).toBe(expected);
  });

  it("handles short synchronous writes without losing response bytes", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(writeSync).mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) =>
      actual.writeSync(fd, buffer, offset, Math.min(length, 127))) as typeof writeSync);
    const expected = "abcdef".repeat(15_000);
    respond([encoder.encode(expected)]);
    expect(readFileSync(savedPath((await execute()).output), "utf8")).toBe(expected);
  });

  it("warns on log creation failure without changing HTTP success", async () => {
    vi.mocked(mkdtempSync).mockImplementation(() => { throw new Error("permission denied"); });
    respond([encoder.encode("x".repeat(60_000))]);
    const result = await execute();
    expect(result.isError).toBe(false);
    expect(result.output).toContain("HTTP 200 OK");
    expect(result.output).toContain("log unavailable");
    expect(result.output).not.toContain("saved to:");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40_000);
  });

  it("cleans up write failures and preserves HTTP failure semantics", async () => {
    vi.mocked(writeSync).mockImplementation(() => { throw new Error("disk full"); });
    respond([encoder.encode("x".repeat(60_000))], 503, "Unavailable");
    const result = await execute();
    expect(result.isError).toBe(true);
    expect(result.output).toContain("HTTP 503 Unavailable");
    expect(result.output).toContain("log unavailable");
    expect(result.output).not.toContain("saved to:");
    for (const call of vi.mocked(mkdtempSync).mock.results) {
      if (call.type === "return") expect(() => statSync(call.value)).toThrow();
    }
  });

  it("does not advertise a log when atomic publication fails", async () => {
    vi.mocked(renameSync).mockImplementation(() => { throw new Error("rename failed"); });
    respond([encoder.encode("x".repeat(60_000))]);
    const result = await execute();
    expect(result.isError).toBe(false);
    expect(result.output).toContain("log unavailable");
    expect(result.output).not.toContain("saved to:");
    for (const call of vi.mocked(mkdtempSync).mock.results) {
      if (call.type === "return") expect(() => statSync(call.value)).toThrow();
    }
  });

  it("cancels above the 16 MiB quota and clearly labels a bounded partial log", async () => {
    const quota = 16 * 1024 * 1024;
    const { cancel } = respond([
      encoder.encode("FIRST\n"), new Uint8Array(quota).fill(120), encoder.encode("NEVER_READ"),
    ]);
    const result = await execute();
    expect(result.isError).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(result.output).toContain("partial response capture");
    expect(result.output).toContain("16 MiB");
    expect(result.output).not.toContain("Full response saved");
    expect(result.output).not.toContain("NEVER_READ");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(40_000);
    const path = savedPath(result.output);
    expect(statSync(path).size).toBe(quota);
    expect(readFileSync(path, "utf8")).toMatch(/^FIRST\nx+$/);
  });

  it("reports network and streamed read failures without losing captured HTTP status", async () => {
    setFetchTransport(vi.fn<Transport>().mockRejectedValue(new Error("offline")));
    expect(await execute()).toEqual({ output: "Fetch failed: offline", isError: true });
    const cancel = vi.fn();
    async function* body(): AsyncGenerator<Uint8Array> {
      yield encoder.encode("partial body");
      throw new Error("connection reset");
    }
    setFetchTransport(vi.fn<Transport>().mockResolvedValue({ status: 200, statusText: "OK", body: body(), cancel }));
    const result = await execute();
    expect(result.isError).toBe(true);
    expect(result.output).toContain("HTTP 200 OK\npartial body");
    expect(result.output).toContain("response read failed: connection reset");
    expect(result.output).toContain("capture is partial");
  });

  it("rejects non-http(s) schemes without any network access", async () => {
    setFetchTransport(undefined); // Exercise the real guarded transport.
    const result = await fetchUrlTool.execute({ url: "file:///etc/passwd" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Refusing to fetch non-http(s) URL");
  });

  it("rejects loopback and metadata literal addresses without any network access", async () => {
    setFetchTransport(undefined);
    for (const url of ["http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/"]) {
      const result = await fetchUrlTool.execute({ url });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Refusing to connect to private/reserved address");
    }
  });
});

describe("redirect credential safety helpers", () => {
  it("strips Authorization/Cookie/Proxy-Authorization case-insensitively", () => {
    expect(stripCredentials({
      "User-Agent": "Agav-CLI/0.1", authorization: "Bearer secret",
      Cookie: "sid=abc", "Proxy-Authorization": "x", "X-Custom": "keep",
    })).toEqual({ "User-Agent": "Agav-CLI/0.1", "X-Custom": "keep" });
  });

  it("treats differing scheme or host as a different origin", () => {
    expect(sameOrigin(new URL("https://a.example/x"), new URL("https://a.example/y"))).toBe(true);
    expect(sameOrigin(new URL("https://a.example/"), new URL("http://a.example/"))).toBe(false);
    expect(sameOrigin(new URL("https://a.example/"), new URL("https://b.example/"))).toBe(false);
    expect(sameOrigin(new URL("https://a.example:8443/"), new URL("https://a.example/"))).toBe(false);
  });
});

describe("response headers", () => {
  it("keeps repeated fields and redacts credentials on bodyless responses", async () => {
    const transport = vi.fn<Transport>().mockResolvedValue({
      status: 204, statusText: "No Content", cancel: vi.fn(),
      rawHeaders: ["Link", "first", "Link", "second", "Set-Cookie", "sample", "AUTHORIZATION", "sample", "Cookie", "sample"],
    });
    setFetchTransport(transport);
    expect(await fetchUrlTool.execute({ url: "https://example.com/", method: "HEAD" }))
      .toEqual({ output: "HTTP 204 No Content\n", isError: false });
    expect(await fetchUrlTool.execute({ url: "https://example.com/", method: "HEAD", include_headers: true }))
      .toEqual({ output: "HTTP 204 No Content\nResponse headers:\nLink: first\nLink: second\nSet-Cookie: [redacted]\nAUTHORIZATION: [redacted]\nCookie: [redacted]\n\n", isError: false });
  });

  it("shows headers before the body and retains the HTTP error status", async () => {
    setFetchTransport(async () => ({
      status: 404, statusText: "Not Found", cancel() {},
      rawHeaders: ["Content-Type", "text/plain"],
      body: (async function* () { yield new TextEncoder().encode("missing"); })(),
    }));
    expect(await fetchUrlTool.execute({ url: "https://example.com/", include_headers: true }))
      .toEqual({ output: "HTTP 404 Not Found\nResponse headers:\nContent-Type: text/plain\n\nmissing", isError: true });
  });
});

it("visibly escapes terminal controls in the reason phrase and response headers", async () => {
  setFetchTransport(async () => ({
    status: 200, statusText: "O\x1b[31mK", cancel() {},
    rawHeaders: ["X-\tTest", "a\x1b[31m\r\nb"],
  }));
  const result = await fetchUrlTool.execute({ url: "https://example.com/", method: "HEAD", include_headers: true });
  expect(result.output).toContain(String.raw`HTTP 200 O\u001b[31mK`);
  expect(result.output).toContain(String.raw`X-\u0009Test: a\u001b[31m\u000d\u000ab`);
  expect(result.output).not.toMatch(/[\x1b\r\t]/);
});
