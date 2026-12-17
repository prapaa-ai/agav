import { StringDecoder } from "node:string_decoder";
import { resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { sanitizePreviewText } from "../utils/session-preview.js";
import { tempOutputManager, type TemporaryOutput } from "../utils/temp-output.js";
import type { ToolDefinition, ToolResult } from "./types.js";
import {
  runInSandbox,
  detectSandboxBackend,
  getAvailableSandboxOverrides,
  getSandboxNetwork,
  isDestructiveCommand,
  isSandboxRequired,
  requireSandbox,
  type SandboxBackend,
} from "../utils/sandbox.js";

const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMEOUT = 120_000;
const MAX_OUTPUT = 40_000;
const PREVIEW_HALF = 19_000;
const MAX_LOG_BYTES = 16 * 1024 * 1024;
const MAX_LIVE_LINE_BUFFER = 4096;

/** Strip ANSI escape sequences and control characters for single-line live display. */
export function sanitizeLiveOutputLine(raw: string): string {
  // Drop an incomplete trailing ESC sequence first so partial CSI bytes aren't
  // half-consumed by stripVTControlCharacters.
  const withoutTrailingPartialEsc = raw.replace(
    /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|[ -/]*)?$/,
    "",
  );
  return sanitizePreviewText(stripVTControlCharacters(withoutTrailingPartialEsc));
}

function utf8Prefix(buffer: Buffer, bytes: number): string {
  // Streaming decode omits an incomplete final codepoint rather than replacing it.
  return new TextDecoder().decode(buffer.subarray(0, bytes), { stream: true });
}

function utf8Tail(buffer: Buffer, bytes: number): string {
  let start = Math.max(0, buffer.length - bytes);
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString("utf8");
}

class ShellOutput {
  private total = 0;
  private small: Buffer[] = [];
  private stdout: Buffer[] = [];
  private stderr: Buffer[] = [];
  private first = Buffer.alloc(0);
  private last = Buffer.alloc(0);
  private log?: TemporaryOutput;
  private unavailable = false;
  private failure = "could not save";
  private decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  private lineBuffers = { stdout: "", stderr: "" };
  private lastEmittedLine = "";
  private liveEnabled = true;

  constructor(private readonly onLine?: (line: string) => void) {}

  stopLive(): void {
    this.liveEnabled = false;
  }

  private emitLiveLine(text: string, stream: "stdout" | "stderr"): void {
    if (!this.onLine || !this.liveEnabled) return;
    const prevBuffer = this.lineBuffers[stream];

    let foundBreak = false;
    let tailStart = 0;
    for (let i = text.length - 1; i >= 0; i--) {
      const code = text.charCodeAt(i);
      if (code === 10 || code === 13) {
        tailStart = i + 1;
        foundBreak = true;
        break;
      }
    }

    if (!foundBreak) {
      if (prevBuffer.length >= MAX_LIVE_LINE_BUFFER) return;
      const room = MAX_LIVE_LINE_BUFFER - prevBuffer.length;
      const nextBuffer = prevBuffer + (text.length > room ? text.slice(0, room) : text);
      this.lineBuffers[stream] = nextBuffer;
      const cleaned = sanitizeLiveOutputLine(nextBuffer);
      if (cleaned && cleaned !== this.lastEmittedLine) {
        this.lastEmittedLine = cleaned;
        this.onLine(cleaned);
      }
      return;
    }

    const rawTail = text.slice(tailStart, tailStart + MAX_LIVE_LINE_BUFFER);
    this.lineBuffers[stream] = rawTail;

    let end = text.length;
    while (true) {
      let start = end;
      while (start > 0) {
        const code = text.charCodeAt(start - 1);
        if (code === 10 || code === 13) break;
        start--;
      }
      const sliceEnd = Math.min(end, start + MAX_LIVE_LINE_BUFFER);
      const segment = text.slice(start, sliceEnd);
      const rawSegment = start === 0
        ? (prevBuffer.length >= MAX_LIVE_LINE_BUFFER
          ? prevBuffer
          : prevBuffer + segment.slice(0, MAX_LIVE_LINE_BUFFER - prevBuffer.length))
        : segment;
      const cleaned = sanitizeLiveOutputLine(rawSegment);
      if (cleaned) {
        if (cleaned !== this.lastEmittedLine) {
          this.lastEmittedLine = cleaned;
          this.onLine(cleaned);
        }
        break;
      }
      if (start === 0) break;
      end = start - 1;
    }
  }

  private discardLog(error?: unknown): void {
    this.unavailable = true;
    if (error instanceof Error && error.message.includes("quota")) this.failure = "retention quota reached";
    this.log?.discard();
    this.log = undefined;
  }

  private spill(): void {
    try {
      if (!this.log && !this.unavailable) {
        this.log = tempOutputManager.create(MAX_LOG_BYTES);
        for (const previous of this.small) this.log.write(previous);
      }
    } catch (error) {
      this.discardLog(error);
    }
    this.small = [];
    this.stdout = [];
    this.stderr = [];
  }

