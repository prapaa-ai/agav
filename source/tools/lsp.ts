import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ToolDefinition, ToolResult } from "./types.js";

interface LSPServer {
  process: ChildProcess;
  nextId: number;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  // Open diagnostics waits, keyed by document URI.
  diagnostics: Map<string, DiagnosticsWait>;
  failure?: Error;
  fail: (error: Error) => void;
}

const servers = new Map<string, LSPServer>();

const LANG_SERVERS: Record<string, { cmd: string; args: string[] }> = {
  typescript: { cmd: "typescript-language-server", args: ["--stdio"] },
  javascript: { cmd: "typescript-language-server", args: ["--stdio"] },
  python: { cmd: "pylsp", args: [] },
  rust: { cmd: "rust-analyzer", args: [] },
  go: { cmd: "gopls", args: ["serve"] },
};

/** Map a file extension to the language server key used by the tool registry. */
function extToLang(path: string): string | null {
  if (path.endsWith(".ts") || path.endsWith(".tsx")) return "typescript";
  if (path.endsWith(".js") || path.endsWith(".jsx")) return "javascript";
  if (path.endsWith(".py")) return "python";
  if (path.endsWith(".rs")) return "rust";
  if (path.endsWith(".go")) return "go";
  return null;
}

/** Reuse a running language server per language, spawning one lazily on first use. */
function getOrStartServer(lang: string): LSPServer | null {
  if (servers.has(lang)) return servers.get(lang)!;

  const config = LANG_SERVERS[lang];
  if (!config) return null;

  try {
    const proc = spawn(config.cmd, config.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: process.cwd(),
    });

    let exited = false;
    let disposed = false;
    let finished = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let drainage: ReturnType<typeof setTimeout> | undefined;
    const unavailable = (error: Error) => {
      server.failure ??= error;
      // A late event from this process must not evict its replacement.
      if (servers.get(lang) === server) servers.delete(lang);
    };
    const rejectPending = () => {
      for (const p of server.pending.values()) p.reject(server.failure!);
      for (const wait of server.diagnostics.values()) wait.fail(server.failure!);
    };
    // Failed spawn can leave a handle without a PID; never signal it.
    const hasPid = () => typeof proc.pid === "number" && Number.isInteger(proc.pid) && proc.pid > 0;
    const kill = (signal: NodeJS.Signals) => {
      if (!hasPid()) return;
      try { proc.kill(signal); } catch {}
    };
    const destroyStreams = () => {
      proc.stdout?.off("data", onData);
      buffer = Buffer.alloc(0);
      proc.stdin?.destroy();
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      unavailable(new Error(`LSP server ${lang} closed`));
      rejectPending();
      clearTimeout(escalation);
      clearTimeout(drainage);
      destroyStreams();
      proc.off("exit", onExit);
      proc.off("close", finish);
      proc.stdout?.off("end", onEnd);
      // Destroy/write callbacks can still emit errors after cleanup. Replace
      // lifecycle handlers with inert guards, not unhandled 'error' events.
      const ignoreError = () => {};
      for (const emitter of [proc, proc.stdin, proc.stdout, proc.stderr]) {
        emitter?.off("error", server.fail);
        emitter?.on("error", ignoreError);
      }
      // A failed kill must not keep the host alive after the bounded shutdown.
      proc.unref?.();
    };
    const server: LSPServer = {
      process: proc, nextId: 1, pending: new Map(), diagnostics: new Map(),
      fail(error) {
        // Exit is not a transport failure: stdout may still contain responses.
        if (disposed || finished || exited) return;
        disposed = true;
        unavailable(error);
        rejectPending();
        destroyStreams();
        if (hasPid()) escalation = setTimeout(() => { if (!exited) kill("SIGKILL"); }, 150);
        drainage = setTimeout(finish, 300);
        kill("SIGTERM");
      },
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited || finished) return;
      exited = true;
      unavailable(new Error(`LSP server ${lang} exited (code=${code ?? "null"}, signal=${signal ?? "null"})`));
      clearTimeout(escalation);
      // Node 'exit' can precede buffered stdout. Settle only after drainage,
      // bounding inherited/open pipes with the same grace period as shell tools.
      drainage ??= setTimeout(finish, 300);
      if (proc.stdout?.readableEnded) rejectPending();
    };
    const onEnd = () => {
      if (exited) rejectPending();
      else server.fail(new Error(`LSP server ${lang} stdout ended`));
    };

    let buffer: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const header = buffer.subarray(0, headerEnd).toString("ascii");
        const lenMatch = header.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) { buffer = buffer.subarray(headerEnd + 4); continue; }
        const len = parseInt(lenMatch[1]!, 10);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + len) break;
        const body = buffer.subarray(bodyStart, bodyStart + len).toString("utf8");
        buffer = buffer.subarray(bodyStart + len);
        try {
          const msg = JSON.parse(body);
          if (msg.id != null && server.pending.has(msg.id)) {
            const p = server.pending.get(msg.id)!;
            if (msg.error) p.reject(new Error(msg.error.message));
            else p.resolve(msg.result);
          } else if (msg.id == null && msg.method === "textDocument/publishDiagnostics") {
            const diagnostics = Array.isArray(msg.params?.diagnostics) ? msg.params.diagnostics : [];
            server.diagnostics.get(String(msg.params?.uri))?.publish(diagnostics);
          }
        } catch {}
      }
    };

    proc.stdout!.on("data", onData);
    proc.stdout!.on("end", onEnd);
    proc.on("exit", onExit);
    proc.on("close", finish);
    // Streams can emit 'error' as well as reporting write callback errors.
    for (const emitter of [proc, proc.stdin, proc.stdout, proc.stderr]) {
      emitter?.on("error", server.fail);
    }

    servers.set(lang, server);

    // Initialize
    sendRequest(server, "initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(process.cwd()).href,
      // Servers only send publishDiagnostics to clients that declare support for it,
      // and only return nested DocumentSymbol trees (vs flat SymbolInformation) when asked.
      capabilities: {
        textDocument: {
          publishDiagnostics: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
        },
      },
    }).catch(() => {});

    return server;
  } catch {
    return null;
  }
}

