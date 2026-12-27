import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createAppServerDispatcher } from "../app-server/dispatcher.js";
import { JSON_RPC_ERROR_CODES, PROTOCOL_VERSION } from "../app-server/protocol.js";
import { parseAppServerArgs, runStdioServer } from "../app-server/stdio.js";

const TEST_INFO = {
  agavVersion: "0.3.0-test",
  platform: "linux" as NodeJS.Platform,
};

describe("app-server dispatcher", () => {
  it("handles initialize handshake and shutdown cleanly", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);
    expect(dispatcher.isInitialized()).toBe(false);

    const init = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    );
    expect(init.shouldExit).toBeUndefined();
    expect(init.response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        agavVersion: "0.3.0-test",
        platform: "linux",
        capabilities: {},
      },
    });
    expect(dispatcher.isInitialized()).toBe(true);

    const shutdown = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "shutdown" }),
    );
    expect(shutdown.shouldExit).toBe(true);
    expect(shutdown.response).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: null,
    });
  });

  it("allows initialize without params", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);
    const result = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: "init-1", method: "initialize" }),
    );
    expect(result.response).toEqual({
      jsonrpc: "2.0",
      id: "init-1",
      result: {
        protocolVersion: 1,
        agavVersion: "0.3.0-test",
        platform: "linux",
        capabilities: {},
      },
    });
  });

  it("rejects requests before initialize with -32002", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);

    const shutdown = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "shutdown" }),
    );
    expect(shutdown.response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: JSON_RPC_ERROR_CODES.SERVER_NOT_INITIALIZED,
        message: "Server not initialized",
      },
    });

    const unknown = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: "x", method: "session/list" }),
    );
    expect(unknown.response).toEqual({
      jsonrpc: "2.0",
      id: "x",
      error: {
        code: JSON_RPC_ERROR_CODES.SERVER_NOT_INITIALIZED,
        message: "Server not initialized",
      },
    });
    expect(dispatcher.isInitialized()).toBe(false);
  });

  it("rejects a second initialize request with -32600", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);
    dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));

    const second = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize" }),
    );
    expect(second.response).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        message: "Server already initialized",
      },
    });
  });

  it("returns -32700 for malformed JSON", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);
    const result = dispatcher.handleLine("{not json");
    expect(result.response).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
        message: "Parse error",
      },
    });
  });

  it("returns -32600 for invalid JSON-RPC request shapes", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);
    const cases: Array<{ line: string; expectedId: string | number | null }> = [
      { line: JSON.stringify([]), expectedId: null },
      { line: JSON.stringify("hello"), expectedId: null },
      { line: JSON.stringify(null), expectedId: null },
      { line: JSON.stringify({ id: 1, method: "initialize" }), expectedId: 1 },
      { line: JSON.stringify({ jsonrpc: "1.0", id: 2, method: "initialize" }), expectedId: 2 },
      { line: JSON.stringify({ jsonrpc: "2.0", id: 3, method: 123 }), expectedId: 3 },
      { line: JSON.stringify({ jsonrpc: "2.0", id: "", method: "" }), expectedId: "" },
      { line: JSON.stringify({ jsonrpc: "2.0", id: {}, method: "initialize" }), expectedId: null },
      { line: JSON.stringify({ jsonrpc: "2.0", id: true, method: "initialize" }), expectedId: null },
    ];

    for (const { line, expectedId } of cases) {
      const result = dispatcher.handleLine(line);
      expect(result.response).toEqual({
        jsonrpc: "2.0",
        id: expectedId,
        error: {
          code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          message: "Invalid Request",
        },
      });
    }
  });

  it("returns -32601 for unknown methods after initialize", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);
    dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));

    const result = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "unknown/method" }),
    );
    expect(result.response).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
        message: "Method not found: unknown/method",
      },
    });
  });

  it("returns -32602 for invalid params on initialize and shutdown", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);

    for (const badParams of [[], "str", 42, null, true]) {
      const init = dispatcher.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: badParams }),
      );
      expect(init.response).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          message: "Invalid params: expected an object",
        },
      });
      expect(dispatcher.isInitialized()).toBe(false);
    }

    dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize" }));

    for (const badParams of [[], "str", 42, null, false]) {
      const shutdown = dispatcher.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "shutdown", params: badParams }),
      );
      expect(shutdown.shouldExit).toBeUndefined();
      expect(shutdown.response).toEqual({
        jsonrpc: "2.0",
        id: 3,
        error: {
          code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
          message: "Invalid params: expected an object",
        },
      });
    }
  });

  it("never responds to notifications (messages without id)", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);

    expect(
      dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "initialize" })),
    ).toEqual({});
    expect(dispatcher.isInitialized()).toBe(false);

    expect(
      dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
    ).toEqual({});

    dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));
    expect(
      dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "unknown/notify" })),
    ).toEqual({});
    expect(
      dispatcher.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "shutdown" })),
    ).toEqual({});
  });

  it("preserves null, string, and numeric request IDs and ignores blank lines", () => {
    const dispatcher = createAppServerDispatcher(TEST_INFO);
    expect(dispatcher.handleLine("")).toEqual({});
    expect(dispatcher.handleLine("   \t  ")).toEqual({});

    const nullId = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
    );
    expect(nullId.response?.id).toBeNull();

    const strId = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: "abc", method: "initialize" }),
    );
    expect(strId.response?.id).toBe("abc");

    const numId = dispatcher.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 0, method: "shutdown" }),
    );
    expect(numId.response?.id).toBe(0);
    expect(numId.shouldExit).toBe(true);
  });
});

