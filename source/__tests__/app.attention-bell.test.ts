import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../app.js";
import Ink from "../ink/ink.js";
import { ConfirmationQueue } from "../agent/confirmation-queue.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig, AttentionBellMode } from "../config/config.js";
import type { LLMProvider, StreamEvent, StreamParams } from "../providers/types.js";
import { createTerminalBell, createTerminalTitle } from "../utils/terminal-title.js";

const boundary = vi.hoisted(() => ({
  agent: undefined as ReturnType<typeof import("../hooks/use-agent.js").useAgent> | undefined,
  provider: undefined as import("../providers/types.js").LLMProvider | undefined,
  prompt: undefined as { onSubmit: (text: string) => Promise<void> } | undefined,
  queue: undefined as ConfirmationQueue | undefined,
}));

vi.mock("../hooks/use-agent.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../hooks/use-agent.js")>();
  return {
    ...original,
    useAgent: (_provider: unknown, ...rest: any[]) => {
      boundary.agent = (original.useAgent as any)(boundary.provider, ...rest);
      return boundary.agent;
    },
  };
});
vi.mock("../components/input-prompt.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../components/input-prompt.js")>(),
  default: (props: any) => { boundary.prompt = props; return null; },
}));
vi.mock("../hooks/use-paste-handler.js", () => ({ useClipboardImageDetector: () => {} }));
vi.mock("../config/history.js", () => ({ saveSession: vi.fn(async () => "session"), saveSessionDraft: vi.fn(async () => {}) }));
vi.mock("../config/session-state.js", () => ({ saveSessionState: vi.fn(async () => {}) }));
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [], buildSkillCatalog: () => "" }));
vi.mock("../agents/loader.js", () => ({ loadAgents: async () => [], getCachedAgents: () => [], setCachedAgents: vi.fn() }));
vi.mock("../utils/system-prompt.js", () => ({ refreshStableContext: async () => "", refreshVolatileContext: async () => ({ context: "" }), formatTurnContext: () => "" }));
vi.mock("../agent/planner.js", () => ({ shouldAutoPlan: () => false, savePlan: vi.fn(async () => {}), loadPlan: async () => null, clearPlan: vi.fn(async () => {}), isPlanActive: () => false, setPlanScope: vi.fn(), adoptPlanScope: vi.fn(), prunePlans: async () => {}, formatPlanForPrompt: () => "", ensurePlanFile: async () => {} }));

let ink: Ink | undefined;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  boundary.agent?.cancel();
  ink?.unmount();
  ink = undefined;
  boundary.agent = undefined;
  boundary.prompt = undefined;
  boundary.provider = undefined;
  boundary.queue = undefined;
});

function fakeTitleStream(isTTY = true) {
  const writes: string[] = [];
  const stream = {
    isTTY,
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return {
    writes,
    stream,
    bells: () => writes.filter((chunk) => chunk === "\x07").length,
  };
}

function mountApp(
  provider: LLMProvider,
  options: { attentionBell?: AttentionBellMode; terminalTitle?: boolean; streamTTY?: boolean } = {},
) {
  boundary.agent = undefined;
  boundary.prompt = undefined;
  boundary.queue = undefined;
  const originalBind = ConfirmationQueue.prototype.bind;
  vi.spyOn(ConfirmationQueue.prototype, "bind").mockImplementation(function (this: ConfirmationQueue, ...args) {
    boundary.queue = this;
    return originalBind.apply(this, args);
  });

  boundary.provider = provider;
  const titleTarget = fakeTitleStream(options.streamTTY ?? true);
  const terminalTitle = createTerminalTitle(titleTarget.stream, options.terminalTitle, { TERM: "xterm-256color" });
  const terminalBell = createTerminalBell(titleTarget.stream);

  const inkStdout = Object.assign(new EventEmitter(), {
    columns: 120, rows: 30, fd: 1, isTTY: true, write: () => true,
  }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null,
  }) as unknown as NodeJS.ReadStream;

  ink = new Ink({
    stdout: inkStdout, stdin, stderr: inkStdout,
    patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30,
  });

  const config: AgavConfig = {
    provider: "anthropic",
    model: "mock",
    effort: "low",
    maxTokens: 1000,
    maxIterations: 5,
    errorRetries: 0,
    permissionMode: "ask",
    systemPrompt: "You are Agav.",
    terminalTitle: options.terminalTitle,
    attentionBell: options.attentionBell,
  };

  ink.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS, terminalTitle, terminalBell }));
  return {
    bells: titleTarget.bells,
    writes: titleTarget.writes,
    agent: () => boundary.agent!,
    queue: () => boundary.queue!,
  };
}

function scriptedProvider(streams: ((params: StreamParams) => AsyncGenerator<StreamEvent>)[]): LLMProvider {
  return {
    name: "mock",
    stream: (params) => streams.shift()!(params),
  };
}

