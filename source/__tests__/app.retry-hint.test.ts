import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import type { LLMProvider } from "../providers/types.js";
import type { DisplayMessage } from "../components/message-list.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";
import { stripAnsi } from "../utils/wrap-text.js";

vi.mock("../hooks/use-agent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/use-agent.js")>();
  return { ...actual, useAgent: vi.fn(actual.useAgent) };
});
vi.mock("../providers/registry.js", () => ({ createProvider: () => null }));
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: vi.fn() }));
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session") }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(async () => {}), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

beforeAll(() => setKeyLabelStyle({ platform: "pc", glyphs: true }));
afterAll(() => setKeyLabelStyle());

const config: AgavConfig = {
  provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000,
  maxIterations: 2, errorRetries: 0, permissionMode: "ask",
};
const messages: DisplayMessage[] = [{ id: "1", role: "user", content: "Fix the build" }];

describe("App retry shortcut hint", () => {
  it("shows the retry hint only for retryable turn errors when idle with an empty composer", async () => {
    const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 24, fd: 1, isTTY: true, write: () => true }) as unknown as typeof process.stdout;
    const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
    const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
    const stdoutSpy = vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
    const state = {
      messages,
      isLoading: false,
      toolCalls: [],
      subagentStates: [],
      loadedPlugins: [],
      mcpServers: [],
      mcpPromptCommands: [],
      skillCommands: [],
      agentCommands: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0 },
      error: null as string | null,
      errorRetryable: false,
      mcpAuthWarning: null,
      mcpStartupWarnings: [],
      pendingConfirmation: null,
    } as unknown as ReturnType<typeof useAgent>;
    const app = () => h(App, { config, keybindings: DEFAULT_KEYBINDINGS });
    const draw = (patch: Partial<typeof state> = {}) => {
      Object.assign(state, patch);
      vi.mocked(useAgent).mockReturnValue(state);
      ink.render(app());
    };
    const rows = () => stripAnsi((ink as unknown as { lastOutput: string }).lastOutput).split("\n");
    const noticeRow = () => rows().find(row => row.startsWith("Error")) ?? "";
    const key = (value: string) => stdin.emit("data", Buffer.from(value));

    try {
      // 1. Retryable failed turn shows the hint even for long provider errors.
      const longRateLimit = '429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of requests exceeded the limit"}}';
      draw({ error: longRateLimit, errorRetryable: true, isLoading: false });
      await vi.waitFor(() => {
        expect(noticeRow()).toContain("Error (Ctrl+R to retry)");
      });

      // 2. Non-retryable error (e.g. missing API key) omits the hint.
      draw({ error: "No LLM provider configured. Check your API key.", errorRetryable: false });
      await vi.waitFor(() => {
        expect(noticeRow()).toContain("No LLM provider configured");
        expect(noticeRow()).not.toContain("to retry");
      });

      // 3. Busy state omits the hint even if errorRetryable is true.
      draw({ error: "Request timed out", errorRetryable: true, isLoading: true });
      await vi.waitFor(() => {
        expect(noticeRow()).toContain("Request timed out");
        expect(noticeRow()).not.toContain("to retry");
      });

      // 4. Back to idle shows the hint again, then typing in composer hides it.
      draw({ error: "Request timed out", errorRetryable: true, isLoading: false });
      await vi.waitFor(() => {
        expect(noticeRow()).toContain("Error (Ctrl+R to retry): Request timed out");
      });
      key("draft");
      await vi.waitFor(() => {
        expect(rows().some(row => row.includes("draft"))).toBe(true);
        expect(noticeRow()).not.toContain("to retry");
      });

      // 5. Clearing the error (e.g. once another turn is sent) removes the notice.
      draw({ error: null, errorRetryable: false });
      await vi.waitFor(() => {
        expect(noticeRow()).toBe("");
      });
    } finally {
      ink.unmount();
      stdoutSpy.mockRestore();
    }
  });

  async function runTurnWithProvider(
    provider: LLMProvider,
    maxIterations = 2,
    run?: (agent: ReturnType<typeof useAgent>) => Promise<unknown>,
  ) {
    const actual = await vi.importActual<typeof import("../hooks/use-agent.js")>("../hooks/use-agent.js");
    const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 24, isTTY: true, write: () => true }) as unknown as NodeJS.WriteStream;
    const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null }) as unknown as NodeJS.ReadStream;
    let agent!: ReturnType<typeof useAgent>;
    function Harness() {
      agent = actual.useAgent(provider, { ...config, maxIterations, permissionMode: "auto-accept" });
      return null;
    }
    const instance = render(h(Harness), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
    await instance.waitUntilRenderFlush();
    agent.toolRegistry.register({
      schema: { name: "noop", description: "No-op", inputSchema: { type: "object", properties: {} } },
      execute: async () => ({ output: "ok", isError: false }),
    });
    try {
      if (run) {
        await run(agent);
      } else {
        await agent.submit("Fix the build");
      }
      await vi.waitFor(() => {
        expect(agent.isLoading).toBe(false);
        expect(agent.error).not.toBeNull();
      });
      return { error: agent.error, errorRetryable: agent.errorRetryable };
    } finally {
      instance.unmount();
    }
  }

  it("marks auth failures (rejected API key) as non-retryable", async () => {
    const provider: LLMProvider = {
      name: "mock",
      stream: async function* () {
        const err = Object.assign(new Error("Invalid API key"), { status: 401 });
        throw err;
      },
    };
    const result = await runTurnWithProvider(provider);
    expect(result.error).toContain("Invalid API key");
    expect(result.errorRetryable).toBe(false);
  });

  it("marks iterations_exhausted turns as non-retryable", async () => {
    const provider: LLMProvider = {
      name: "mock",
      stream: async function* () {
        yield { type: "tool_call_start" as const, toolCallId: "call", toolName: "noop" };
        yield { type: "tool_call_delta" as const, toolCallId: "call", argsJson: "{}" };
      },
    };
    const result = await runTurnWithProvider(provider, 1);
    expect(result.error).toBeTruthy();
    expect(result.errorRetryable).toBe(false);
  });

  it("marks failed skill invocations as non-retryable", async () => {
    const provider: LLMProvider = {
      name: "mock",
      stream: async function* () {
        throw new Error("Request timed out");
      },
    };
    const result = await runTurnWithProvider(provider, 2, (agent) =>
      agent.submit("Run skill prompt", undefined, "/review src", undefined, undefined, { name: "review", arguments: "src" }),
    );
    expect(result.error).toContain("Request timed out");
    expect(result.errorRetryable).toBe(false);
  });

  it("marks failed direct agent queries as non-retryable", async () => {
    const provider: LLMProvider = {
      name: "mock",
      stream: async function* () {
        throw new Error("Agent provider failed");
      },
    };
    const result = await runTurnWithProvider(provider, 2, (agent) =>
      agent.submitToAgent("reviewer", "check this", "/reviewer check this"),
    );
    expect(result.error).toBeTruthy();
    expect(result.errorRetryable).toBe(false);
  });

  it("marks transient turn errors as retryable", async () => {
    const provider: LLMProvider = {
      name: "mock",
      stream: async function* () {
        throw new Error("Request timed out");
      },
    };
    const result = await runTurnWithProvider(provider);
    expect(result.error).toContain("Request timed out");
    expect(result.errorRetryable).toBe(true);
  });
});