  capture = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
    this.captureDecoded(this.decoders[stream].write(chunk), stream);
  };

  private captureDecoded(text: string, stream: "stdout" | "stderr"): void {
    if (!text) return;
    this.emitLiveLine(text, stream);
    const chunk = Buffer.from(text, "utf8");
    this.total += chunk.length;
    if (this.first.length < PREVIEW_HALF) {
      this.first = Buffer.concat([this.first, chunk.subarray(0, PREVIEW_HALF - this.first.length)]);
    }
    this.last = Buffer.from(chunk.length >= PREVIEW_HALF
      ? chunk.subarray(chunk.length - PREVIEW_HALF)
      : Buffer.concat([this.last, chunk]).subarray(-PREVIEW_HALF));

    if (this.total <= MAX_OUTPUT) {
      // Copy so a short view cannot retain a large backing buffer.
      const copy = Buffer.from(chunk);
      this.small.push(copy);
      (stream === "stdout" ? this.stdout : this.stderr).push(copy);
      return;
    }

    this.spill();
    try {
      this.log?.write(chunk);
    } catch {
      // Saving logs must never change command execution or trigger a retry.
      this.discardLog();
    }
  }

  finish(error: Error | null): string {
    this.captureDecoded(this.decoders.stdout.end(), "stdout");
    this.captureDecoded(this.decoders.stderr.end(), "stderr");
    const status = error
      ? `\nCommand failed: ${utf8Prefix(Buffer.from(error.message), 1_000)}`
      : "";
    if (this.total <= MAX_OUTPUT) {
      const stdout = Buffer.concat(this.stdout).toString("utf8");
      const stderr = Buffer.concat(this.stderr).toString("utf8");
      const output = stdout + (stdout && stderr ? "\n" : "") + stderr;
      const result = output ? output + status : status.trimStart() || "Command completed with no output.";
      if (Buffer.byteLength(result) <= MAX_OUTPUT) return result;
      // Formatting can cross the cap even when raw output did not. Persist the
      // chronological capture before switching to the same head/tail preview.
      this.spill();
    }
    let path: string | undefined;
    const partial = this.log?.partial;
    if (this.log) {
      try { path = this.log.publish(); }
      catch (error) { this.discardLog(error); }
    }
    const retrieval = path
      ? (partial
        ? `\nWarning: partial output capture (16 MiB log limit reached); the log is not complete.\nPartial output saved to: ${path}`
        : `\nFull output saved to: ${path}`) + `\nUse read_file with path and line ranges, or grep_search with path and a pattern, to retrieve more.`
      : `\nWarning: full output log unavailable (${this.failure}); omitted content is unavailable; only the bounded preview is retained.`;
    const marker = `\n...(${this.total} bytes total; middle omitted)...\n`;
    const suffix = retrieval + status;
    const budget = Math.max(0, MAX_OUTPUT - Buffer.byteLength(marker + suffix));
    const half = Math.min(PREVIEW_HALF, Math.floor(budget / 2));
    return utf8Prefix(this.first, half) + marker + utf8Tail(this.last, half) + suffix;
  }
}

const CWD_DESCRIPTION_BASE = "Optional working directory for the command. Relative paths resolve against the current working directory. Must be an existing directory. Omit to run in the current working directory. This only sets where the command starts";
const SANDBOXED_CWD_NOTE = ": writes remain limited to the current workspace, and a directory outside it is never covered by an allow rule.";
const UNSANDBOXED_CWD_NOTE = ". No sandbox is active, so the command can write wherever it runs; a directory outside the workspace is never covered by an allow rule.";

