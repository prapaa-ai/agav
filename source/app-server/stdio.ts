import { StringDecoder } from "node:string_decoder";
import { VERSION } from "../version.js";
import { createAppServerDispatcher, type AppServerDispatcher } from "./dispatcher.js";
import type { JsonRpcResponse } from "./protocol.js";

const APP_SERVER_USAGE = "Usage: agav app-server --stdio\n";

export interface ParseAppServerArgsResult {
  ok: boolean;
  error?: string;
}

export function parseAppServerArgs(args: string[]): ParseAppServerArgsResult {
  let stdio = false;
  for (const arg of args) {
    if (arg === "--stdio") {
      stdio = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option '${arg}'.` };
    } else {
      return { ok: false, error: `Unexpected argument '${arg}'.` };
    }
  }
  if (!stdio) {
    return { ok: false, error: "Missing required flag: --stdio." };
  }
  return { ok: true };
}

type WriteLineResult = { ok: true } | { ok: false; error: unknown };

function writeLine(stream: NodeJS.WritableStream, response: JsonRpcResponse): Promise<WriteLineResult> {
  const line = `${JSON.stringify(response)}\n`;
  return new Promise((resolve) => {
    let done = false;
    const settle = (result: WriteLineResult, keepErrorListener = false) => {
      if (done) return;
      done = true;
      if (!keepErrorListener) stream.removeListener("error", onError);
      resolve(result);
    };
    const onError = (err: Error) => {
      settle({ ok: false, error: err });
    };
    stream.once("error", onError);
    try {
      stream.write(line, "utf8", (err) => {
        // When write fails, Node emits the matching "error" event on the next tick;
        // keep the once-listener attached so it absorbs that event instead of crashing.
        settle(err ? { ok: false, error: err } : { ok: true }, Boolean(err));
      });
    } catch (err) {
      settle({ ok: false, error: err });
    }
  });
}

function isBrokenPipeError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === "EPIPE";
}

export interface StdioServerOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  dispatcher?: AppServerDispatcher;
}

export async function runStdioServer(options: StdioServerOptions = {}): Promise<number> {
  const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin;
  const stdout: NodeJS.WritableStream = options.stdout ?? process.stdout;
  const stderr: NodeJS.WritableStream = options.stderr ?? process.stderr;
  const dispatcher =
    options.dispatcher ??
    createAppServerDispatcher({
      agavVersion: VERSION,
      platform: process.platform,
    });

  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let exiting = false;

  const processLine = async (rawLine: string): Promise<number | null> => {
    if (exiting) return 0;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const { response, shouldExit } = dispatcher.handleLine(line);
    if (response) {
      const writeResult = await writeLine(stdout, response);
      if (!writeResult.ok) {
        exiting = true;
        if (isBrokenPipeError(writeResult.error)) return 0;
        const msg = writeResult.error instanceof Error ? writeResult.error.message : String(writeResult.error);
        stderr.write(`Error writing stdout: ${msg}\n`);
        return 1;
      }
    }
    if (shouldExit) {
      exiting = true;
      return 0;
    }
    return null;
  };

  return new Promise<number>((resolve) => {
    let settled = false;
    let queue: Promise<void> = Promise.resolve();

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.removeListener("error", onError);
      if ("pause" in stdin && typeof stdin.pause === "function") {
        stdin.pause();
      }
      resolve(code);
    };

    const enqueueLines = (lines: string[]) => {
      queue = queue.then(async () => {
        for (const line of lines) {
          const exitCode = await processLine(line);
          if (exitCode !== null) {
            finish(exitCode);
            return;
          }
        }
      });
    };

    const onData = (chunk: Buffer | string) => {
      if (exiting || settled) return;
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      if (parts.length > 0) {
        enqueueLines(parts);
      }
    };

    const onEnd = () => {
      if (exiting || settled) return;
      buffer += decoder.end();
      const tail = buffer ? [buffer] : [];
      buffer = "";
      queue = queue.then(async () => {
        for (const line of tail) {
          const exitCode = await processLine(line);
          if (exitCode !== null) {
            finish(exitCode);
            return;
          }
        }
        finish(0);
      });
    };

    const onError = (err: Error) => {
      stderr.write(`Error reading stdin: ${err.message}\n`);
      finish(1);
    };

    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    if ("resume" in stdin && typeof stdin.resume === "function") {
      stdin.resume();
    }
  });
}

export async function runAppServerCommand(args: string[]): Promise<number> {
  const parsed = parseAppServerArgs(args);
  if (!parsed.ok) {
    process.stderr.write(`Error: ${parsed.error}\n${APP_SERVER_USAGE}`);
    return 1;
  }
  return runStdioServer();
}