describe("parseAppServerArgs", () => {
  it("accepts --stdio", () => {
    expect(parseAppServerArgs(["--stdio"])).toEqual({ ok: true });
  });

  it("rejects missing --stdio, unknown flags, and extra arguments", () => {
    expect(parseAppServerArgs([]).ok).toBe(false);
    expect(parseAppServerArgs(["--http"]).ok).toBe(false);
    expect(parseAppServerArgs(["--stdio", "--extra"]).ok).toBe(false);
    expect(parseAppServerArgs(["--stdio", "pos"]).ok).toBe(false);
  });
});

describe("runStdioServer", () => {
  it("streams NDJSON responses, handles CRLF/chunks, and stops on shutdown", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    let outData = "";
    let errData = "";
    stdout.on("data", (chunk) => {
      outData += chunk.toString("utf8");
    });
    stderr.on("data", (chunk) => {
      errData += chunk.toString("utf8");
    });

    const serverPromise = runStdioServer({
      stdin,
      stdout,
      stderr,
      dispatcher: createAppServerDispatcher(TEST_INFO),
    });

    const initLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
    stdin.write(initLine.slice(0, 12));
    stdin.write(`${initLine.slice(12)}\r\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "shutdown" })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "after-shutdown" })}\n`);
    stdin.end();

    const exitCode = await serverPromise;
    expect(exitCode).toBe(0);
    expect(errData).toBe("");

    const lines = outData.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          agavVersion: "0.3.0-test",
          platform: "linux",
          capabilities: {},
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        result: null,
      },
    ]);
  });

  it("exits cleanly on EOF with a trailing line without newline", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    let outData = "";
    stdout.on("data", (chunk) => {
      outData += chunk.toString("utf8");
    });

    const serverPromise = runStdioServer({
      stdin,
      stdout,
      stderr,
      dispatcher: createAppServerDispatcher(TEST_INFO),
    });

    stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));

    expect(await serverPromise).toBe(0);
    expect(JSON.parse(outData.trim())).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agavVersion: "0.3.0-test",
        platform: "linux",
        capabilities: {},
      },
    });
  });

  it("exits 0 on EPIPE without writing to stderr", async () => {
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    let errData = "";
    stderr.on("data", (chunk) => {
      errData += chunk.toString("utf8");
    });
    const stdout = new Writable({
      write(_chunk, _enc, cb) {
        cb(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
      },
    });

    const serverPromise = runStdioServer({
      stdin,
      stdout,
      stderr,
      dispatcher: createAppServerDispatcher(TEST_INFO),
    });

    stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    expect(await serverPromise).toBe(0);
    expect(errData).toBe("");
  });

  it("exits 1 and logs to stderr on non-EPIPE stdout write failures", async () => {
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    let errData = "";
    stderr.on("data", (chunk) => {
      errData += chunk.toString("utf8");
    });
    const stdout = new Writable({
      write(_chunk, _enc, cb) {
        cb(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
      },
    });

    const serverPromise = runStdioServer({
      stdin,
      stdout,
      stderr,
      dispatcher: createAppServerDispatcher(TEST_INFO),
    });

    stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    expect(await serverPromise).toBe(1);
    expect(errData).toContain("Error writing stdout: disk full");
  });
});
