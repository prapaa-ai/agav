import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ToolDefinition } from "../tools/types.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

let tool: ToolDefinition;
let child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: Writable };
let response: unknown;
let rpcError: string | undefined;
let autoReply: boolean;
let responseChunks: (frame: Buffer) => Buffer[];
const requests: { id: number; method: string; params: unknown }[] = [];

function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.mocked(spawn).mockReset();
  requests.length = 0;
  response = null;
  rpcError = undefined;
  autoReply = true;
  responseChunks = (frame) => [frame];
  child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new Writable({
      write(chunk, _encoding, callback) {
        const frame = chunk.toString();
        const request = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
        requests.push(request);
        const reply = request.method === "initialize"
          ? { result: { capabilities: {} } }
          : rpcError === undefined ? { result: response } : { error: { code: -32603, message: rpcError } };
        if (autoReply) {
          const frames = responseChunks(encodeFrame({ jsonrpc: "2.0", id: request.id, ...reply }));
          Promise.resolve().then(() => {
            for (const frame of frames) child.stdout.write(frame);
          });
        }
        callback();
      },
    }),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  tool = (await import("../tools/lsp.js")).lspTool;
});

afterEach(() => {
  child.emit("exit", 0);
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  child.removeAllListeners();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.mocked(spawn).mockReset();
});

const range = { start: { line: 12, character: 4 }, end: { line: 12, character: 17 } };
const metadata = { label: " café 中 😀  ", nested: { text: "first  line\n\t second line", nullable: null, items: [] } };
const location = { uri: "file:///workspace/café.ts", range, metadata };
const locationLink = {
  originSelectionRange: range,
  targetUri: "file:///workspace/定义.ts",
  targetRange: { start: { line: 10, character: 0 }, end: { line: 15, character: 1 } },
  targetSelectionRange: range,
  metadata,
};
const input = { path: "source/example.ts", line: 12, character: 7 };

describe("lsp document and workspace URIs", () => {
  const sentUri = () => (requests.at(-1)!.params as { textDocument: { uri: string } }).textDocument.uri;

  it.each([
    ["source/plain.ts", "/source/plain.ts"],
    ["source/my file.ts", "/source/my%20file.ts"],
    ["source/sample#1.ts", "/source/sample%231.ts"],
    ["source/100%.ts", "/source/100%25.ts"],
  ])("encodes %s", async (path, suffix) => {
    const result = tool.execute({ ...input, path, operation: "definition" });
    await vi.advanceTimersByTimeAsync(10000);
    await result;
    expect(sentUri()).toMatch(/^file:\/\/\//);
    expect(sentUri().endsWith(suffix)).toBe(true);
    expect(fileURLToPath(sentUri())).toBe(resolve(path));
  });

  it("encodes the workspace root", async () => {
    const root = resolve("/work space/repo#1");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const result = tool.execute({ ...input, operation: "definition" });
      await vi.advanceTimersByTimeAsync(10000);
      await result;
    } finally {
      cwd.mockRestore();
    }
    const { rootUri } = requests[0]!.params as { rootUri: string };
    expect(rootUri.endsWith("/work%20space/repo%231")).toBe(true);
    expect(fileURLToPath(rootUri)).toBe(root);
  });

  it.runIf(process.platform === "win32")("converts Windows drive paths", async () => {
    const result = tool.execute({ ...input, path: "C:\\work\\a b.ts", operation: "definition" });
    await vi.advanceTimersByTimeAsync(10000);
    await result;
    expect(sentUri()).toBe("file:///C:/work/a%20b.ts");
  });
});

