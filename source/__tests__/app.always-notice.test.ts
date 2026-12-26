import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Ink from "../ink/ink.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import type { LLMProvider } from "../providers/types.js";
import { stripAnsi } from "../utils/wrap-text.js";

type Agent = ReturnType<typeof import("../hooks/use-agent.js").useAgent>;
const boundary = vi.hoisted(() => ({
  provider: null as LLMProvider | null,
  agent: undefined as Agent | undefined,
  prompt: undefined as any,
  // Stands in for a prompt owned by an attached worker, which answers out of process.
  workerPrompt: undefined as Pick<Agent, "pendingConfirmation" | "confirmTool"> | undefined,
}));
// The real hook, queue and loop decide what an Always answer does.
vi.mock("../hooks/use-agent.js", async importOriginal => {
  const original = await importOriginal<typeof import("../hooks/use-agent.js")>();
  return { ...original, useAgent: (...args: Parameters<typeof original.useAgent>) => {
    boundary.agent = original.useAgent(...args);
    return boundary.workerPrompt ? { ...boundary.agent, ...boundary.workerPrompt } : boundary.agent;
  } };
});
vi.mock("../providers/registry.js", () => ({ createProvider: () => boundary.provider }));
// ToolConfirm still needs the module's helpers.
vi.mock("../components/input-prompt.js", async importOriginal => ({
  ...await importOriginal<typeof import("../components/input-prompt.js")>(),
  default: (props: any) => { boundary.prompt = props; return null; },
}));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session"), saveSessionDraft: vi.fn(async () => {}) }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(async () => {}), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

const SESSION_LABEL = "[A]lways (auto-accept this session)";
const ONCE_LABEL = "[A]lways (this call only: org policy)";
const NOTICE = "Auto-accept is on for this session. Turn it off with /permission ask.";
const base: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 3, errorRetries: 0, permissionMode: "ask" };

let instance: Ink | undefined;
afterEach(() => { boundary.agent?.cancel(); instance?.unmount(); instance = undefined; boundary.prompt = undefined; boundary.workerPrompt = undefined; });

async function mount(config: AgavConfig = base) {
  let completed = 0;
  let emitCall = true;
  // Each turn asks for one unknown (so confirmation-gated) tool, then finishes.
  boundary.provider = { name: "mock", async *stream() {
    if (emitCall) {
      emitCall = false;
      yield { type: "tool_call_start", toolCallId: "call", toolName: "fixture_generic" };
      yield { type: "tool_call_delta", toolCallId: "call", argsJson: "{}" };
      yield { type: "tool_call_end", toolCallId: "call" };
      yield { type: "message_end", stopReason: "tool_calls" };
    } else {
      emitCall = true;
      completed++;
      yield { type: "text_delta", text: "done" };
      yield { type: "message_end", stopReason: "end_turn" };
    }
  } };
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 100, rows: 40, write: () => true }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null }) as unknown as NodeJS.ReadStream;
  instance = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  instance.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  // The composer is not rendered while a prompt is displayed from the start.
  if (!boundary.workerPrompt) await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
  const rows = () => stripAnsi((instance as unknown as { lastOutput: string }).lastOutput).split("\n");
  const screen = () => rows().join("\n");
  const type = async (text: string) => {
    stdin.emit("data", text);
    await new Promise(resolve => setTimeout(resolve, 50));
    await instance!.waitUntilRenderFlush();
  };
  const submit = async (text: string) => {
    await boundary.prompt.onSubmit(text);
    await instance!.waitUntilRenderFlush();
  };
  const finished = (count: number) => vi.waitFor(() => { expect(completed).toBe(count); expect(boundary.agent!.isLoading).toBe(false); });
  // The prompt takes keys one tick after it is painted.
  const promptShown = async (label: string) => {
    await vi.waitFor(() => expect(screen()).toContain(label));
    await type("");
  };
  return { rows, screen, type, submit, finished, promptShown };
}

describe("Always in the tool approval prompt", () => {
  it("names its session scope, confirms auto-accept in one line, and /permission ask turns it off", async () => {
    const { rows, screen, type, submit, finished, promptShown } = await mount();
    await submit("first turn");
    await promptShown(SESSION_LABEL);
    expect(screen()).not.toContain(NOTICE);

    await type("a");
    await finished(1);
    await vi.waitFor(() => expect(rows().filter(row => row.includes("Auto-accept is on"))).toEqual([expect.stringContaining(NOTICE)]));
    expect(boundary.agent!.getEffectivePermissionMode()).toBe("auto-accept");

    // The session really is in auto-accept: the next gated call runs without asking.
    await submit("second turn");
    await finished(2);
    expect(boundary.agent!.pendingConfirmation).toBeNull();

    await submit("/permission ask");
    await vi.waitFor(() => expect(screen()).toContain("Permission mode changed to: ask"));
    await submit("third turn");
    await promptShown(SESSION_LABEL);
    await type("n");
    await finished(3);
  });

  it("shows no notice after a plain Yes", async () => {
    const { screen, type, submit, finished, promptShown } = await mount();
    await submit("first turn");
    await promptShown(SESSION_LABEL);
    await type("y");
    await finished(1);
    expect(screen()).not.toContain("Auto-accept is on");
    expect(boundary.agent!.getEffectivePermissionMode()).toBe("ask");
  });

  it("is labelled as a one-shot approval under an org floor that keeps asking, and acts as one", async () => {
    const { screen, type, submit, finished, promptShown } = await mount({ ...base, orgPermissionFloor: "ask" });
    await submit("first turn");
    await promptShown(ONCE_LABEL);
    expect(screen()).not.toContain("auto-accept this session");

    await type("a");
    await finished(1);
    expect(screen()).not.toContain("Auto-accept is on");
    expect(boundary.agent!.getEffectivePermissionMode()).toBe("ask");

    // The next gated call asks again.
    await submit("second turn");
    await promptShown(ONCE_LABEL);
    await type("n");
    await finished(2);
  });

  it.each([
    ["confirms an Always sent to an attached worker", base, "write_file", SESSION_LABEL, true],
    ["stays quiet when the org floor will make the worker approve once", { ...base, orgPermissionFloor: "ask" as const }, "write_file", ONCE_LABEL, false],
  ])("%s", async (_name, config, toolName, label, noticed) => {
    const confirmTool = vi.fn((choice: unknown) => choice) as unknown as Agent["confirmTool"];
    boundary.workerPrompt = { pendingConfirmation: { toolName, input: { path: "a.txt", content: "x" }, resolve: () => {} }, confirmTool };
    const { screen, type, promptShown } = await mount(config);
    await promptShown(label);
    await type("a");
    expect(confirmTool).toHaveBeenCalledExactlyOnceWith("always", boundary.workerPrompt.pendingConfirmation);
    expect(screen().includes(NOTICE)).toBe(noticed);
  });
});
