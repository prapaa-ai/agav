import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createElement, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import StreamingResponse, { formatRetryStatus } from "../components/streaming-response.js";
import { Lexer } from "marked";
import render from "../ink/render.js";
import Ink from "../ink/ink.js";
import { stripAnsi } from "../utils/wrap-text.js";
import { terminalRelativePaths } from "../utils/display-path.js";

vi.mock("../utils/display-path.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/display-path.js")>();
  return { ...actual, terminalRelativePaths: vi.fn(actual.terminalRelativePaths) };
});

async function expectResponse(props: Partial<ComponentProps<typeof StreamingResponse>>, expected: string) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const instance = render(createElement(StreamingResponse, {
    text: "", thinkingText: "x".repeat(1234), isLoading: true, ...props,
  }), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false });
  try {
    await vi.waitFor(() => {
      expect(output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")).toContain(expected);
    });
  } finally {
    instance.unmount();
  }
}

it.each([
  [{ thinkingShortcut: "Ctrl+T" }, "Thinking (1,234 chars) · Ctrl+T to show"],
  [{ thinkingShortcut: "Ctrl+G", showThinking: true }, "Thinking (1,234 chars) · Ctrl+G to hide"],
  [{ thinkingShortcut: "" }, "Thinking (1,234 chars)..."],
  [{ thinkingShortcut: "Ctrl+T", isPaused: true }, "Paused (1234 chars)..."],
  [{ thinkingShortcut: "Ctrl+T", thinkingText: "" }, "Thinking..."],
])("renders the thinking state for %j", async (props, expected) => {
  await expectResponse(props, expected);
});

it("re-renders only the growing end of a long streamed reply", async () => {
  const blocks = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of the reply, with **bold** text and enough words to fill the line.\n\n- point ${i}\n\n`);
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const element = (text: string) => createElement(StreamingResponse, { text, thinkingText: "", isLoading: true });
  const instance = render(element(""), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false });
  const lexed = vi.spyOn(Lexer, "lex");
  try {
    let text = "";
    for (const block of blocks) {
      text += block;
      lexed.mockClear();
      instance.rerender(element(text));
      await instance.waitUntilRenderFlush();
    }
    expect(text.length).toBeGreaterThan(3000);
    const lastUpdate = lexed.mock.calls.reduce((sum, [source]) => sum + source.length, 0);
    expect(lastUpdate).toBeGreaterThan(0);
    expect(lastUpdate).toBeLessThan(text.length / 4);
    await vi.waitFor(() => {
      expect(output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")).toContain("• point 39");
    });
  } finally {
    lexed.mockRestore();
    instance.unmount();
  }
});

it("formats a retry as one line with the seconds left", () => {
  const retry = { reason: "Overloaded\n{\"type\":\"overloaded_error\"}", attempt: 2, maxAttempts: 6, retryAt: 10_000 };
  expect(formatRetryStatus(retry, 6_000)).toBe("Retrying in 4s... (attempt 2/6) · Request failed: Overloaded");
  expect(formatRetryStatus(retry, 9_001)).toBe("Retrying in 1s... (attempt 2/6) · Request failed: Overloaded");
  expect(formatRetryStatus(retry, 10_000)).toBe("Retrying... (attempt 2/6) · Request failed: Overloaded");
  expect(formatRetryStatus(retry, 12_000)).toBe("Retrying... (attempt 2/6) · Request failed: Overloaded");
});

it.each([
  ["", "Unknown error"],
  ["\n  \nService Unavailable\ndetails", "Service Unavailable"],
])("uses the first non-empty line of the reason %j", (reason, shown) => {
  const retry = { reason, attempt: 2, maxAttempts: 6, retryAt: 10_000 };
  expect(formatRetryStatus(retry, 10_000)).toBe(`Retrying... (attempt 2/6) · Request failed: ${shown}`);
});

it("counts the retry down on one line in place of the thinking line", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24, isTTY: true });
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout: stdout as unknown as NodeJS.WriteStream, stderr: stdout as unknown as NodeJS.WriteStream, stdin, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  const rows = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput).split("\n").map(row => row.trim()).filter(Boolean);
  const show = (retry: ComponentProps<typeof StreamingResponse>["retry"], isPaused = false) =>
    ink.render(createElement(StreamingResponse, { text: "", thinkingText: "", isLoading: true, retry, isPaused }));
  const retry = { reason: "Rate limited", attempt: 2, maxAttempts: 4, retryAt: Date.now() + 2_500 };
  try {
    show(retry);
    await vi.waitFor(() => expect(rows()).toEqual([expect.stringMatching(/Retrying in 3s\.\.\. \(attempt 2\/4\) · Request failed: Rate limited$/)]));
    // Redrawn by the line's own timer, without a new retry event.
    await vi.waitFor(() => expect(rows()).toEqual([expect.stringMatching(/Retrying in 2s\.\.\. \(attempt 2\/4\) · Request failed: Rate limited$/)]), { timeout: 2_000 });
    show({ ...retry, attempt: 3, retryAt: Date.now() + 3_500 });
    await vi.waitFor(() => expect(rows()).toEqual([expect.stringMatching(/Retrying in 4s\.\.\. \(attempt 3\/4\) · Request failed: Rate limited$/)]));
    // A long provider error is cut at the row end without losing the countdown.
    const reason = `529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_${"x".repeat(80)}"}`;
    show({ ...retry, reason, retryAt: Date.now() + 4_500 });
    await vi.waitFor(() => expect(rows()).toEqual([expect.stringMatching(/Retrying in 5s\.\.\. \(attempt 2\/4\) · Request failed: 529 \{/)]));
    expect(rows()[0]!.length).toBeLessThanOrEqual(100);
    // Pausing during the wait keeps the paused marker on the retry line.
    show({ ...retry, retryAt: Date.now() + 4_500 }, true);
    await vi.waitFor(() => expect(rows()).toEqual([expect.stringMatching(/^⏸ Retrying in 5s\.\.\. \(attempt 2\/4\)/)]));
    show(null);
    await vi.waitFor(() => expect(rows()).toEqual([expect.stringMatching(/Thinking\.\.\.$/)]));
  } finally {
    ink.unmount();
  }
});