describe("lsp byte framing", () => {
  it.each(["é", "中", "😀"])("buffers headers and a body split inside %s", async (character) => {
    response = location;
    responseChunks = (frame) => {
      const headerEnd = frame.indexOf("\r\n\r\n");
      const unicode = frame.indexOf(Buffer.from(character));
      const cuts = [5, headerEnd + 1, headerEnd + 3, headerEnd + 4,
        ...(unicode === -1 ? [] : [unicode + 1]), frame.length - 1, frame.length];
      return cuts.map((end, index) => frame.subarray(index === 0 ? 0 : cuts[index - 1]!, end));
    };
    const result = tool.execute({ ...input, operation: "definition" });
    await vi.advanceTimersByTimeAsync(10000);
    expect(await result).toEqual({ output: JSON.stringify(location), isError: false });
  });

  it("decodes hover UTF-8 only after receiving every body byte", async () => {
    const contents = " café 中 😀 \r\n\r\n hover ";
    response = { contents, range, metadata };
    responseChunks = (frame) => Array.from(frame, (_, index) => frame.subarray(index, index + 1));
    const result = tool.execute({ ...input, operation: "hover" });
    await vi.advanceTimersByTimeAsync(10000);
    expect(await result).toEqual({ output: contents, isError: false });
  });

  it.each(["header", "body"])("routes concurrent out-of-order frames and buffers the next partial %s", async (partial) => {
    autoReply = false;
    const definition = tool.execute({ ...input, operation: "definition" });
    const references = tool.execute({ ...input, operation: "references" });
    const hover = tool.execute({ ...input, operation: "hover" });
    const completed: string[] = [];
    void definition.then(() => completed.push("definition"));
    void references.then(() => completed.push("references"));
    void hover.then(() => completed.push("hover"));
    expect(requests.map(({ id }) => id)).toEqual([1, 2, 3, 4]);
    expect(spawn).toHaveBeenCalledTimes(1);
    const next = encodeFrame({ jsonrpc: "2.0", id: 2, result: location });
    const cut = partial === "header" ? 7 : next.indexOf(Buffer.from("é")) + 1;
    child.stdout.write(Buffer.concat([
      encodeFrame({ jsonrpc: "2.0", id: 4, result: { contents: "hover 中 😀", metadata } }),
      encodeFrame({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { message: "中 😀" } }),
      encodeFrame({ jsonrpc: "2.0", id: 999, result: "unmatched café" }),
      encodeFrame({ jsonrpc: "2.0", id: 1, result: { capabilities: {}, metadata } }),
      encodeFrame({ jsonrpc: "2.0", id: 3, result: [locationLink, location] }),
      next.subarray(0, cut),
    ]));
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).toEqual(["hover", "references"]);
    child.stdout.write(next.subarray(cut));
    await vi.advanceTimersByTimeAsync(10000);
    expect(await Promise.all([definition, references, hover])).toEqual([
      { output: JSON.stringify(location), isError: false },
      { output: JSON.stringify([locationLink, location]), isError: false },
      { output: "hover 中 😀", isError: false },
    ]);
    expect(completed).toEqual(["hover", "references", "definition"]);
    expect(requests.map(({ method }) => method)).toEqual([
      "initialize", "textDocument/definition", "textDocument/references", "textDocument/hover",
    ]);
  });

  it("ignores invalid JSON and headers without a length before a valid Unicode frame", async () => {
    autoReply = false;
    const result = tool.execute({ ...input, operation: "definition" });
    child.stdout.write(Buffer.concat([
      Buffer.from("Content-Type: application/vscode-jsonrpc\r\n\r\n"),
      Buffer.from("Content-Length: 1\r\n\r\n{"),
      encodeFrame({ jsonrpc: "2.0", id: 1, result: { capabilities: {} } }),
      encodeFrame({ jsonrpc: "2.0", id: 2, result: location }),
    ]));
    await vi.advanceTimersByTimeAsync(10000);
    expect(await result).toEqual({ output: JSON.stringify(location), isError: false });
  });
});

