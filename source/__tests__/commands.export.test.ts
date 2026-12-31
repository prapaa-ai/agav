import { mkdir as realMkdir, mkdtemp, readFile, readdir, rm, stat, writeFile as realWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  open: vi.fn(), unlink: vi.fn(),
}));
vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(), homedir: () => "/home/ann",
}));

import { open, unlink } from "node:fs/promises";
import { exportCommand } from "../commands/export.js";
import { createHelpCommand } from "../commands/help.js";
import { ConversationState } from "../agent/conversation.js";
import { ToolRegistry } from "../tools/registry.js";
import { MAX_STEPS_PROMPT } from "../agent/internal-prompts.js";
import * as history from "../config/history.js";
import type { CommandContext, CommandResult } from "../commands/types.js";
import type { Message } from "../providers/types.js";

const now = new Date("2026-10-25T06:00:00.000Z");
const write = vi.fn();
const close = vi.fn();
const usage = { inputTokens: 120, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 2 };
const messages = (): Message[] => [
  { role: "user", content: [{ type: "text", text: "Hello" }] },
  { role: "assistant", content: [
    { type: "text", text: "Working" },
    { type: "tool_use", toolCallId: "call-1", toolName: "read_file", toolInput: { path: "a.ts" } },
  ] },
  { role: "user", content: [{ type: "tool_result", toolCallId: "call-1", toolResult: "done", isError: false }] },
];

