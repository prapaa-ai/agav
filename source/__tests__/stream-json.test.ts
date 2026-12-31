import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgavConfig } from "../config/config.js";
import type { AgentEvent } from "../agent/loop.js";
import type { LLMProvider, StreamEvent } from "../providers/types.js";
import { parseArgs, runPipeMode } from "../main.js";
import {
  STREAM_JSON_VERSION,
  createResultEvent,
  formatJsonLine,
  mapAgentEvent,
  parseStreamInputLine,
  serializeError,
} from "../utils/stream-json.js";

describe("stream-json", () => {
  it("serializes Error instances instead of empty objects", () => {
    expect(serializeError(new Error("boom"), "provider_idle_timeout")).toEqual({
      message: "boom",
      reason: "provider_idle_timeout",
    });
    expect(serializeError("plain failure")).toEqual({ message: "plain failure" });
  });

  it("serializes every AgentEvent variant to valid versioned JSON", () => {
    const events: AgentEvent[] = [
      { type: "retry", message: "Retrying in 1s", delayMs: 1000, attempt: 1, maxRetries: 3 },
      {
        type: "failover",
        message: "Failover activated: anthropic/claude-sonnet-5-5 failed (rate limit). Switching to openai/gpt-5.4-mini.",
        reason: "rate_limit",
        from: { provider: "anthropic", model: "claude-sonnet-5-5" },
        to: { provider: "openai", model: "gpt-5.4-mini" },
      },
      { type: "planning", plan: "step 1" },
      { type: "thinking", text: "hmm" },
      { type: "streaming_text", text: "hi" },
      { type: "compacted", droppedCount: 4 },
      { type: "tool_call_start", toolName: "read_file", toolCallId: "t1" },
      { type: "tool_call_input_delta", toolCallId: "t1", argsJson: "{\"path\":\"a\"}" },
      { type: "tool_output", toolCallId: "t1", output: "line" },
      { type: "tool_confirmation_request", toolName: "write_file", toolCallId: "t2", input: { path: "a" } },
      {
        type: "tool_result",
        toolName: "edit_file",
        toolCallId: "t1",
        output: "ok",
        isError: false,
        diffLines: [{ type: "add", lineNo: 1, text: "x" }],
      },
      { type: "hook_start", hook: "echo hi", toolName: "edit_file", toolCallId: "t1" },
      { type: "hook_end", hook: "echo hi", toolName: "edit_file", toolCallId: "t1", hasOutput: true, output: "hi" },
      { type: "assistant_message_complete", text: "hello" },
      { type: "turn_complete", stepLimit: 10 },
      { type: "steer_applied", directives: ["focus"] },
      { type: "usage", inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 },
      { type: "error", error: new Error("failed"), reason: "iterations_exhausted" },
    ];

    for (const event of events) {
      const parsed = JSON.parse(formatJsonLine(mapAgentEvent(event)));
      expect(parsed.v).toBe(STREAM_JSON_VERSION);
      expect(parsed.type).toBe(event.type);
      if (event.type === "error") {
        expect(parsed.error).toEqual({ message: "failed", reason: "iterations_exhausted" });
      }
      if (event.type === "tool_result") {
        expect(parsed.diffLines).toEqual([{ type: "add", lineNo: 1, text: "x" }]);
      }
    }
  });

  it("creates a terminal result event", () => {
    const result = createResultEvent({
      status: "success",
      text: "ok",
      usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 },
      durationMs: 42,
    });
    expect(result).toEqual({
      v: 1,
      type: "result",
      status: "success",
      text: "ok",
      usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 },
      durationMs: 42,
    });
  });

  it("parses valid input events and rejects invalid lines", () => {
    expect(parseStreamInputLine('{"type":"message","text":"hi"}')).toEqual({
      ok: true,
      event: { type: "message", text: "hi" },
    });
    expect(parseStreamInputLine('{"type":"command","command":"/compact","args":"keep errors"}')).toEqual({
      ok: true,
      event: { type: "command", command: "/compact", args: "keep errors" },
    });
    expect(parseStreamInputLine('{"type":"control","action":"abort"}')).toEqual({
      ok: true,
      event: { type: "control", action: "abort" },
    });
    expect(parseStreamInputLine("not-json").ok).toBe(false);
    expect(parseStreamInputLine('{"type":"control","action":"noop"}').ok).toBe(false);
    expect(parseStreamInputLine('{"type":"message"}').ok).toBe(false);
  });
});