describe("lsp result formatting", () => {
  it.each([
    { operation: "definition", name: "single Location", payload: location },
    { operation: "definition", name: "Location array", payload: [location, { uri: "file:///workspace/other.ts", range }] },
    { operation: "definition", name: "LocationLink array", payload: [locationLink] },
    { operation: "definition", name: "null", payload: null },
    { operation: "definition", name: "empty array", payload: [] },
    { operation: "references", name: "Location array", payload: [location, { uri: "file:///workspace/other.ts", range }] },
    { operation: "references", name: "null", payload: null },
    { operation: "references", name: "empty array", payload: [] },
  ])("returns compact, lossless $operation $name", async ({ operation, payload }) => {
    response = payload;
    const result = await tool.execute({ ...input, operation });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toEqual(payload);
    // Exact comparison also protects field/array order and whitespace in strings.
    expect(result.output).toBe(JSON.stringify(payload));
    expect(result.output).not.toContain("\n");
    if (payload !== null && JSON.stringify(payload) !== "[]") {
      expect(Buffer.byteLength(result.output)).toBeLessThan(Buffer.byteLength(JSON.stringify(payload, null, 2)));
    }
    expect(requests.map((request) => request.method)).toEqual(["initialize", `textDocument/${operation}`]);
    expect(requests[1].params).toEqual({
      textDocument: { uri: pathToFileURL(resolve(input.path)).href },
      position: { line: input.line, character: input.character },
      ...(operation === "references" ? { context: { includeDeclaration: true } } : {}),
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("reuses the server for definition and references without extra RPCs", async () => {
    response = location;
    await tool.execute({ ...input, operation: "definition" });
    response = [location];
    expect(await tool.execute({ ...input, operation: "references" })).toEqual({ output: JSON.stringify([location]), isError: false });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(requests.map((request) => request.method)).toEqual(["initialize", "textDocument/definition", "textDocument/references"]);
    expect(requests.map((request) => request.id)).toEqual([1, 2, 3]);
  });

  it.each([
    { contents: " hover  text\n\t café 😀 ", expected: " hover  text\n\t café 😀 " },
    { contents: { kind: "markdown", value: "```ts\nconst  value = null;\n```" }, expected: "```ts\nconst  value = null;\n```" },
    { contents: [{ language: "typescript", value: "const  value: string" }], expected: '[{"language":"typescript","value":"const  value: string"}]' },
  ])("leaves hover contents unchanged: $expected", async ({ contents, expected }) => {
    response = { contents, range };
    expect(await tool.execute({ ...input, operation: "hover" })).toEqual({ output: expected, isError: false });
  });

  it("leaves missing hover information unchanged", async () => {
    expect(await tool.execute({ ...input, operation: "hover" })).toEqual({ output: "No hover information.", isError: false });
  });

  it.each(["definition", "references", "hover"])("leaves %s RPC errors unchanged", async (operation) => {
    rpcError = " server  error\n café 😀 ";
    expect(await tool.execute({ ...input, operation })).toEqual({ output: rpcError, isError: true });
  });

  it("returns one-based diagnostics for the file text and closes the document", async () => {
    autoReply = false;
    const path = "source/tools/types.ts";
    const uri = pathToFileURL(resolve(path)).href;
    const result = tool.execute({ path, operation: "diagnostics" });
    await vi.waitFor(() => expect(requests.map((request) => request.method)).toContain("textDocument/didOpen"));
    child.stdout.write(encodeFrame({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: [
          { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, severity: 1, message: "Type 'x' is not assignable" },
          { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } }, severity: 2, message: "unused" },
        ],
      },
    }));
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toEqual({
      output: `2 diagnostic(s) in ${resolve(path)}:\nerror 1:7-1:10: Type 'x' is not assignable\nwarning 3:1-3:2: unused`,
      isError: false,
    });
    const didOpen = requests.find((request) => request.method === "textDocument/didOpen")!;
    expect(didOpen.params).toEqual({
      textDocument: { uri, languageId: "typescript", version: 1, text: readFileSync(resolve(path), "utf8") },
    });
    expect(requests.map((request) => request.method)).toEqual(["initialize", "textDocument/didOpen", "textDocument/didClose"]);
  });

  it("declares publishDiagnostics support in initialize so real servers publish", async () => {
    autoReply = false;
    const path = "source/tools/types.ts";
    const result = tool.execute({ path, operation: "diagnostics" });
    await vi.waitFor(() => expect(requests.map((request) => request.method)).toContain("textDocument/didOpen"));
    const { capabilities } = requests[0]!.params as { capabilities: { textDocument?: { publishDiagnostics?: unknown } } };
    expect(capabilities.textDocument?.publishDiagnostics).toEqual({});
    await vi.advanceTimersByTimeAsync(5000);
    await result;
  });

  it("reports no diagnostics only after an empty publish has settled", async () => {
    autoReply = false;
    const path = "source/tools/types.ts";
    const uri = pathToFileURL(resolve(path)).href;
    const result = tool.execute({ path, operation: "diagnostics" });
    await vi.waitFor(() => expect(requests.map((request) => request.method)).toContain("textDocument/didOpen"));
    child.stdout.write(encodeFrame({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } }));
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toEqual({ output: `No diagnostics reported for ${resolve(path)}.`, isError: false });
    expect(requests.map((request) => request.method).at(-1)).toBe("textDocument/didClose");
  });

  it("reports a timeout error, not a clean result, when the server publishes nothing", async () => {
    autoReply = false;
    const path = "source/tools/types.ts";
    const result = tool.execute({ path, operation: "diagnostics" });
    await vi.waitFor(() => expect(requests.map((request) => request.method)).toContain("textDocument/didOpen"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toEqual({
      output: "Timed out after 5000ms waiting for diagnostics from the language server",
      isError: true,
    });
    expect(requests.map((request) => request.method).at(-1)).toBe("textDocument/didClose");
  });

  it("uses the settled full set after a partial syntax-only publish", async () => {
    autoReply = false;
    const path = "source/tools/types.ts";
    const uri = pathToFileURL(resolve(path)).href;
    const result = tool.execute({ path, operation: "diagnostics" });
    await vi.waitFor(() => expect(requests.map((request) => request.method)).toContain("textDocument/didOpen"));
    const publish = (diagnostics: unknown[]) => child.stdout.write(encodeFrame({
      jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics },
    }));
    publish([]);
    await vi.advanceTimersByTimeAsync(100);
    publish([{ range: { start: { line: 4, character: 2 }, end: { line: 4, character: 5 } }, severity: 1, message: "Cannot find name 'foo'" }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toEqual({
      output: `1 diagnostic(s) in ${resolve(path)}:\nerror 5:3-5:6: Cannot find name 'foo'`,
      isError: false,
    });
  });
});

describe("lsp document_symbols", () => {
  const path = "source/tools/types.ts";
  const uri = pathToFileURL(resolve(path)).href;

  it("returns a nested one-based symbol tree and closes the document", async () => {
    response = [
      {
        name: "Widget", kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } },
        selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
        children: [
          { name: "render", kind: 6, range: { start: { line: 1, character: 2 }, end: { line: 2, character: 3 } } },
        ],
      },
      {
        name: "MAX_COUNT", kind: 14,
        location: { uri, range: { start: { line: 5, character: 0 }, end: { line: 5, character: 9 } } },
      },
    ];
    const result = await tool.execute({ path, operation: "document_symbols" });
    expect(result).toEqual({
      output: [
        "Widget (class) [1:1-4:2]",
        "  render (method) [2:3-3:4]",
        "MAX_COUNT (constant) [6:1-6:10]",
      ].join("\n"),
      isError: false,
    });
    const didOpen = requests.find((request) => request.method === "textDocument/didOpen")!;
    expect(didOpen.params).toEqual({
      textDocument: { uri, languageId: "typescript", version: 1, text: readFileSync(resolve(path), "utf8") },
    });
    expect(requests.map((request) => request.method)).toEqual([
      "initialize", "textDocument/didOpen", "textDocument/documentSymbol", "textDocument/didClose",
    ]);
  });

  it.each([
    { name: "empty", payload: [] },
    { name: "null", payload: null },
  ])("returns a clear message for $name results", async ({ payload }) => {
    response = payload;
    expect(await tool.execute({ path, operation: "document_symbols" })).toEqual({
      output: "No symbols found.",
      isError: false,
    });
  });

  it("bounds very large symbol trees", async () => {
    response = Array.from({ length: 2000 }, (_, index) => ({
      name: `symbolWithAVeryLongName${index}`,
      kind: 12,
      range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
    }));
    const result = await tool.execute({ path, operation: "document_symbols" });
    expect(result.isError).toBe(false);
    const lines = result.output.split("\n");
    const footer = lines.pop()!;
    const kept = lines.join("\n");
    expect(kept.length).toBeLessThanOrEqual(12_000);
    // Truncation happens on a line boundary: every kept line is a complete entry.
    for (const line of lines) expect(line).toMatch(/^symbolWithAVeryLongName\d+ \(function\) \[\d+:1-\d+:2\]$/);
    expect(footer).toBe(`... (truncated, ${2000 - lines.length} more symbols)`);
  });

  it("keeps the parent of flat SymbolInformation results via containerName", async () => {
    response = [
      { name: "Widget", kind: 5, location: { uri, range: { start: { line: 0, character: 0 }, end: { line: 3, character: 1 } } } },
      {
        name: "render", kind: 6, containerName: "Widget",
        location: { uri, range: { start: { line: 1, character: 2 }, end: { line: 2, character: 3 } } },
      },
    ];
    expect(await tool.execute({ path, operation: "document_symbols" })).toEqual({
      output: "Widget (class) [1:1-4:2]\nrender (method) in Widget [2:3-3:4]",
      isError: false,
    });
  });

  it("declares hierarchical documentSymbol support so real servers return nested trees", async () => {
    response = [];
    await tool.execute({ path, operation: "document_symbols" });
    const { capabilities } = requests[0]!.params as {
      capabilities: { textDocument?: { documentSymbol?: { hierarchicalDocumentSymbolSupport?: boolean } } };
    };
    expect(capabilities.textDocument?.documentSymbol?.hierarchicalDocumentSymbolSupport).toBe(true);
  });

  it("closes the document even when the symbol request fails", async () => {
    rpcError = "boom";
    expect(await tool.execute({ path, operation: "document_symbols" })).toEqual({ output: "boom", isError: true });
    expect(requests.map((request) => request.method).at(-1)).toBe("textDocument/didClose");
  });
});