it.each(["reply", "thinking"])("reflows unchanged streaming %s on terminal resize", async (kind) => {
  const formula = String.raw`\[\boxed{12345678901234567890}\]`;
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows: 24, isTTY: true });
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const original = process.stdout.columns;
  const instance = render(null, { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false });
  const renderAt = async (columns: number) => {
    // Ink lays out the frame using stdout; Markdown reads process.stdout directly.
    stdout.columns = columns;
    process.stdout.columns = columns;
    output = "";
    instance.rerender(createElement(StreamingResponse, {
      text: kind === "reply" ? formula : "", thinkingText: kind === "thinking" ? formula : "",
      isLoading: true, showThinking: true, isPaused: true,
    }));
    await instance.waitUntilRenderFlush();
    return stripAnsi(output);
  };
  try {
    expect(await renderAt(60)).toContain("│ 12345678901234567890 │");
    expect(await renderAt(26)).toContain("[12345678901234567890]");
    expect(await renderAt(60)).toContain("│ 12345678901234567890 │");
  } finally {
    process.stdout.columns = original;
    instance.unmount();
  }
});

it("keeps matrix brackets aligned at the start of a streaming reply", async () => {
  const text = String.raw`\[\begin{bmatrix}1&2\\3&4\end{bmatrix}\]`;
  await expectResponse({ text }, "  ⎡ 1  2 ⎤\n  ⎣ 3  4 ⎦");
});

it("formats reasoning only while its preview is visible", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const element = (props: Partial<ComponentProps<typeof StreamingResponse>>) => createElement(StreamingResponse, {
    text: "", thinkingText: "", isLoading: true, showThinking: false, ...props,
  });
  const instance = render(element({}), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false });
  const lexed = vi.spyOn(Lexer, "lex");
  const latest = `${"x".repeat(1200)} latest **reasoning**`;
  const show = async (props: Partial<ComponentProps<typeof StreamingResponse>>) => {
    output = "";
    instance.rerender(element(props));
    await instance.waitUntilRenderFlush();
    return stripAnsi(output);
  };
  try {
    await show({ thinkingText: "early reasoning" });
    expect(await show({ thinkingText: latest })).toContain(`(${latest.length.toLocaleString("en-US")} chars)`);
    expect(lexed).not.toHaveBeenCalled();

    expect(await show({ thinkingText: latest, showThinking: true })).toContain("latest reasoning");
    expect(lexed).toHaveBeenCalled();

    lexed.mockClear();
    await show({ thinkingText: `${latest} more`, showThinking: false });
    expect(lexed).not.toHaveBeenCalled();
  } finally {
    lexed.mockRestore();
    instance.unmount();
  }
});

it.each([
  ["the preview is toggled off", { showThinking: false }],
  ["a reply is streaming", { text: "Reply text" }],
  ["loading has finished", { isLoading: false }],
])("does not format reasoning while %s", async (state, hidden) => {
  // Unique per case: renderMarkdown caches by text, so a repeat would skip the lexer.
  const marker = `Reasoning while ${state}`;
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  const element = (props: Partial<ComponentProps<typeof StreamingResponse>>) => createElement(StreamingResponse, {
    text: "", thinkingText: marker, isLoading: true, showThinking: true, ...props,
  });
  const lexed = vi.spyOn(Lexer, "lex");
  const paths = vi.mocked(terminalRelativePaths);
  paths.mockClear();
  const formatted = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.some(([source]) => String(source).includes(marker));
  const instance = render(element(hidden), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false });
  try {
    await instance.waitUntilRenderFlush();
    expect(formatted(paths)).toBe(false);
    expect(formatted(lexed)).toBe(false);

    // The same marker reaches both formatters once the preview is visible.
    instance.rerender(element({}));
    await instance.waitUntilRenderFlush();
    expect(formatted(paths)).toBe(true);
    expect(formatted(lexed)).toBe(true);
  } finally {
    lexed.mockRestore();
    instance.unmount();
  }
});