export const shellTool: ToolDefinition = {
  schema: {
    name: "run_command",
    description:
      "Execute a shell command and return its stdout and stderr. Defaults to a 30 second timeout; timeout_ms can extend it to 120 seconds for long-running commands. " +
      "Uses the available OS-level sandbox by default (unsandboxed if unavailable); writes stay limited to the workspace even when cwd is set. " +
      "Docker sandbox available as an override. Unsandboxed overrides require user-enabled AGAV_NO_SANDBOX=1.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The shell command to execute",
        },
        timeout_ms: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TIMEOUT,
          default: DEFAULT_TIMEOUT,
          description: "Command timeout in milliseconds. Omit for 30000; use a longer timeout for builds or dependency installation (maximum 120000).",
        },
        cwd: {
          type: "string",
          description: CWD_DESCRIPTION_BASE + SANDBOXED_CWD_NOTE,
        },
        sandbox: {
          type: "string",
          enum: ["seatbelt", "bubblewrap", "docker", "windows", "none"],
          description: "Sandbox backend override. Omit for auto-detection. 'none' requires the user to start Agav with AGAV_NO_SANDBOX=1; tool confirmation does not enable bypass.",
        },
      },
      required: ["command"],
    },
  },

  async execute(input, context): Promise<ToolResult> {
    const timeout = input.timeout_ms === undefined ? DEFAULT_TIMEOUT : input.timeout_ms;
    if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT) {
      return { output: "Invalid timeout_ms: expected an integer between 1 and 120000 milliseconds.", isError: true };
    }
    const command = String(input.command);
    // Pass through to the shared runtime validator, including malformed values.
    const forceBackend = input.sandbox as SandboxBackend | undefined;

    // The sandbox's writable root is always the workspace; a requested cwd only
    // sets where the command starts (`workdir`).
    const workspace = process.cwd();
    let workdir = workspace;
    if (input.cwd !== undefined) {
      if (typeof input.cwd !== "string" || input.cwd.length === 0) {
        return { output: "Invalid cwd: expected a non-empty directory path.", isError: true };
      }
      const requested = resolve(workspace, input.cwd);
      const info = await stat(requested).catch(() => null);
      if (!info) {
        return { output: `Invalid cwd: directory does not exist: ${requested}`, isError: true };
      }
      if (!info.isDirectory()) {
        return { output: `Invalid cwd: not a directory: ${requested}`, isError: true };
      }
      workdir = await realpath(requested);
    }

    if (isDestructiveCommand(command)) {
      return {
        output: `Blocked: "${command}" matches a destructive command pattern. This command requires explicit user confirmation and cannot be auto-approved.`,
        isError: true,
      };
    }

    if (isSandboxRequired()) {
      // Enforce against the effective backend (honours the override) before executing.
      try {
        requireSandbox(forceBackend ?? detectSandboxBackend());
      } catch (cause) {
        return { output: `Command refused: ${cause instanceof Error ? cause.message : String(cause)}`, isError: true };
      }
    }

    const capture = new ShellOutput(context?.onOutput);
    let error: Error | null = null;
    try {
      const result = await runInSandbox({
        command,
        cwd: workspace,
        workdir,
        timeout,
        maxBuffer: MAX_OUTPUT * 2,
        forceBackend,
        onOutput: capture.capture,
        signal: context?.signal,
      });
      capture.stopLive();
      error = result.error;
      if (result.backend !== detectSandboxBackend()) {
        capture.capture(Buffer.from(`\nShell execution backend: ${result.backend === "none" ? "none (unsandboxed)" : result.backend}\n`), "stderr");
      }
    } catch (cause) {
      error = cause instanceof Error ? cause : new Error(String(cause));
    }
    return { output: capture.finish(error), isError: !!error };
  },
};

/** Snapshot model-visible capabilities without changing execution policy. */
export function createShellTool(): ToolDefinition {
  const overrides = getAvailableSandboxOverrides();
  const schema = structuredClone(shellTool.schema);
  const properties = schema.inputSchema.properties as Record<string, Record<string, unknown>>;
  if (overrides.length > 0) {
    properties.sandbox!.enum = overrides;
    properties.sandbox!.description = "Optional installed backend override. Omit sandbox to use the default backend.";
  } else {
    delete properties.sandbox;
  }
  const backend = detectSandboxBackend();
  properties.cwd!.description = CWD_DESCRIPTION_BASE
    + (backend === "none" ? UNSANDBOXED_CWD_NOTE : SANDBOXED_CWD_NOTE);
  schema.description = "Execute a shell command and return its stdout and stderr. Defaults to a 30 second timeout; timeout_ms can extend it to 120 seconds for long-running commands. "
    + `Omit sandbox to use the default backend: ${backend}${backend === "none" ? " (unsandboxed fallback)" : ""}. `
    + (overrides.includes("none")
      ? "Explicit unsandboxed overrides are enabled by the user."
      : "Do not request sandbox: none; explicit bypass is not authorized.")
    + ((backend === "seatbelt" || backend === "bubblewrap") && getSandboxNetwork() === "deny"
      ? (backend === "bubblewrap"
        ? " Direct off-host networking is blocked. Linux uses a fresh network namespace: only loopback services started within the same invocation are reachable, not host services or other invocations. Reachable Unix sockets remain trusted channels and may expose local relays. Commands needing host networking require the user to allow it."
        : " Direct off-host networking is blocked. macOS host-local TCP/IP and Unix sockets remain allowed as trusted channels; local relays may forward traffic, so this is not an absolute egress guarantee. Commands needing direct internet access require the user to allow networking.")
      : "")
    + (backend === "windows"
      ? " The Windows sandbox confines file writes to the workspace and a sandbox temp directory (TEMP/TMP); it does not confine reads or networking"
        + (getSandboxNetwork() === "deny" ? ", so commands are refused while the user's network policy is deny." : ".")
      : "")
    + (overrides.includes("docker") ? " Docker overrides require a running Docker daemon." : "");
  return { ...shellTool, schema };
}

export function isSandboxAvailable(): boolean {
  return detectSandboxBackend() !== "none";
}

export { getSandboxName, detectSandboxBackend } from "../utils/sandbox.js";