const DIAGNOSTICS_WAIT_MS = 5000;
// Quiet period after the latest publish: servers may publish syntax errors first, then semantic ones.
const DIAGNOSTICS_SETTLE_MS = 500;
const MAX_DIAGNOSTICS = 100;
const MAX_MESSAGE_CHARS = 500;
const MAX_SYMBOL_CHARS = 12_000;
const SYMBOL_KINDS: Record<number, string> = {
  1: "file", 2: "module", 3: "namespace", 4: "package", 5: "class", 6: "method", 7: "property",
  8: "field", 9: "constructor", 10: "enum", 11: "interface", 12: "function", 13: "variable",
  14: "constant", 15: "string", 16: "number", 17: "boolean", 18: "array", 19: "object",
  20: "key", 21: "null", 22: "enum-member", 23: "struct", 24: "event", 25: "operator",
  26: "type-parameter",
};
const SEVERITY_NAMES = ["error", "warning", "info", "hint"];

interface LSPPosition { line: number; character: number }
interface LSPDiagnostic {
  range?: { start: LSPPosition; end: LSPPosition };
  severity?: number;
  message?: unknown;
}
interface DiagnosticsWait {
  publish: (diagnostics: LSPDiagnostic[]) => void;
  fail: (error: Error) => void;
}

/** Send a JSON-RPC notification (no response expected). */
function sendNotification(server: LSPServer, method: string, params: unknown): void {
  if (server.failure || !server.process.stdin?.writable) return;
  const body = JSON.stringify({ jsonrpc: "2.0", method, params });
  server.process.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, error => {
    if (error) server.fail(error);
  });
}

/**
 * Open the document with its current text, collect publishDiagnostics for it
 * until the server has been quiet for DIAGNOSTICS_SETTLE_MS, then close it again.
 * Resolves with the latest set. Rejects if nothing arrives within DIAGNOSTICS_WAIT_MS.
 * Never writes to disk.
 */