function context(input = messages(), compacted = false): CommandContext {
  return {
    conversation: { getMessages: () => input, wasCompacted: compacted },
    config: { model: "test-model", provider: "openai" },
    getDebugState: () => ({ tokenUsage: usage }),
  } as CommandContext;
}
// Let the caller change the active session while history I/O is pending.
function delaySessionLoad() {
  let finish!: (record: history.SessionRecord) => void;
  const pending = new Promise<history.SessionRecord>(resolve => { finish = resolve; });
  vi.spyOn(history, "loadSession").mockReturnValue(pending);
  return finish;
}
function text(result: CommandResult): string {
  expect(result.type).toBe("message");
  return (result as Extract<CommandResult, { type: "message" }>).text;
}
function output(): string { return write.mock.calls[0][0]; }
function json() { return JSON.parse(output()); }
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  write.mockResolvedValue(undefined);
  close.mockResolvedValue(undefined);
  vi.mocked(open).mockResolvedValue({ writeFile: write, close } as unknown as Awaited<ReturnType<typeof open>>);
  vi.mocked(unlink).mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("export command", () => {
  it("preserves the existing default Markdown bytes", async () => {
    const result = await exportCommand.execute("", context());
    expect(output()).toBe([
      "# Agav Conversation\n", "**Model:** test-model  ", "**Provider:** openai  ",
      "**Date:** 2026-10-25T06:00:00.000Z\n", "---\n", "## You\n\nHello\n",
      "## Agav\n", "Working\n", '> **read_file** `{"path":"a.ts"}`\n',
      "> **Tool Result** (call-1): OK", "> ```\n> done\n> ```\n",
    ].join("\n"));
    expect(text(result)).toBe(`Exported to ${join(process.cwd(), `agav-export-${now.getTime()}.md`)}`);
    expect(result).toHaveProperty("preservePaths", true);
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/\.md$/), "wx", 0o600);
  });

  it("keeps every line of a tool result inside its quoted code block", async () => {
    const input = messages();
    input[2].content[0].toolResult = "# Title\n```sh\nls\n```\nlast line";
    await exportCommand.execute("", context(input));
    expect(output()).toContain([
      "> **Tool Result** (call-1): OK",
      "> ````", "> # Title", "> ```sh", "> ls", "> ```", "> last line", "> ````", "",
    ].join("\n"));
  });

  it.each(["", "--full"])("keeps every kind of line break inside the quoted code block (%j)", async (args) => {
    const input = messages();
    input[2].content[0].toolResult = "first\r# Heading\r\n- item\n```sh\rls\r\n```\r\rlast line";
    await exportCommand.execute(args, context(input));
    expect(output()).toContain([
      "> **Tool Result** (call-1): OK",
      "> ````", "> first", "> # Heading", "> - item", "> ```sh", "> ls", "> ```", "> ", "> last line", "> ````", "",
    ].join("\n"));
    expect(output()).not.toContain("\r");
  });

  it.each([
    ["crosses the limit", 499, "x".repeat(499)],
    ["ends at the limit", 498, "x".repeat(498) + "😀"],
  ])("does not cut an emoji that %s of the preview", async (_, before, preview) => {
    const input = messages();
    input[2].content[0].toolResult = "x".repeat(before) + "😀" + "y".repeat(10);
    await exportCommand.execute("", context(input));
    expect(output()).toContain(`> \`\`\`\n> ${preview}\n> \`\`\`\n`);
    expect(output()).not.toMatch(/\p{Surrogate}/u);
    write.mockClear();
    await exportCommand.execute("--full", context(input));
    expect(output()).toContain(`> ${"x".repeat(before)}😀${"y".repeat(10)}\n`);
  });

  it("preserves JSON data, ordering and session usage without Markdown truncation", async () => {
    const input = messages();
    input[1].content[1].toolInput = { text: "x".repeat(800), number: 1, bool: false, nil: null, array: ["one"] };
    input[2].content[0].toolResult = "y".repeat(900);
    input[2].content[0].toolResultContent = [{ type: "text", text: "nested" }];
    input[0].sourceText = "original";
    input[0].displayText = "display";
    input[0].invocationReason = { source: "schedule", detail: "daily" };
    await exportCommand.execute("json", context(input));
    expect(json()).toEqual({
      schemaVersion: 1, model: "test-model", provider: "openai", exportedAt: now.toISOString(),
      scope: "retained-conversation", compacted: false, sanitized: false, tokenUsage: usage,
      omissions: { imagePayloads: 0, providerMetadata: 0 }, messages: input,
    });
    expect(output()).toMatch(/\n  "schemaVersion": 1,/);
    expect(output().endsWith("\n")).toBe(true);
  });

  it.each(["--branch-only", "--full --branch-only", "json --branch-only", "json --sanitize --branch-only"])(
    "writes only branch messages and identifies the session with %s", async (args) => {
      const sessionId = "0da34d29-867e-43c6-ac4d-61a9ddd1298e";
      const branch = messages();
      const toolText = "/home/ann/private " + "tool-output ".repeat(100) + "TOOL_END";
      branch[2].content[0].toolResult = toolText;
      branch[0].content.push({ type: "image", imageData: "base64", imageMediaType: "image/png" });
      const input: Message[] = [
        { role: "user", inherited: true, content: [{ type: "text", text: "PARENT_PRIVATE_SENTINEL" }] },
        { role: "user", internal: true, content: [{ type: "text", text: "INTERNAL_SUMMARY_SENTINEL" }] },
        ...branch,
      ];
      vi.spyOn(history, "loadSession").mockResolvedValue({ id: sessionId, branchMarkers: true } as history.SessionRecord);
      const result = await exportCommand.execute(args, { ...context(input), currentSessionId: sessionId });

      expect(text(result)).toContain("Exported");
      expect(output()).not.toMatch(/PARENT_PRIVATE_SENTINEL|INTERNAL_SUMMARY_SENTINEL|"inherited"/);
      expect(output()).toContain("Hello");
      expect(open).toHaveBeenCalledWith(expect.any(String), "wx", 0o600);
      if (args.includes("json")) {
        expect(json()).toMatchObject({ sessionId, scope: "branch-only" });
        if (args.includes("--sanitize")) {
          expect(json().messages[0].content[1]).toMatchObject({ imageDataOmitted: true });
          expect(json().messages[0].content[1]).not.toHaveProperty("imageData");
          expect(json().omissions.imagePayloads).toBe(1);
          expect(output()).not.toContain("/home/ann");
        } else {
          expect(json().messages).toEqual(branch);
        }
      } else {
        expect(output()).toContain(`**Branch session ID:** ${sessionId}`);
        expect(output()).not.toContain("base64");
      }
      expect(output().includes("TOOL_END")).toBe(args.includes("json") || args.includes("--full"));
    },
  );

  it("snapshots branch messages, usage and headers before awaiting fork metadata", async () => {
    const finish = delaySessionLoad();
    const input = messages();
    const conversation = new ConversationState();
    conversation.setMessages(input, false);
    const ctx = { ...context(), conversation, currentSessionId: "first" };
    const debug = { ...ctx.getDebugState(), tokenUsage: { ...usage } };
    ctx.getDebugState = () => debug;

    const pending = exportCommand.execute("json --branch-only", ctx);
    expect(history.loadSession).toHaveBeenCalledWith("first");
    expect(open).not.toHaveBeenCalled();
    input[1].content[1].toolInput!.path = "late.ts";
    conversation.setMessages([], true);
    ctx.currentSessionId = "second";
    ctx.config.model = "late-model";
    ctx.config.provider = "ollama";
    debug.tokenUsage.inputTokens++;
    vi.setSystemTime(new Date(now.getTime() + 1000));
    finish({ id: "first", branchMarkers: true } as history.SessionRecord);

    expect(text(await pending)).toContain(`agav-export-${now.getTime()}.json`);
    expect(json()).toMatchObject({ sessionId: "first", model: "test-model", provider: "openai",
      compacted: false, tokenUsage: usage, exportedAt: now.toISOString(), messages: messages() });
  });

  it.each([undefined, "root", "legacy-branch", "missing-history"])(
    "rejects branch-only export for %s without creating a file", async (sessionId) => {
      vi.spyOn(history, "loadSession").mockResolvedValue(
        sessionId === "missing-history" ? null : { id: sessionId, ...(sessionId === "legacy-branch" ? { parentId: "root" } : {}) } as history.SessionRecord,
      );
      const result = await exportCommand.execute("--branch-only", { ...context(), currentSessionId: sessionId });
      expect(text(result)).toContain("requires an active session with recorded fork metadata");
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("does not write a file when the branch has no new retained messages", async () => {
    vi.spyOn(history, "loadSession").mockResolvedValue({ branchMarkers: true } as history.SessionRecord);
    const input = messages().map(message => ({ ...message, inherited: true as const }));
    const result = await exportCommand.execute("--branch-only", { ...context(input), currentSessionId: "branch" });
    expect(text(result)).toBe("No new branch messages to export.");
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["", "json", "sanitize", "json sanitize"])("filters internal prompts before rendering %s", async (args) => {
    const input: Message[] = [
      { role: "user", internal: true, content: [{ type: "text", text: "hidden internal" }] },
      { role: "user", content: [{ type: "text", text: MAX_STEPS_PROMPT }] },
      { role: "user", sourceText: MAX_STEPS_PROMPT, displayText: "user quotation", content: [{ type: "text", text: MAX_STEPS_PROMPT }] },
    ];
    await exportCommand.execute(args, context(input));
    expect(output()).not.toContain("hidden internal");
    if (args.includes("json")) expect(json().messages).toEqual([input[2]]);
    else expect(output()).toContain("user quotation");
  });

  it.each(["sanitize json", "json --sanitize", "--sanitize json", " json  sanitize sanitize "])("accepts composable options: %s", async (args) => {
    await exportCommand.execute(args, context());
    expect(json().sanitized).toBe(true);
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/-sanitized\.json$/), "wx", 0o600);
  });

  it.each(["sanitise", "json --sanitise", "json --help unknown", "xml", "json /some/path"])("rejects unknown options without writing: %s", async (args) => {
    expect(text(await exportCommand.execute(args, context()))).toContain("Unknown export option");
    expect(open).not.toHaveBeenCalled();
  });

  it("provides identical detailed help through both help entry points", async () => {
    const direct = text(await exportCommand.execute("--help", context()));
    const help = createHelpCommand(() => [exportCommand]);
    expect(text(await help.execute("export", context()))).toContain(direct);
    expect(direct).toContain("Review before sharing");
    expect(direct).toContain("Strict OpenAI SFT JSONL without reasoning_content");
    expect(exportCommand.argumentHint).toContain("openai");
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    { input: [] as Message[] },
    { input: [{ role: "user", internal: true, content: [{ type: "text", text: "internal" }] }] as Message[] },
  ])("does not write an empty filtered conversation", async ({ input }) => {
    expect(text(await exportCommand.execute("json", context(input)))).toBe("No messages to export.");
    expect(open).not.toHaveBeenCalled();
  });

  it("keeps Markdown's display text, terminal-link stripping, errors and preview limits", async () => {
    const input = messages();
    input[0].displayText = "\x1b]8;;file:///tmp/a.ts\x1b\\a.ts\x1b]8;;\x1b\\";
    input[1].content[1].toolInput = { data: "x".repeat(400) };
    input[2].content[0].isError = true;
    input[2].content[0].toolResult = "y".repeat(800);
    await exportCommand.execute("", context(input));
    expect(output()).toContain("## You\n\na.ts\n");
    expect(output()).not.toContain("Hello");
    expect(output()).not.toContain("\x1b");
    expect(output()).toContain(`\`${JSON.stringify(input[1].content[1].toolInput).slice(0, 200)}\``);
    expect(output()).toContain("(call-1): ERROR");
    expect(output()).toContain("y".repeat(500));
    expect(output()).not.toContain("y".repeat(501));
  });

  it.each(["--full --sanitize", "--sanitize --full"])("renders complete safe tool text with %s", async (args) => {
    const input = messages();
    const secret = "sk-abcdefgh123456789";
    const toolInput = "a".repeat(240) + " input tail " + secret;
    const toolResult = "b".repeat(560) + " result tail " + secret + "\n```\nlast line";
    input[1].content[1].toolInput = { text: toolInput };
    input[2].content[0].toolResult = toolResult;
    input[2].content[0].toolResultContent = [
      { type: "text", text: "nested tail " + secret },
      { type: "image", imageData: "opaque image bytes", imageMediaType: "image/png" },
    ];
    await exportCommand.execute(args, context(input));
    const result = output();
    expect(result).toContain("a".repeat(240) + " input tail ***REDACTED***");
    expect(result).toContain("b".repeat(560) + " result tail ***REDACTED***");
    expect(result).toContain("> ```\n> last line");
    expect(result).toContain("nested tail ***REDACTED***");
    expect(result).not.toContain(secret);
    expect(result).not.toContain("opaque image bytes");
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/-sanitized\.md$/), "wx", 0o600);
  });

  it("offers complete Markdown without sanitization on request", async () => {
    const input = messages();
    input[2].content[0].toolResult = "x".repeat(600) + " final result";
    await exportCommand.execute("--full", context(input));
    expect(output()).toContain("x".repeat(600) + " final result");
  });

  it("prints an actual tool result's mirrored text only once", async () => {
    const input = messages();
    const result = input[2].content[0];
    result.toolResult = "read-file body repeated in structured content";
    result.toolResultContent = [{ type: "text", text: result.toolResult }];
    await exportCommand.execute("--full", context(input));
    expect(output().match(/read-file body repeated in structured content/g)).toHaveLength(1);
  });

  it.each(["", "\n"])("prints mirrored multi-block results once (separator %j)", async (separator) => {
    const input = messages();
    const result = input[2].content[0];
    const pieces = ["first line", "\r\n\r\n[Hook output]: second line"];
    result.toolResult = pieces.join(separator);
    result.toolResultContent = pieces.map((text) => ({ type: "text", text }));
    await exportCommand.execute("--full", context(input));
    expect(output().match(/first line/g)).toHaveLength(1);
    expect(output().match(/second line/g)).toHaveLength(1);
    expect(output()).not.toContain("\r");
    expect(output()).toContain("images are omitted");
  });

  it("saves into a quoted --dir with spaces and refuses a missing destination", async () => {
    const root = await mkdtemp(join(tmpdir(), "export-dir-"));
    try {
      const dir = join(root, "my exports");
      await realMkdir(dir);
      await exportCommand.execute(`--dir="${dir}"`, context());
      expect(vi.mocked(open).mock.calls[0][0]).toBe(join(dir, `agav-export-${now.getTime()}.md`));

      vi.mocked(open).mockClear();
      const missing = text(await exportCommand.execute(`--dir "${join(root, "nope")}"`, context()));
      expect(missing).toMatch(/does not exist or is not a directory/);
      expect(open).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([["--dir"], ["--dir", "--branch-only"], ["--dir="]])("rejects a missing or option-like --dir value: %j", async (...args) => {
    const result = text(await exportCommand.execute(args.join(" "), context()));
    expect(result).toContain("--dir needs a directory path");
    expect(result).toContain("Usage: /export");
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects full mode for JSON before creating a file", async () => {
    const result = text(await exportCommand.execute("json --full", context()));
    expect(result).toMatch(/JSON already preserves/);
    expect(open).not.toHaveBeenCalled();
  });

  it("sanitizes all projected text and nested inputs without mutating a frozen session", async () => {
    const secret = "gho_abcdefgh123456";
    const input: Message[] = [
      { role: "user", displayText: secret, sourceText: secret, invocationReason: { source: "watch", detail: secret }, content: [{ type: "text", text: secret }] },
      { role: "assistant", content: [{ type: "text", text: secret }, { type: "tool_use", toolCallId: "call-1", toolName: "test", toolInput: { nested: [{ apiKey: "tiny", path: "/home/ann/a.ts", value: secret }], count: 3 } }] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "call-1", toolResult: secret, toolResultContent: [{ type: "text", text: secret }], isError: true }] },
    ];
    const before = structuredClone(input);
    await exportCommand.execute("json sanitize", context(freeze(input)));
    expect(input).toEqual(before);
    expect(output()).not.toMatch(/gho_abcdefgh123456|tiny|\/home\/ann/);
    expect(json().messages[1].content[1].toolInput).toEqual({ nested: [{ apiKey: "***REDACTED***", path: "~/a.ts", value: "***REDACTED***" }], count: 3 });
    expect(json().messages[2].content[0]).toMatchObject({ toolCallId: "call-1", isError: true });
    expect(usage).toEqual({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 2 });
  });

  it("redacts before Markdown previews truncate a secret", async () => {
    const input = messages();
    input[1].content[1].toolInput = { text: "a".repeat(183) + " sk-abcdefgh123456789" };
    input[2].content[0].toolResult = "b".repeat(496) + " sk-abcdefgh123456789";
    await exportCommand.execute("sanitize", context(input));
    expect(output()).not.toContain("sk-");
    expect(output()).toContain("***");
    expect(input[2].content[0].toolResult).toContain("sk-abcdefgh");
  });

  it.each(["sanitize", "json sanitize"])("redacts credentials after empty assignments in messages and tool output (%s)", async (args) => {
    const input = messages();
    input[0].content[0].text = 'OPENAI_API_KEY=\nCLIENT_SECRET = "ordinary-secret-value"';
    input[2].content[0].toolResult = "api_key:\r\npassword: ordinary-secret-value";
    await exportCommand.execute(args, context(input));
    expect(output()).not.toContain("ordinary-secret-value");
    if (args.includes("json")) {
      expect(json().messages[0].content[0].text).toBe('OPENAI_API_KEY=\nCLIENT_SECRET = "***REDACTED***"');
      expect(json().messages[2].content[0].toolResult).toBe("api_key:\r\npassword: ***REDACTED***");
    } else {
      expect(output()).toContain('OPENAI_API_KEY=\nCLIENT_SECRET = "***REDACTED***"');
      expect(output()).toContain("> api_key:\n> password: ***REDACTED***\n");
    }
  });

  it.each([false, true])("handles images and opaque provider state (sanitized=%s)", async (sanitize) => {
    const image = { type: "image" as const, imageData: "c2VjcmV0", imageMediaType: "image/png", imageWidth: 20, imageHeight: 10 };
    const input: Message[] = [{ role: "user", content: [
      image,
      { type: "tool_result", toolCallId: "call-1", toolResult: "image", toolResultContent: [image], providerMetadata: { hidden: "opaque-secret" } },
    ] }];
    const result = await exportCommand.execute(sanitize ? "json sanitize" : "json", context(input));
    expect(output()).not.toContain("opaque-secret");
    expect(json().omissions).toEqual({ imagePayloads: sanitize ? 2 : 0, providerMetadata: 1 });
    expect(json().messages[0].content[0]).toEqual(sanitize
      ? { type: "image", imageDataOmitted: true, imageMediaType: "image/png", imageWidth: 20, imageHeight: 10 }
      : image);
    if (sanitize) {
      expect(output()).not.toContain("c2VjcmV0");
      expect(text(result)).toContain("Omitted 2 image payload(s)");
    }
  });

  it("reports retained scope after real compaction and omits unavailable usage", async () => {
    const conversation = new ConversationState();
    for (let i = 0; i < 12; i++) {
      conversation.addUserMessage(`question ${i} ` + "x".repeat(500));
      conversation.addAssistantMessage([{ type: "text", text: `answer ${i}` }]);
    }
    await conversation.compactIfNeeded(true);
    const ctx = context();
    ctx.conversation = conversation;
    ctx.getDebugState = vi.fn();
    const result = await exportCommand.execute("json", ctx);
    expect(json().compacted).toBe(true);
    expect(json()).not.toHaveProperty("tokenUsage");
    expect(json().messages.every((m: Message) => !m.internal)).toBe(true);
    expect(text(result)).toContain("Earlier messages were compacted");
  });

  it("fails before opening a file for unserializable data", async () => {
    const input = messages();
    input[1].content[1].toolInput = { invalid: BigInt(1) };
    expect(text(await exportCommand.execute("json", context(input)))).toContain("No export file was created");
    expect(open).not.toHaveBeenCalled();
  });
});