describe("parseArgs stream-json flags", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const expectParseExit = (argv: string[], messagePart: string) => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit:${String(code)}`);
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => parseArgs(argv)).toThrow("exit:1");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderrSpy.mock.calls.map(([c]) => String(c)).join("")).toContain(messagePart);
  };

  it("parses valid format and modifier flags", () => {
    const flags = parseArgs([
      "--print",
      "--output-format", "stream-json",
      "--input-format=stream-json",
      "--include-partial-messages",
      "--replay-user-messages",
      "hello",
    ]);
    expect(flags.outputFormat).toBe("stream-json");
    expect(flags.inputFormat).toBe("stream-json");
    expect(flags.includePartialMessages).toBe(true);
    expect(flags.replayUserMessages).toBe(true);
    expect(flags.printPrompt).toBe("hello");
  });

  it("rejects invalid values and incompatible combinations", () => {
    expectParseExit(["--print", "--output-format", "xml", "hi"], "--output-format must be one of");
    expectParseExit(["--print", "--input-format", "yaml", "hi"], "--input-format must be one of");
    expectParseExit(["--output-format", "json"], "only supported with run or --print");
    expectParseExit(["--print", "--output-format", "stream-json", "--stream", "hi"], "cannot be combined with --stream");
    expectParseExit(["--print", "--output-format", "stream-json", "--output-schema", "{}", "hi"], "cannot be combined with --output-schema");
    expectParseExit(["--print", "--output-format", "json", "--include-partial-messages", "hi"], "requires --output-format stream-json");
    expectParseExit(["--print", "--replay-user-messages", "hi"], "requires --output-format stream-json");
  });
});

describe("runPipeMode structured formats", () => {
  const baseConfig: AgavConfig = {
    provider: "ollama",
    model: "mock",
    systemPrompt: "test",
    effort: "low",
    maxTokens: 1000,
    maxIterations: 5,
    errorRetries: 0,
    permissionMode: "auto-accept",
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const captureOutput = () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCb, maybeCb) => {
      stdout.push(String(chunk));
      const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
      cb?.();
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    return {
      stdoutText: () => stdout.join(""),
      stderrText: () => stderr.join(""),
      events: () => stdout.join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    };
  };

  const makeProvider = (events: StreamEvent[]): LLMProvider => ({
    name: "mock",
    stream: () => (async function* () {
      for (const e of events) yield e;
    })(),
  });

  it("emits a single JSON result for --output-format json", async () => {
    const out = captureOutput();
    const provider = makeProvider([
      { type: "text_delta", text: "hello " },
      { type: "text_delta", text: "world" },
      { type: "usage", inputTokens: 12, outputTokens: 3 },
      { type: "message_end", stopReason: "end_turn" },
    ]);

    const code = await runPipeMode("greet", baseConfig, provider, {
      outputFormat: "json",
      stdinContent: "",
    });
    expect(code).toBe(0);
    expect(out.stderrText()).toBe("");
    const lines = out.events();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      v: 1,
      type: "result",
      status: "success",
      text: "hello world",
      usage: { input_tokens: 12, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0 },
    });
    expect(typeof lines[0].durationMs).toBe("number");
  });

  it("supports --output-format json with --output-schema", async () => {
    const out = captureOutput();
    const provider = makeProvider([
      { type: "text_delta", text: '{"answer":42}' },
      { type: "message_end", stopReason: "end_turn" },
    ]);

    const code = await runPipeMode("compute", baseConfig, provider, {
      outputFormat: "json",
      outputSchema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] },
      stdinContent: "",
    });
    expect(code).toBe(0);
    const [result] = out.events();
    expect(result.structuredOutput).toEqual({ answer: 42 });
  });

  it("emits flat AgentEvent NDJSON lines and terminal result in stream-json mode", async () => {
    const out = captureOutput();
    const provider = makeProvider([
      { type: "thinking_delta", text: "plan" },
      { type: "text_delta", text: "hi" },
      { type: "usage", inputTokens: 5, outputTokens: 2 },
      { type: "message_end", stopReason: "end_turn" },
    ]);

    const code = await runPipeMode("say hi", baseConfig, provider, {
      outputFormat: "stream-json",
      replayUserMessages: true,
      stdinContent: "",
    });
    expect(code).toBe(0);
    expect(out.stderrText()).toBe("");
    const ev = out.events();
    expect(ev.every((e) => e.v === 1 && typeof e.type === "string")).toBe(true);
    expect(ev[0]).toEqual({ v: 1, type: "message", role: "user", text: "say hi" });
    expect(ev.some((e) => e.type === "thinking" && e.text === "plan")).toBe(true);
    expect(ev.some((e) => e.type === "streaming_text" && e.text === "hi")).toBe(true);
    expect(ev.some((e) => e.type === "usage" && e.inputTokens === 5 && e.outputTokens === 2)).toBe(true);
    expect(ev.some((e) => e.type === "assistant_message_complete" && e.text === "hi")).toBe(true);
    expect(ev.some((e) => e.type === "turn_complete")).toBe(true);
    expect(ev.at(-1)).toMatchObject({ v: 1, type: "result", status: "success", text: "hi" });
  });

  it("serializes errors cleanly in stream-json mode", async () => {
    const out = captureOutput();
    const provider = makeProvider([{ type: "error", error: new Error("rate limited") }]);

    const code = await runPipeMode("say hi", baseConfig, provider, {
      outputFormat: "stream-json",
      stdinContent: "",
    });
    expect(code).toBe(1);
    const ev = out.events();
    expect(ev.find((e) => e.type === "error")).toEqual({
      v: 1,
      type: "error",
      error: { message: "rate limited" },
    });
    expect(ev.at(-1)).toMatchObject({
      v: 1,
      type: "result",
      status: "error",
      error: { message: "rate limited" },
    });
  });

  it("handles multi-turn messages, commands, invalid JSON, and EOF drain on stream-json stdin", async () => {
    const out = captureOutput();
    let callCount = 0;
    const provider: LLMProvider = {
      name: "mock",
      stream: () => {
        callCount++;
        const n = callCount;
        return (async function* (): AsyncGenerator<StreamEvent> {
          yield { type: "text_delta", text: `reply-${n}` };
          yield { type: "message_end", stopReason: "end_turn" };
        })();
      },
    };

    const inputStream = Readable.from([
      '{"type":"message","text":"first"}\n',
      '{"type":"command","command":"/clear"}\n',
      'not-json\n',
      '{"type":"command","command":"/nope"}\n',
      '{"type":"message","text":"second"}\n',
    ]);

    const code = await runPipeMode("", baseConfig, provider, {
      outputFormat: "stream-json",
      inputFormat: "stream-json",
      replayUserMessages: true,
      inputStream,
    });

    expect(code).toBe(1);
    const ev = out.events();
    const results = ev.filter((e) => e.type === "result");
    expect(results).toHaveLength(2);
    expect(results[0].text).toBe("reply-1");
    expect(results[1].text).toBe("reply-2");
    expect(ev.some((e) => e.type === "command" && e.command === "/clear" && e.status === "ok")).toBe(true);
    expect(ev.filter((e) => e.type === "error").length).toBe(2);
    expect(ev.filter((e) => e.type === "message" && e.role === "user").map((e) => e.text)).toEqual(["first", "second"]);
  });

  it("aborts an active turn on control abort without killing stdin session", async () => {
    const out = captureOutput();
    let turn = 0;
    const provider: LLMProvider = {
      name: "mock",
      stream: (params) => {
        turn++;
        const current = turn;
        return (async function* (): AsyncGenerator<StreamEvent> {
          if (current === 1) {
            await new Promise<void>((_, reject) => {
              if (params.signal?.aborted) {
                reject(params.signal.reason ?? new Error("Aborted"));
                return;
              }
              params.signal?.addEventListener("abort", () => {
                reject(params.signal?.reason ?? new Error("Aborted"));
              }, { once: true });
            });
          }
          yield { type: "text_delta", text: "after-abort" };
          yield { type: "message_end", stopReason: "end_turn" };
        })();
      },
    };

    const { PassThrough } = await import("node:stream");
    const inputStream = new PassThrough();
    const runPromise = runPipeMode("", baseConfig, provider, {
      outputFormat: "stream-json",
      inputFormat: "stream-json",
      inputStream,
    });

    inputStream.write('{"type":"message","text":"long"}\n');
    await new Promise((r) => setTimeout(r, 30));
    inputStream.write('{"type":"control","action":"abort"}\n');
    await new Promise((r) => setTimeout(r, 30));
    inputStream.write('{"type":"message","text":"next"}\n');
    inputStream.end();

    await runPromise;
    const results = out.events().filter((e) => e.type === "result");
    expect(results).toHaveLength(2);
    expect(results[0].status).toBe("error");
    expect(results[1]).toMatchObject({ status: "success", text: "after-abort" });
  });

  it("waits for backpressured stdout writes to flush before resolving", async () => {
    const flushed: string[] = [];
    const pending: Array<() => void> = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCb, maybeCb) => {
      const cb = typeof encodingOrCb === "function" ? encodingOrCb : maybeCb;
      pending.push(() => {
        flushed.push(String(chunk));
        cb?.();
      });
      return false;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const provider = makeProvider([
      { type: "text_delta", text: "x".repeat(100_000) },
      { type: "message_end", stopReason: "end_turn" },
    ]);

    let resolved = false;
    const runPromise = runPipeMode("big", baseConfig, provider, {
      outputFormat: "json",
      stdinContent: "",
    }).then((code) => {
      resolved = true;
      return code;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(pending.length).toBeGreaterThan(0);
    expect(resolved).toBe(false);

    while (pending.length > 0) pending.shift()!();

    expect(await runPromise).toBe(0);
    expect(flushed.filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(flushed.join("")).text).toHaveLength(100_000);
  });

  it("reports unsupported commands as errors in json output mode", async () => {
    const out = captureOutput();
    const provider = makeProvider([]);
    const inputStream = Readable.from(['{"type":"command","command":"/nope"}\n']);

    const code = await runPipeMode("", baseConfig, provider, {
      outputFormat: "json",
      inputFormat: "stream-json",
      inputStream,
    });

    expect(code).toBe(1);
    expect(out.events()).toEqual([
      expect.objectContaining({
        v: 1,
        type: "result",
        status: "error",
        error: { message: "Unsupported headless command: /nope" },
      }),
    ]);
  });

  it("emits an error event before result when no-edit retry budget is exhausted", async () => {
    const out = captureOutput();
    const provider = makeProvider([
      { type: "text_delta", text: "analyzed only" },
      { type: "message_end", stopReason: "end_turn" },
    ]);

    const code = await runPipeMode("fix the bug", { ...baseConfig, maxIterations: 1 }, provider, {
      outputFormat: "stream-json",
      stdinContent: "",
    });

    expect(code).toBe(1);
    const ev = out.events();
    expect(ev.at(-2)).toEqual({
      v: 1,
      type: "error",
      error: { message: "Iteration budget exhausted (--max-turns=1).", reason: "iterations_exhausted" },
    });
    expect(ev.at(-1)).toMatchObject({
      v: 1,
      type: "result",
      status: "error",
      error: { message: "Iteration budget exhausted (--max-turns=1).", reason: "iterations_exhausted" },
    });
  });

  it("preserves rawPrompt for the initial CLI prompt in stream-json stdin mode", async () => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "agav-stream-json-"));
    const prevCwd = process.cwd();
    const seenMessages: string[] = [];

    try {
      await writeFile(join(dir, "note.txt"), "please fix everything inside this file", "utf8");
      process.chdir(dir);

      const out = captureOutput();
      const provider: LLMProvider = {
        name: "mock",
        stream: (params) => {
          seenMessages.push(JSON.stringify(params.messages));
          return (async function* (): AsyncGenerator<StreamEvent> {
            yield { type: "text_delta", text: "summary" };
            yield { type: "message_end", stopReason: "end_turn" };
          })();
        },
      };

      const code = await runPipeMode("summarize @note.txt", { ...baseConfig, maxIterations: 1 }, provider, {
        outputFormat: "stream-json",
        inputFormat: "stream-json",
        replayUserMessages: true,
        inputStream: Readable.from([]),
      });

      expect(code).toBe(0);
      expect(seenMessages).toHaveLength(1);
      expect(seenMessages[0]).toContain("please fix everything inside this file");
      const ev = out.events();
      expect(ev.find((e) => e.type === "message" && e.role === "user")).toEqual({
        v: 1,
        type: "message",
        role: "user",
        text: "summarize @note.txt",
      });
    } finally {
      process.chdir(prevCwd);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports malformed JSON stdin lines as errors in json output mode", async () => {
    const out = captureOutput();
    const provider = makeProvider([]);
    const inputStream = Readable.from(["not-json\n"]);

    const code = await runPipeMode("", baseConfig, provider, {
      outputFormat: "json",
      inputFormat: "stream-json",
      inputStream,
    });

    expect(code).toBe(1);
    const [result] = out.events();
    expect(result).toMatchObject({
      v: 1,
      type: "result",
      status: "error",
    });
    expect(result.error?.message).toContain("Invalid JSON input");
  });

  it("runs two consecutive message lines as separate turns without dropping the second", async () => {
    const out = captureOutput();
    let callCount = 0;
    const provider: LLMProvider = {
      name: "mock",
      stream: () => {
        callCount++;
        const n = callCount;
        return (async function* (): AsyncGenerator<StreamEvent> {
          yield { type: "text_delta", text: `reply-${n}` };
          yield { type: "message_end", stopReason: "end_turn" };
        })();
      },
    };

    const inputStream = Readable.from([
      '{"type":"message","text":"first"}\n',
      '{"type":"message","text":"second"}\n',
    ]);

    const code = await runPipeMode("", baseConfig, provider, {
      outputFormat: "stream-json",
      inputFormat: "stream-json",
      replayUserMessages: true,
      inputStream,
    });

    expect(code).toBe(0);
    const ev = out.events();
    const results = ev.filter((e) => e.type === "result");
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.text)).toEqual(["reply-1", "reply-2"]);
    expect(ev.filter((e) => e.type === "message" && e.role === "user").map((e) => e.text)).toEqual(["first", "second"]);
  });
});