async function queryDiagnostics(server: LSPServer, lang: string, uri: string, text: string): Promise<LSPDiagnostic[]> {
  if (server.failure) throw server.failure;
  if (!server.process.stdin?.writable) {
    server.fail(new Error("LSP server is not running"));
    throw server.failure;
  }
  if (server.diagnostics.has(uri)) throw new Error("Diagnostics already in progress for this file");
  try {
    return await new Promise<LSPDiagnostic[]>((resolve, reject) => {
      let latest: LSPDiagnostic[] | undefined;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      let cap: ReturnType<typeof setTimeout> | undefined;
      const wait: DiagnosticsWait = {
        publish: diagnostics => {
          latest = diagnostics;
          clearTimeout(quiet);
          quiet = setTimeout(() => done(), DIAGNOSTICS_SETTLE_MS);
        },
        fail: error => done(error),
      };
      const done = (error?: Error) => {
        if (server.diagnostics.get(uri) !== wait) return;
        server.diagnostics.delete(uri);
        clearTimeout(quiet);
        clearTimeout(cap);
        if (error) reject(error);
        else if (latest) resolve(latest);
        else reject(new Error(`Timed out after ${DIAGNOSTICS_WAIT_MS}ms waiting for diagnostics from the language server`));
      };
      cap = setTimeout(() => done(), DIAGNOSTICS_WAIT_MS);
      server.diagnostics.set(uri, wait);
      sendNotification(server, "textDocument/didOpen", {
        textDocument: { uri, languageId: lang, version: 1, text },
      });
    });
  } finally {
    sendNotification(server, "textDocument/didClose", { textDocument: { uri } });
  }
}

function formatPosition(position: LSPPosition | undefined): string {
  return `${Number(position?.line ?? 0) + 1}:${Number(position?.character ?? 0) + 1}`;
}

/** One-based, bounded rendering of diagnostics for the model. */
function formatDiagnostics(path: string, diagnostics: LSPDiagnostic[]): string {
  if (diagnostics.length === 0) return `No diagnostics reported for ${path}.`;
  const lines = diagnostics.slice(0, MAX_DIAGNOSTICS).map(diagnostic => {
    const severity = SEVERITY_NAMES[(diagnostic.severity ?? 0) - 1] ?? "diagnostic";
    const range = diagnostic.range
      ? `${formatPosition(diagnostic.range.start)}-${formatPosition(diagnostic.range.end)}`
      : "unknown range";
    const raw = String(diagnostic.message ?? "");
    const message = raw.length > MAX_MESSAGE_CHARS ? `${raw.slice(0, MAX_MESSAGE_CHARS)}…` : raw;
    return `${severity} ${range}: ${message}`;
  });
  if (diagnostics.length > MAX_DIAGNOSTICS) {
    lines.push(`... ${diagnostics.length - MAX_DIAGNOSTICS} more diagnostics omitted`);
  }
  return [`${diagnostics.length} diagnostic(s) in ${path}:`, ...lines].join("\n");
}

/** Compact, nested rendering of DocumentSymbol or SymbolInformation results. */
function formatSymbols(result: unknown): string[] {
  if (!Array.isArray(result)) return [];
  const lines: string[] = [];
  const walk = (nodes: unknown[], depth: number) => {
    for (const raw of nodes) {
      if (!raw || typeof raw !== "object") continue;
      const node = raw as {
        name?: unknown;
        kind?: unknown;
        range?: { start?: LSPPosition; end?: LSPPosition };
        location?: { range?: { start?: LSPPosition; end?: LSPPosition } };
        containerName?: unknown;
        children?: unknown;
      };
      const name = typeof node.name === "string" && node.name.trim() ? node.name : "(unnamed)";
      const kind = SYMBOL_KINDS[Number(node.kind)] ?? `kind-${String(node.kind ?? "unknown")}`;
      const range = node.range ?? node.location?.range;
      const span = range ? ` [${formatPosition(range.start)}-${formatPosition(range.end)}]` : "";
      // Flat SymbolInformation carries its parent only as containerName.
      const container = typeof node.containerName === "string" && node.containerName.trim()
        ? ` in ${node.containerName}`
        : "";
      lines.push(`${"  ".repeat(depth)}${name} (${kind})${container}${span}`);
      if (Array.isArray(node.children)) walk(node.children, depth + 1);
    }
  };
  walk(result, 0);
  return lines;
}

