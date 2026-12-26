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

function writeLine(stream: NodeJS.WritableStream, response: JsonRpcResponse): Promise<boolean> {
  const line = `${JSON.stringify(response)}\n`;
  return new Promise((resolve) => {
    const onError = () => {
      stream.removeListener("error", onError);
      resolve(false);
    };
    stream.once("error", onError);
    try {
      stream.write(line, "utf8", (err) => {
        stream.removeListener("error", onError);
        resolve(!err);
      });
    } catch {
      stream.removeListener("error", onError);
      resolve(false);
    }
  });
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

  const processLine = async (rawLine: string): Promise<boolean> => {
    if (exiting) return true;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const { response, shouldExit } = dispatcher.handleLine(line);
    if (response) {
      const ok = await writeLine(stdout, response);
      if (!ok) {
        exiting = true;
        return true;
      }
    }
    if (shouldExit) {
      exiting = true;
      return true;
    }
    return false;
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
          if (await processLine(line)) {
            finish(0);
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
          if (await processLine(line)) {
            finish(0);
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
