import type { AgentEvent } from "../agent/loop.js";
import type { AgavRunUsage } from "./trajectory.js";

export const STREAM_JSON_VERSION = 1 as const;

export const OUTPUT_FORMATS = ["text", "json", "stream-json"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export const INPUT_FORMATS = ["text", "stream-json"] as const;
export type InputFormat = (typeof INPUT_FORMATS)[number];

export interface SerializedError {
  message: string;
  reason?: string;
}

type SerializedAgentEvent = Exclude<AgentEvent, { type: "error" }> | {
  type: "error";
  error: SerializedError;
};

export type StreamOutputEvent =
  | ({ v: typeof STREAM_JSON_VERSION } & SerializedAgentEvent)
  | { v: typeof STREAM_JSON_VERSION; type: "message"; role: "user"; text: string }
  | { v: typeof STREAM_JSON_VERSION; type: "command"; command: string; status: "ok" }
  | StreamResultEvent;

export interface StreamResultEvent {
  v: typeof STREAM_JSON_VERSION;
  type: "result";
  status: "success" | "error";
  text: string;
  usage: AgavRunUsage;
  durationMs: number;
  error?: SerializedError;
  structuredOutput?: unknown;
}

export type StreamInputEvent =
  | { type: "message"; text: string }
  | { type: "command"; command: string; args?: string }
  | { type: "control"; action: "abort" | "shutdown" };

const CONTROL_ACTIONS = new Set(["abort", "shutdown"]);

export function isOutputFormat(value: string): value is OutputFormat {
  return (OUTPUT_FORMATS as readonly string[]).includes(value);
}

export function isInputFormat(value: string): value is InputFormat {
  return (INPUT_FORMATS as readonly string[]).includes(value);
}

export function serializeError(error: unknown, reason?: string): SerializedError {
  const message = error instanceof Error ? error.message : String(error);
  return reason ? { message, reason } : { message };
}

export function formatJsonLine(event: StreamOutputEvent): string {
  return `${JSON.stringify(event)}\n`;
}

export function createUserMessageEvent(text: string): StreamOutputEvent {
  return { v: STREAM_JSON_VERSION, type: "message", role: "user", text };
}

export function createErrorEvent(error: unknown, reason?: string): StreamOutputEvent {
  return { v: STREAM_JSON_VERSION, type: "error", error: serializeError(error, reason) };
}

export function createCommandEvent(command: string): StreamOutputEvent {
  return { v: STREAM_JSON_VERSION, type: "command", command, status: "ok" };
}

export function createResultEvent(input: {
  status: "success" | "error";
  text: string;
  usage: AgavRunUsage;
  durationMs: number;
  error?: SerializedError;
  structuredOutput?: unknown;
}): StreamResultEvent {
  const out: StreamResultEvent = {
    v: STREAM_JSON_VERSION,
    type: "result",
    status: input.status,
    text: input.text,
    usage: { ...input.usage },
    durationMs: input.durationMs,
  };
  if (input.error) out.error = input.error;
  if (input.structuredOutput !== undefined) out.structuredOutput = input.structuredOutput;
  return out;
}

/** Serialize an AgentEvent with v: 1 and explicit Error fields. */
export function mapAgentEvent(event: AgentEvent): StreamOutputEvent {
  if (event.type === "error") {
    return { v: STREAM_JSON_VERSION, type: "error", error: serializeError(event.error, event.reason) };
  }
  return { v: STREAM_JSON_VERSION, ...event };
}

export function parseStreamInputLine(line: string):
  | { ok: true; event: StreamInputEvent }
  | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (err) {
    return { ok: false, error: `Invalid JSON input: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "Input event must be a JSON object." };
  }

  const obj = raw as Record<string, unknown>;
  if (obj.type === "message") {
    if (typeof obj.text !== "string") {
      return { ok: false, error: 'Input "message" event requires a string "text" field.' };
    }
    return { ok: true, event: { type: "message", text: obj.text } };
  }

  if (obj.type === "command") {
    if (typeof obj.command !== "string" || !obj.command.trim()) {
      return { ok: false, error: 'Input "command" event requires a non-empty string "command" field.' };
    }
    if (obj.args !== undefined && typeof obj.args !== "string") {
      return { ok: false, error: 'Input "command" field "args" must be a string.' };
    }
    return {
      ok: true,
      event: obj.args !== undefined
        ? { type: "command", command: obj.command.trim(), args: obj.args }
        : { type: "command", command: obj.command.trim() },
    };
  }

  if (obj.type === "control") {
    if (typeof obj.action !== "string" || !CONTROL_ACTIONS.has(obj.action)) {
      return { ok: false, error: 'Input "control" event requires "action" to be "abort" or "shutdown".' };
    }
    return { ok: true, event: { type: "control", action: obj.action as "abort" | "shutdown" } };
  }

  return { ok: false, error: `Unknown input event type: ${JSON.stringify(obj.type)}.` };
}