/** Send a JSON-RPC request and resolve when the matching response id arrives. */
function sendRequest(server: LSPServer, method: string, params: unknown): Promise<unknown> {
  if (server.failure) return Promise.reject(server.failure);
  if (!server.process.stdin?.writable) {
    server.fail(new Error("LSP server is not running"));
    return Promise.reject(server.failure);
  }
  return new Promise((resolve, reject) => {
    const id = server.nextId++;
    const cleanup = () => {
      if (!server.pending.has(id)) return false;
      clearTimeout(timer);
      server.pending.delete(id);
      return true;
    };
    const fail = (error: Error) => { if (cleanup()) reject(error); };
    const timer = setTimeout(() => fail(new Error("LSP request timed out")), 10000);
    server.pending.set(id, {
      resolve: value => { if (cleanup()) resolve(value); },
      reject: fail,
    });
    try {
      const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      const msg = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      server.process.stdin!.write(msg, error => {
        if (error && server.pending.has(id)) server.fail(error);
      });
    } catch (error) {
      server.fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export const lspTool: ToolDefinition = {
  schema: {
    name: "lsp_query",
    description:
      "Query a language server for code intelligence. Supports: diagnostics, definition, references, hover, document_symbols. " +
      "Auto-detects language server based on file extension.",
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["diagnostics", "definition", "references", "hover", "document_symbols"],
          description: "The LSP operation to perform",
        },
        path: {
          type: "string",
          description: "File path to query",
        },
        line: {
          type: "number",
          description: "Line number (0-based)",
        },
        character: {
          type: "number",
          description: "Character offset (0-based)",
        },
      },
      required: ["operation", "path"],
    },
  },

  async execute(input): Promise<ToolResult> {
    const operation = String(input.operation);
    const filePath = resolve(String(input.path));
    const line = Number(input.line ?? 0);
    const character = Number(input.character ?? 0);

    const lang = extToLang(filePath);
    if (!lang) {
      return { output: `No language server configured for ${filePath}`, isError: true };
    }

    const server = getOrStartServer(lang);
    if (!server) {
      return { output: `Language server for ${lang} not found. Install it first.`, isError: true };
    }

    const uri = pathToFileURL(filePath).href;
    const position = { line, character };

    try {
      let result: unknown;

      switch (operation) {
        case "diagnostics": {
          const text = await readFile(filePath, "utf8");
          const diagnostics = await queryDiagnostics(server, lang, uri, text);
          return { output: formatDiagnostics(filePath, diagnostics), isError: false };
        }

        case "definition":
          result = await sendRequest(server, "textDocument/definition", {
            textDocument: { uri },
            position,
          });
          return { output: JSON.stringify(result), isError: false };

        case "references":
          result = await sendRequest(server, "textDocument/references", {
            textDocument: { uri },
            position,
            context: { includeDeclaration: true },
          });
          return { output: JSON.stringify(result), isError: false };

        case "document_symbols": {
          const text = await readFile(filePath, "utf8");
          sendNotification(server, "textDocument/didOpen", {
            textDocument: { uri, languageId: lang, version: 1, text },
          });
          try {
            result = await sendRequest(server, "textDocument/documentSymbol", {
              textDocument: { uri },
            });
          } finally {
            sendNotification(server, "textDocument/didClose", { textDocument: { uri } });
          }
          const lines = formatSymbols(result);
          if (lines.length === 0) return { output: "No symbols found.", isError: false };
          const output = lines.join("\n");
          if (output.length <= MAX_SYMBOL_CHARS) return { output, isError: false };
          // Cut on a line boundary so no symbol entry is half-rendered.
          const cut = output.lastIndexOf("\n", MAX_SYMBOL_CHARS);
          const kept = output.slice(0, cut > 0 ? cut : MAX_SYMBOL_CHARS);
          const omitted = lines.length - kept.split("\n").length;
          return { output: `${kept}\n... (truncated, ${omitted} more symbols)`, isError: false };
        }

        case "hover":
          result = await sendRequest(server, "textDocument/hover", {
            textDocument: { uri },
            position,
          });
          if (result && typeof result === "object" && "contents" in result) {
            const contents = (result as any).contents;
            const text = typeof contents === "string"
              ? contents
              : contents?.value ?? JSON.stringify(contents);
            return { output: text, isError: false };
          }
          return { output: "No hover information.", isError: false };

        default:
          return { output: `Unknown operation: ${operation}`, isError: true };
      }
    } catch (err) {
      return {
        output: err instanceof Error ? err.message : String(err),
        isError: true,
      };
    }
  },
};