async function* toolCall(id: string, name: string, input: Record<string, unknown>): AsyncGenerator<StreamEvent> {
  yield { type: "tool_call_start", toolCallId: id, toolName: name };
  yield { type: "tool_call_delta", toolCallId: id, argsJson: JSON.stringify(input) };
  yield { type: "message_end", stopReason: "tool_use" };
}

async function* reply(text: string): AsyncGenerator<StreamEvent> {
  yield { type: "text_delta", text };
  yield { type: "message_end", stopReason: "end_turn" };
}

describe("attentionBell", () => {
  it("never rings by default", async () => {
    const ui = mountApp(scriptedProvider([() => reply("ok")]));
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
    const pending = ui.queue().enqueue({ toolName: "write_file", input: { path: "a.txt" } });
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.toolName).toBe("write_file"));
    await ink!.waitUntilRenderFlush();
    expect(ui.bells()).toBe(0);
    ui.agent().confirmTool("no", ui.agent().pendingConfirmation!);
    expect(await pending).toBe("no");
  });

  it("rings once in 'approvals' mode when confirmation becomes pending, not for items queued behind it", async () => {
    const ui = mountApp(scriptedProvider([() => reply("ok")]), { attentionBell: "approvals" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
    expect(ui.bells()).toBe(0);

    // Enqueue 2 confirmations back-to-back: the first enters "confirm", the
    // second sits queued behind it.
    const first = ui.queue().enqueue({ toolName: "write_file", input: { path: "a.txt" } });
    const second = ui.queue().enqueue({ toolName: "write_file", input: { path: "b.txt" } });
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.toolName).toBe("write_file"));
    await vi.waitFor(() => expect(ui.bells()).toBe(1));

    // Answering the first advances immediately to the queued second item without
    // leaving "confirm", so the bell must not ring again.
    ui.agent().confirmTool("yes", ui.agent().pendingConfirmation!);
    expect(await first).toBe("yes");
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.input).toEqual({ path: "b.txt" }));
    await ink!.waitUntilRenderFlush();
    expect(ui.bells()).toBe(1);

    // Resolving the last item leaves "confirm".
    ui.agent().confirmTool("yes", ui.agent().pendingConfirmation!);
    expect(await second).toBe("yes");
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation).toBeNull());
    expect(ui.bells()).toBe(1);

    // Right after the user answered, a new confirmation needs no bell...
    const third = ui.queue().enqueue({ toolName: "write_file", input: { path: "c.txt" } });
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.input).toEqual({ path: "c.txt" }));
    await ink!.waitUntilRenderFlush();
    expect(ui.bells()).toBe(1);
    ui.agent().confirmTool("yes", ui.agent().pendingConfirmation!);
    expect(await third).toBe("yes");
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation).toBeNull());

    // ...but one that arrives after a while, when they may have left, rings again.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11_000);
    const fourth = ui.queue().enqueue({ toolName: "write_file", input: { path: "d.txt" } });
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.input).toEqual({ path: "d.txt" }));
    await vi.waitFor(() => expect(ui.bells()).toBe(2));
    ui.agent().confirmTool("no", ui.agent().pendingConfirmation!);
    expect(await fourth).toBe("no");
  });

  it("rings once for a response whose tool calls are confirmed one after another", async () => {
    async function* threeWrites(): AsyncGenerator<StreamEvent> {
      for (const n of [1, 2, 3]) {
        yield { type: "tool_call_start", toolCallId: `call_${n}`, toolName: "write_file" };
        yield { type: "tool_call_delta", toolCallId: `call_${n}`, argsJson: JSON.stringify({ path: `f${n}.txt`, content: "x" }) };
      }
      yield { type: "message_end", stopReason: "tool_use" };
    }
    const ui = mountApp(scriptedProvider([() => threeWrites(), () => reply("Done.")]), { attentionBell: "approvals" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());

    const run = ui.agent().submit("write three files");
    const prompts: string[] = [];
    for (let answered = 0; answered < 3; answered++) {
      await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.toolName).toBe("write_file"));
      prompts.push(String(ui.agent().pendingConfirmation!.input.path));
      await ink!.waitUntilRenderFlush();
      ui.agent().confirmTool("no", ui.agent().pendingConfirmation!);
      await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.input.path).not.toBe(prompts.at(-1)));
    }
    await run;
    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    expect(prompts).toEqual(["f1.txt", "f2.txt", "f3.txt"]);
    expect(ui.bells()).toBe(1);
  });

  it("rings on real tool-call approval during a turn", async () => {
    const ui = mountApp(scriptedProvider([
      () => toolCall("call_1", "write_file", { path: "test.txt", content: "hi" }),
      () => reply("Done."),
    ]), { attentionBell: "approvals" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());

    const run = ui.agent().submit("write a file");
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation?.toolName).toBe("write_file"));
    await vi.waitFor(() => expect(ui.bells()).toBe(1));

    ui.agent().confirmTool("no", ui.agent().pendingConfirmation!);
    await run;
    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    expect(ui.bells()).toBe(1);
  });

  it("still rings on approvals when terminalTitle is false", async () => {
    const noTitle = mountApp(scriptedProvider([() => reply("ok")]), { terminalTitle: false, attentionBell: "approvals" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
    const p1 = noTitle.queue().enqueue({ toolName: "write_file", input: { path: "a.txt" } });
    await vi.waitFor(() => expect(noTitle.bells()).toBe(1));
    noTitle.agent().confirmTool("no", noTitle.agent().pendingConfirmation!);
    await p1;
  });

  it("never rings when stream is not a TTY", async () => {
    const nonTty = mountApp(scriptedProvider([() => reply("ok")]), { streamTTY: false, attentionBell: "always" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
    const p2 = nonTty.queue().enqueue({ toolName: "write_file", input: { path: "b.txt" } });
    await vi.waitFor(() => expect(nonTty.agent().pendingConfirmation).not.toBeNull());
    await ink!.waitUntilRenderFlush();
    expect(nonTty.writes).toEqual([]);
    nonTty.agent().confirmTool("no", nonTty.agent().pendingConfirmation!);
    await p2;
  });

  it("rings on >30s turn completion and failure only when set to 'always'", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    // 'always': 30_000 ms (not > 30s) does not ring; 31_000 ms completion rings; 31_000 ms failure rings.
    const uiAlways = mountApp(scriptedProvider([
      () => reply("fast"),
      async function* () {
        now += 31_000;
        yield* reply("slow");
      },
      async function* () {
        now += 31_000;
        throw new Error("boom");
      },
    ]), { attentionBell: "always" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());

    // Turn 1: exactly 30_000 ms -> no ring.
    const pFast = uiAlways.agent().submit("t1");
    now += 30_000;
    await pFast;
    await vi.waitFor(() => expect(uiAlways.agent().isLoading).toBe(false));
    await ink!.waitUntilRenderFlush();
    expect(uiAlways.bells()).toBe(0);

    // Turn 2: 31_000 ms completion -> rings once.
    await uiAlways.agent().submit("t2");
    await vi.waitFor(() => expect(uiAlways.agent().isLoading).toBe(false));
    await vi.waitFor(() => expect(uiAlways.bells()).toBe(1));

    // Turn 3: 31_000 ms failure -> rings once more.
    await uiAlways.agent().submit("t3");
    await vi.waitFor(() => expect(uiAlways.agent().isLoading).toBe(false));
    await vi.waitFor(() => expect(uiAlways.bells()).toBe(2));

    uiAlways.agent().cancel();
    ink?.unmount();
    ink = undefined;

    // 'approvals': >30s turn does NOT ring.
    const uiApprovals = mountApp(scriptedProvider([
      async function* () {
        now += 35_000;
        yield* reply("slow");
      },
    ]), { attentionBell: "approvals" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
    await uiApprovals.agent().submit("t4");
    await vi.waitFor(() => expect(uiApprovals.agent().isLoading).toBe(false));
    await ink!.waitUntilRenderFlush();
    expect(uiApprovals.bells()).toBe(0);
  });

  it("does not ring in 'always' mode when a >30s turn is cancelled by the user", async () => {
    let now = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const ui = mountApp(scriptedProvider([
      async function* (params) {
        now += 35_000;
        yield { type: "text_delta", text: "working" };
        await new Promise<void>((_, reject) => {
          if (params.signal?.aborted) return reject(new Error("Aborted"));
          params.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
        });
      },
    ]), { attentionBell: "always" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());

    await ui.agent().submit("cancel-me");
    await vi.waitFor(() => expect(ui.agent().streamingText).toBe("working"));
    await ui.agent().cancel();
    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    await ink!.waitUntilRenderFlush();
    expect(ui.bells()).toBe(0);
  });

  it("never rings when set to 'off'", async () => {
    let now = 3_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const ui = mountApp(scriptedProvider([
      async function* () {
        now += 40_000;
        yield* reply("done");
      },
    ]), { attentionBell: "off" });
    await vi.waitFor(() => expect(boundary.prompt).toBeDefined());

    const p = ui.queue().enqueue({ toolName: "write_file", input: { path: "x" } });
    await vi.waitFor(() => expect(ui.agent().pendingConfirmation).not.toBeNull());
    ui.agent().confirmTool("no", ui.agent().pendingConfirmation!);
    await p;

    await ui.agent().submit("go");
    await vi.waitFor(() => expect(ui.agent().isLoading).toBe(false));
    await ink!.waitUntilRenderFlush();
    expect(ui.bells()).toBe(0);
  });
});
