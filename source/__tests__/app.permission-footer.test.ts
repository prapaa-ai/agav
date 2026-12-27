import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Ink from "../ink/ink.js";
import App from "../app.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";
import type { AgavConfig } from "../config/config.js";
import { stripAnsi } from "../utils/wrap-text.js";

const boundary = vi.hoisted(() => ({
  agent: undefined as ReturnType<typeof import("../hooks/use-agent.js").useAgent> | undefined,
  config: undefined as AgavConfig | undefined,
  prompt: undefined as any,
}));
// The real hook decides the effective mode; the footer only reads it.
vi.mock("../hooks/use-agent.js", async importOriginal => {
  const original = await importOriginal<typeof import("../hooks/use-agent.js")>();
  return { ...original, useAgent: (...args: Parameters<typeof original.useAgent>) => {
    boundary.config = args[1];
    boundary.agent = original.useAgent(...args);
    return boundary.agent;
  } };
});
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

const base: AgavConfig = { provider: "anthropic", model: "mock", effort: "low", maxTokens: 1000, maxIterations: 2, errorRetries: 1, permissionMode: "ask" };

let instance: Ink | undefined;
afterEach(() => { boundary.agent?.cancel(); instance?.unmount(); instance = undefined; boundary.prompt = undefined; });

async function mount(config: AgavConfig = base) {
  // Wide enough that the status line never wraps.
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 200, rows: 40, write: () => true }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null }) as unknown as NodeJS.ReadStream;
  instance = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  instance.render(h(App, { config, keybindings: DEFAULT_KEYBINDINGS }));
  await vi.waitFor(() => expect(boundary.prompt).toBeDefined());
  const rows = () => stripAnsi((instance as unknown as { lastOutput: string }).lastOutput).split("\n");
  const footer = () => rows().find(row => row.startsWith("anthropic/mock · ")) ?? "";
  const type = async (text: string) => {
    stdin.emit("data", text);
    await new Promise(resolve => setTimeout(resolve, 50));
    await instance!.waitUntilRenderFlush();
  };
  const command = async (text: string) => {
    await boundary.prompt.onSubmit(text);
    await instance!.waitUntilRenderFlush();
  };
  await vi.waitFor(() => expect(footer()).toContain("0 msgs"));
  return { rows, footer, type, command };
}

describe("footer permission segment", () => {
  it("is absent in ask mode and appears once an Always approval switches the session to auto-accept", async () => {
    const { rows, footer, type } = await mount();
    expect(footer()).not.toMatch(/ask|auto-accept|deny-writes/);

    const approval = boundary.agent!.requestConfirmation("write_file", { path: "first.txt", content: "x" });
    await vi.waitFor(() => expect(rows().join("\n")).toContain("first.txt"));
    await type("a");
    await expect(approval).resolves.toBe("always");

    await vi.waitFor(() => expect(footer()).toContain(" · auto-accept · sandbox: "));
    // The configured default did not change; only the session mode did.
    expect(boundary.config!.permissionMode).toBe("ask");
  });

  it("follows /permission both ways", async () => {
    const { footer, command } = await mount();
    await command("/permission deny-writes");
    await vi.waitFor(() => expect(footer()).toContain(" · deny-writes · sandbox: "));
    await command("/permission ask");
    await vi.waitFor(() => expect(footer()).not.toContain("deny-writes"));
    expect(footer()).not.toMatch(/\bask\b/);
  });

  it.each([
    ["shows the organization floor instead of a looser configured mode", "deny-writes", /· deny-writes · sandbox: /],
    ["stays empty when the floor clamps a configured auto-accept to ask", "ask", /0 tokens · sandbox: /],
  ] as const)("%s", async (_name, orgPermissionFloor, expected) => {
    const { footer } = await mount({ ...base, permissionMode: "auto-accept", orgPermissionFloor });
    expect(boundary.agent!.getEffectivePermissionMode()).toBe(orgPermissionFloor);
    expect(footer()).toMatch(expected);
    expect(footer()).not.toContain("auto-accept");
  });

  it("stays empty when the floor keeps an Always approval from widening the session", async () => {
    const { rows, footer, type } = await mount({ ...base, orgPermissionFloor: "ask" });
    const approval = boundary.agent!.requestConfirmation("write_file", { path: "first.txt", content: "x" });
    await vi.waitFor(() => expect(rows().join("\n")).toContain("first.txt"));
    await type("a");
    await expect(approval).resolves.toBe("always");
    await vi.waitFor(() => expect(rows().join("\n")).not.toContain("first.txt"));
    expect(footer()).toMatch(/0 tokens · sandbox: /);
  });
});