describe("export file lifecycle", () => {
  it.each(["EACCES", "EROFS", "ENOSPC", "ENOENT"])("handles %s without exposing exception details or deleting existing files", async (code) => {
    vi.mocked(open).mockRejectedValue(Object.assign(new Error("secret value"), { code }));
    const result = text(await exportCommand.execute("json", context()));
    expect(result).toContain("Could not save");
    expect(result).not.toContain("secret value");
    expect(unlink).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("bounds filename collision retries and never deletes collided files", async () => {
    vi.mocked(open).mockRejectedValue(Object.assign(new Error(), { code: "EEXIST" }));
    expect(text(await exportCommand.execute("", context()))).toContain("filenames are already in use");
    expect(open).toHaveBeenCalledTimes(10);
    expect(unlink).not.toHaveBeenCalled();
  });

  it.each(["write", "close"])("cleans up its partial file after a %s failure", async (phase) => {
    (phase === "write" ? write : close).mockRejectedValueOnce(Object.assign(new Error("secret"), { code: "ENOSPC" }));
    const result = text(await exportCommand.execute("json sanitize", context()));
    expect(result).toContain("Free some disk space");
    expect(unlink).toHaveBeenCalledWith(vi.mocked(open).mock.calls[0][0]);
    expect(result).not.toContain("secret");
  });

  it("identifies a partial file when cleanup also fails", async () => {
    write.mockRejectedValue(new Error("secret"));
    vi.mocked(unlink).mockRejectedValue(Object.assign(new Error(), { code: "EPERM" }));
    const result = text(await exportCommand.execute("json", context()));
    expect(result).toContain("partial file may remain");
    expect(result).toContain(String(vi.mocked(open).mock.calls[0][0]));
    expect(result).not.toContain("secret");
  });

  it("waits for the write before reporting success", async () => {
    let finish!: () => void;
    write.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    let completed = false;
    const task = exportCommand.execute("json", context()).then((result) => { completed = true; return result; });
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toBe(false);
    finish();
    expect(text(await task)).toContain("Exported JSON");
  });

  it("uses exclusive creation on real files, preserves collisions and writes private files", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const directory = await mkdtemp(join(tmpdir(), "agav-export-test-"));
    vi.spyOn(process, "cwd").mockReturnValue(directory);
    vi.mocked(open).mockImplementation(actual.open);
    vi.mocked(unlink).mockImplementation(actual.unlink);
    try {
      const original = join(directory, `agav-export-${now.getTime()}.json`);
      await realWriteFile(original, "existing file");
      const result = await exportCommand.execute("json", context());
      const destination = join(directory, `agav-export-${now.getTime()}-1.json`);
      expect(text(result)).toContain(destination);
      expect(await readFile(original, "utf8")).toBe("existing file");
      expect(JSON.parse(await readFile(destination, "utf8")).messages).toEqual(messages());
      if (process.platform !== "win32") expect((await stat(destination)).mode & 0o777).toBe(0o600);
      expect(await readdir(directory)).toHaveLength(2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe("JSONL exports", () => {
  it("exports OpenAI tool-calling JSONL with system prompt, tools, and reasoning_content", async () => {
    const conversation = new ConversationState(true);
    conversation.setSystemPrompt("You are Agav.");
    conversation.setTools([{
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      destructive: false,
    }]);
    conversation.addUserMessage("Inspect a.ts");
    conversation.addAssistantMessage([
      { type: "tool_use", toolCallId: "call-1", toolName: "read_file", toolInput: { path: "a.ts" } },
    ], "Let me read a.ts first.");
    conversation.addToolResults([
      { type: "tool_result", toolCallId: "call-1", toolResult: "const a = 1;", isError: false },
    ]);
    conversation.addAssistantMessage([{ type: "text", text: "a.ts defines `a = 1`." }], "Clear and simple.");

    const ctx = context();
    ctx.conversation = conversation;
    const result = await exportCommand.execute("jsonl", ctx);

    expect(text(result)).toContain("Exported distillation JSONL to");
    expect(text(result)).not.toContain("No reasoning traces");
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/\.jsonl$/), "wx", 0o600);
    const lines = output().trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toEqual({
      messages: [
        { role: "system", content: "You are Agav." },
        { role: "user", content: "Inspect a.ts" },
        {
          role: "assistant",
          reasoning_content: "Let me read a.ts first.",
          content: null,
          tool_calls: [{ id: "call-1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
        },
        { role: "tool", tool_call_id: "call-1", name: "read_file", content: "const a = 1;" },
        { role: "assistant", reasoning_content: "Clear and simple.", content: "a.ts defines `a = 1`." },
      ],
      tools: [{
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      }],
    });
  });

  it.each([undefined, "private reasoning"])("writes strict OpenAI SFT JSONL without reasoning or a warning (trace: %s)", async (reasoning) => {
    const input: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", reasoning, content: [{ type: "text", text: "Hello" }] },
    ];
    const result = await exportCommand.execute("--sanitize openai", context(input));
    expect(text(result)).toContain("Exported sanitized OpenAI SFT JSONL to");
    expect(text(result)).not.toContain("No reasoning traces");
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/-sanitized\.jsonl$/), "wx", 0o600);
    expect(json()).toEqual({ messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }] });
  });

  it("uses the dispatch transcript and only the original session's recorded prompt and tools", async () => {
    const finish = delaySessionLoad();
    const conversation = new ConversationState(true);
    conversation.setTools([{ name: "recorded", description: "At dispatch", inputSchema: {} }]);
    conversation.addUserMessage("Hi");
    conversation.addAssistantMessage([{ type: "text", text: "Hello" }]);
    const ctx = { ...context(), conversation, currentSessionId: "first" };

    const pending = exportCommand.execute("jsonl", ctx);
    expect(history.loadSession).toHaveBeenCalledWith("first");
    ctx.currentSessionId = "second";
    conversation.setMessages([], true);
    conversation.setSystemPrompt("Unrelated");
    conversation.setTools([]);
    finish({ id: "first", systemPrompt: "Saved" } as history.SessionRecord);

    expect(text(await pending)).not.toContain("Earlier messages were compacted");
    expect(json()).toEqual({
      messages: [{ role: "system", content: "Saved" }, { role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }],
      tools: [{ type: "function", function: { name: "recorded", description: "At dispatch", parameters: {} } }],
    });
  });

  it.each([false, true])("does not fill missing legacy metadata from current settings (saved tools: %s)", async (savedTools) => {
    const tool = { name: "historic", description: "Original tool", inputSchema: { type: "object" } };
    const ctx = { ...context(), currentSessionId: "legacy" };
    ctx.config.systemPrompt = "Today's prompt";
    ctx.toolRegistry = new ToolRegistry();
    ctx.toolRegistry.register({ schema: { ...tool, name: "unrelated" }, execute: vi.fn() });
    vi.spyOn(history, "loadSession").mockResolvedValue({ id: "legacy", tools: savedTools ? [tool] : undefined } as history.SessionRecord);

    await exportCommand.execute("jsonl", ctx);
    expect(json().messages[0]).toEqual({ role: "user", content: "Hello" });
    if (savedTools) expect(json().tools[0].function.name).toBe("historic");
    else expect(json()).not.toHaveProperty("tools");
  });

  it("warns when the jsonl export contains no reasoning traces", async () => {
    const conversation = new ConversationState(true);
    conversation.addUserMessage("hi");
    conversation.addAssistantMessage([{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "Hello" }]);

    const ctx = context();
    ctx.conversation = conversation;
    const result = await exportCommand.execute("jsonl", ctx);

    expect(text(result)).toContain("Exported distillation JSONL to");
    expect(text(result)).toContain("No reasoning traces: reasoning_content is missing from the only assistant turn. 1 had reasoning the provider hid");
    expect(JSON.parse(output().trim()).messages[1]).toEqual({ role: "assistant", content: "Hello" });
  });

  it("recovers full pre-compaction transcript and reasoning in jsonl export", async () => {
    const conversation = new ConversationState(true);
    conversation.setSystemPrompt("System prompt");
    for (let i = 0; i < 12; i++) {
      conversation.addUserMessage(`question ${i} ` + "x".repeat(500));
      conversation.addAssistantMessage([{ type: "text", text: `answer ${i}` }], `reasoning ${i}`);
    }
    await conversation.compactIfNeeded(true);
    expect(conversation.wasCompacted).toBe(true);
    expect(conversation.getMessages().length).toBeLessThan(24);

    const ctx = context();
    ctx.conversation = conversation;
    const result = await exportCommand.execute("jsonl", ctx);
    expect(text(result)).not.toContain("Earlier messages were compacted");
    const parsed = JSON.parse(output().trim());
    // system + 12 user + 12 assistant = 25 messages
    expect(parsed.messages).toHaveLength(25);
    expect(parsed.messages[1]).toEqual({ role: "user", content: expect.stringContaining("question 0") });
    expect(parsed.messages[2]).toEqual({ role: "assistant", reasoning_content: "reasoning 0", content: "answer 0" });
  });

  it.each(["jsonl sanitize", "sanitize jsonl", "jsonl --sanitize"])("sanitizes jsonl output and omits images (%s)", async (args) => {
    const secret = "sk-abcdefgh123456789";
    const input: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: `Look at /home/ann/secret with ${secret}` },
          { type: "image", imageData: "c2VjcmV0", imageMediaType: "image/png" },
        ],
      },
      { role: "assistant", reasoning: `Reasoning with ${secret}`, content: [{ type: "text", text: "Done" }] },
    ];
    const result = await exportCommand.execute(args, context(input));
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/-sanitized\.jsonl$/), "wx", 0o600);
    expect(output()).not.toContain(secret);
    expect(output()).not.toContain("/home/ann");
    expect(output()).not.toContain("c2VjcmV0");
    expect(text(result)).toContain("Omitted 1 image payload(s)");
  });

  it("snapshots branch-only JSONL even without a transcript recorder", async () => {
    const sessionId = "0da34d29-867e-43c6-ac4d-61a9ddd1298e";
    const input: Message[] = [
      { role: "user", inherited: true, content: [{ type: "text", text: "PARENT_ONLY" }] },
      { role: "user", content: [{ type: "text", text: "Branch prompt" }] },
      { role: "assistant", reasoning: "Branch thought", content: [{ type: "text", text: "Branch reply" }] },
    ];
    const finish = delaySessionLoad();
    const pending = exportCommand.execute("jsonl --branch-only", { ...context(input), currentSessionId: sessionId });
    delete input[0].inherited;
    input[2].reasoning = "Unrelated thought";
    finish({ id: sessionId, branchMarkers: true } as history.SessionRecord);
    expect(text(await pending)).toContain("Exported distillation JSONL");
    expect(output()).not.toContain("PARENT_ONLY");
    expect(JSON.parse(output().trim()).messages).toEqual([
      { role: "user", content: "Branch prompt" },
      { role: "assistant", reasoning_content: "Branch thought", content: "Branch reply" },
    ]);
  });

  it.each(["jsonl", "openai"])("reports a nonempty branch without a trainable assistant for %s", async (format) => {
    const input: Message[] = [
      { role: "assistant", inherited: true, content: [{ type: "text", text: "Parent answer" }] },
      { role: "user", content: [{ type: "text", text: "Branch question" }] },
    ];
    vi.spyOn(history, "loadSession").mockResolvedValue({ branchMarkers: true } as history.SessionRecord);
    const result = await exportCommand.execute(`${format} --branch-only`, { ...context(input), currentSessionId: "branch" });
    expect(text(result)).toContain("No trainable assistant");
    expect(open).not.toHaveBeenCalled();
  });

  it("reports a nonempty but unusable transcript instead of writing a system-only record", async () => {
    const input: Message[] = [{ role: "user", content: [{ type: "tool_result", toolCallId: "orphan", toolResult: "ignored" }] }];
    const result = await exportCommand.execute("openai", context(input));
    expect(text(result)).toContain("No trainable assistant");
    expect(open).not.toHaveBeenCalled();
  });

  it("distinguishes an empty branch from one without a trainable target", async () => {
    vi.spyOn(history, "loadSession").mockResolvedValue({ branchMarkers: true } as history.SessionRecord);
    const input = messages().map(message => ({ ...message, inherited: true as const }));
    const result = await exportCommand.execute("openai --branch-only", { ...context(input), currentSessionId: "branch" });
    expect(text(result)).toBe("No new branch messages to export.");
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["json jsonl", "jsonl --full", "json openai", "openai jsonl", "openai --full"])("rejects incompatible format combination %s", async (args) => {
    const result = text(await exportCommand.execute(args, context()));
    expect(result).toMatch(/Choose only one|JSONL already preserves/);
    expect(open).not.toHaveBeenCalled();
  });

  it("preserves and redacts reasoning in /export json", async () => {
    const input: Message[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", reasoning: "Check /home/ann/key sk-abcdefgh123456789", content: [{ type: "text", text: "ok" }] },
    ];
    await exportCommand.execute("json sanitize", context(input));
    expect(json().messages[1].reasoning).toBe("Check ~/key ***REDACTED***");
  });
});
