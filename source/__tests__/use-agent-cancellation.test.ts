import { EventEmitter } from "node:events";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import { RetryProvider } from "../providers/retry.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";

// Exercise the real agent loop and retry backoff; isolate only session side effects.
vi.mock("../config/history.js", () => ({ saveSession: vi.fn() }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn() }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

describe("useAgent cancellation", () => {
  it("does not show a hard error when retry backoff is cancelled", async () => {
    let attempts = 0;
    const inner: LLMProvider = { name: "mock", stream: async function* () {
      attempts++;
      throw Object.assign(new Error("Rate limited"), { status: 429 });
    } };
    const stdout = new EventEmitter() as NodeJS.WriteStream;
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
    let agent: ReturnType<typeof useAgent>;
    const provider = new RetryProvider(inner);
    function App() {
      agent = useAgent(provider, { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 1, permissionMode: "auto-accept" });
      return null;
    }
    const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
    try {
      await instance.waitUntilRenderFlush();
      await agent!.submit("hello");
      await vi.waitFor(() => expect(agent!.retryStatus).toMatchObject({ reason: "Rate limited", attempt: 2, maxAttempts: 6 }));
      expect(attempts).toBe(1);
      expect(agent!.isLoading).toBe(true);
      expect(agent!.messages.filter(message => message.isError)).toEqual([]);
      agent!.cancel();
      await vi.waitFor(() => expect(agent!.isLoading).toBe(false));
      expect(agent!.retryStatus).toBeNull();
      expect(agent!.messages.some(message => message.content.includes("Retrying"))).toBe(false);
      expect(attempts).toBe(1);
      expect(agent!.messages.filter(message => message.isError)).toEqual([]);
    } finally {
      instance.unmount();
    }
  });

  it.each([
    { kind: "stream_error", withText: true, withTool: true },
    { kind: "thrown_error", withText: true, withTool: true },
    { kind: "stream_error", withText: false, withTool: false },
    { kind: "thrown_error", withText: false, withTool: false },
    { kind: "manual_cancel", withText: true, withTool: true },
    { kind: "manual_cancel", withText: false, withTool: false },
  ] as const)(
    "preserves streamed text once without blank messages or unfinished tool calls ($kind, withText=$withText)",
    async ({ kind, withText, withTool }) => {
      const toolExecute = vi.fn(async () => ({ output: "should not run", isError: false }));
      const provider: LLMProvider = {
        name: "mock",
        stream: (params: StreamParams) =>
          (async function* (): AsyncGenerator<StreamEvent> {
            if (withText) yield { type: "text_delta", text: "Partial reply" };
            if (withTool) {
              yield { type: "tool_call_start", toolCallId: "call_1", toolName: "echo_tool" };
              yield { type: "tool_call_delta", toolCallId: "call_1", argsJson: '{"x":' };
            }
            if (kind === "stream_error") {
              yield { type: "error", error: new Error("Stream failed") };
              return;
            }
            if (kind === "thrown_error") {
              throw new Error("Stream threw");
            }
            await new Promise<void>((_, reject) => {
              if (params.signal?.aborted) return reject(new Error("Aborted"));
              params.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
            });
          })(),
      };
      const stdout = new EventEmitter() as NodeJS.WriteStream;
      Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
      const stdin = new EventEmitter() as NodeJS.ReadStream;
      Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
      let agent: ReturnType<typeof useAgent>;
      function App() {
        agent = useAgent(provider, { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "auto-accept" });
        return null;
      }
      const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
      try {
        await instance.waitUntilRenderFlush();
        agent!.toolRegistry.register({
          schema: { name: "echo_tool", description: "echo", inputSchema: { type: "object", properties: {} } },
          execute: toolExecute,
        });
        await agent!.submit("hello");
        if (kind === "manual_cancel") {
          if (withText) {
            await vi.waitFor(() => expect(agent!.streamingText).toBe("Partial reply"));
          } else {
            await vi.waitFor(() => expect(agent!.isLoading).toBe(true));
          }
          agent!.cancel();
          await vi.waitFor(() => expect(agent!.isLoading).toBe(false));
        } else {
          await vi.waitFor(() => expect(agent!.messages.some(m => m.isError) && !agent!.isLoading).toBe(true));
        }

        const assistants = agent!.messages.filter(m => m.role === "assistant");
        const errors = agent!.messages.filter(m => m.isError);
        if (withText) {
          expect(assistants).toHaveLength(1);
          expect(assistants[0]!.content).toBe(
            kind === "manual_cancel" ? "Partial reply\n\n*(cancelled)*" : "Partial reply",
          );
        } else {
          expect(assistants).toHaveLength(0);
        }
        if (kind === "manual_cancel") {
          expect(errors).toEqual([]);
        } else {
          expect(errors).toHaveLength(1);
          expect(errors[0]!.content).toContain(kind === "stream_error" ? "Stream failed" : "Stream threw");
          expect(agent!.error).toBe(kind === "stream_error" ? "Stream failed" : "Stream threw");
        }
        expect(agent!.streamingText).toBe("");
        expect(agent!.toolCalls).toEqual([]);
        expect(toolExecute).not.toHaveBeenCalled();
        const convBlocks = agent!.conversation.getMessages().flatMap(m => m.content);
        expect(convBlocks.some(b => b.type === "tool_use")).toBe(false);
      } finally {
        instance.unmount();
      }
    },
  );

  it("keeps a display-only entry in its place among conversation messages across refreshDisplay()", async () => {
    const provider: LLMProvider = {
      name: "mock",
      async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };
    const stdout = new EventEmitter() as NodeJS.WriteStream;
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
    let agent: ReturnType<typeof useAgent>;
    function App() {
      agent = useAgent(provider, { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "auto-accept" });
      return null;
    }
    const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });

    try {
      await instance.waitUntilRenderFlush();
      agent!.conversation.addUserMessage("one");
      agent!.conversation.addAssistantMessage([{ type: "text", text: "reply one" }]);
      agent!.addDisplayMessage({ id: "shell-1", role: "tool", toolName: "shell", toolDisplayName: "!ls", content: "ls output" });
      agent!.conversation.addUserMessage("two");
      agent!.conversation.addAssistantMessage([{ type: "text", text: "reply two" }]);

      agent!.refreshDisplay(); // what /model does
      await instance.waitUntilRenderFlush();
      expect(agent!.messages.map(m => m.content)).toEqual(["one", "reply one", "ls output", "two", "reply two"]);
    } finally {
      instance.unmount();
    }
  });

  it("preserves display-only entries across refreshDisplay() and clears them on clearMessages() / loadSession()", async () => {
    const provider: LLMProvider = {
      name: "mock",
      async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };
    const stdout = new EventEmitter() as NodeJS.WriteStream;
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
    let agent: ReturnType<typeof useAgent>;
    function App() {
      agent = useAgent(provider, { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 0, permissionMode: "auto-accept" });
      return null;
    }
    const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });

    try {
      await instance.waitUntilRenderFlush();
      agent!.addDisplayMessage({
        id: "watch-1",
        role: "tool",
        toolName: "watch",
        toolDisplayName: "/watch · a.ts changed → npm test",
        content: "failed with exit code 1",
        isError: true,
      });
      await instance.waitUntilRenderFlush();
      expect(agent!.messages.map(m => m.id)).toContain("watch-1");

      agent!.refreshDisplay();
      await instance.waitUntilRenderFlush();
      expect(agent!.messages.map(m => m.id)).toContain("watch-1");

      agent!.loadSession({
        id: "other-session",
        title: "Other",
        name: "Other",
        cwd: "/tmp",
        provider: "anthropic",
        model: "mock",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        messages: [],
      });
      await instance.waitUntilRenderFlush();
      expect(agent!.messages.map(m => m.id)).not.toContain("watch-1");

      agent!.addDisplayMessage({
        id: "shell-1",
        role: "tool",
        toolName: "shell",
        toolDisplayName: "!ls",
        content: "ok",
      });
      await instance.waitUntilRenderFlush();
      expect(agent!.messages.map(m => m.id)).toContain("shell-1");

      agent!.clearMessages();
      await instance.waitUntilRenderFlush();
      expect(agent!.messages.map(m => m.id)).not.toContain("shell-1");
    } finally {
      instance.unmount();
    }
  });
});
