import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../main.js";
import { getSessionConfigOverridePaths, loadConfig, setSessionConfigOverrides, type AgavConfig } from "../config/config.js";
import { sessionConfigOverrideEnvironment } from "../sessions/config-overrides.js";
import { loadOrgPolicy } from "../config/org-config.js";
import { createProvider } from "../providers/registry.js";

vi.mock("../config/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/config.js")>(),
  loadConfig: vi.fn(),
}));
vi.mock("../cli/workflows-cli.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../cli/workflows-cli.js")>(),
  runWorkflowsCli: vi.fn(async () => 0),
}));
vi.mock("../sessions/history.js", () => ({
  listResumableSessions: vi.fn(async () => []),
  loadResumableSession: vi.fn(async () => undefined),
}));
vi.mock("../config/keybindings.js", () => ({ setKeyHintCapabilities: () => {}, loadKeybindings: vi.fn(async () => ({})) }));
vi.mock("../config/theme.js", () => ({ loadTheme: vi.fn() }));
vi.mock("../config/history.js", () => ({ listSessions: vi.fn(async () => []), findLatestSession: vi.fn(async () => null), loadSession: vi.fn() }));
vi.mock("../providers/registry.js", () => ({ createProvider: vi.fn() }));
vi.mock("../utils/auto-update.js", () => ({ checkAndUpdate: vi.fn() }));
vi.mock("../utils/temp-output.js", () => ({ tempOutputManager: { pruneStale: vi.fn() } }));
vi.mock("../config/org-config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/org-config.js")>(),
  loadOrgPolicy: vi.fn(async () => ({})),
}));

const originalArgv = process.argv;
const exitError = new Error("process exited");
const providerReached = new Error("provider reached");
let config: AgavConfig;

function stderr(): string {
  return vi.mocked(process.stderr.write).mock.calls.map(call => String(call[0])).join("");
}

beforeEach(() => {
  vi.clearAllMocks();
  setSessionConfigOverrides(undefined);
  process.argv = [process.execPath, "agav"];
  vi.spyOn(process, "exit").mockImplementation(() => { throw exitError; });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  config = {
    provider: "anthropic", model: "mock", anthropicApiKey: "test-key", openaiApiKey: "test-key",
    effort: "medium", maxTokens: 1024, maxIterations: 37, errorRetries: 1,
    permissionMode: "ask", systemPrompt: "test prompt", fallbackModel: "anthropic:deep-model",
  };
  vi.mocked(loadConfig).mockResolvedValue(config);
  vi.mocked(loadOrgPolicy).mockResolvedValue({});
  vi.mocked(createProvider).mockImplementation(() => { throw providerReached; });
});
afterEach(() => {
  process.argv = originalArgv;
  setSessionConfigOverrides(undefined);
  vi.restoreAllMocks();
});

describe("--fallback-model CLI flags", () => {
  it("suggests --fallback-model for a misspelled flag", async () => {
    process.argv = [process.execPath, "agav", "--fallbak-model", "openai:backup"];
    await expect(main()).rejects.toBe(exitError);
    expect(stderr()).toContain("Did you mean --fallback-model?");
    expect(createProvider).not.toHaveBeenCalled();
  });

  it("keeps misspelled flags literal after --", async () => {
    process.argv = [process.execPath, "agav", "run", "--", "--fallbak-model", "openai:backup"];
    await expect(main()).rejects.toBe(providerReached);
    expect(stderr()).not.toContain("Did you mean");
    expect(createProvider).toHaveBeenCalled();
  });

  it("registers the dedicated flag as a session-only overlay", async () => {
    process.argv = [process.execPath, "agav", "-P", "hello", "--fallback-model", "openai:backup"];
    await expect(main()).rejects.toBe(providerReached);
    expect(createProvider).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackModel: "openai:backup" }));
    expect(getSessionConfigOverridePaths()).toContainEqual(["fallbackModel"]);
    const payload = sessionConfigOverrideEnvironment(config, { id: "s1", generation: "g1" });
    expect(JSON.parse(payload["AGAV_SESSION_CONFIG_OVERRIDES"]!).entries).toContainEqual({
      path: ["fallbackModel"], value: "openai:backup",
    });
  });

  it("wins over a conflicting saved value and -c without persisting it", async () => {
    process.argv = [process.execPath, "agav", "-P", "hello", "-c", "fallbackModel=anthropic:from-config", "--fallback-model=openai:backup"];
    await expect(main()).rejects.toBe(providerReached);
    expect(createProvider).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackModel: "openai:backup" }));
    expect(getSessionConfigOverridePaths().filter(path => path[0] === "fallbackModel")).toHaveLength(2);
    const stored = sessionConfigOverrideEnvironment(config, { id: "s1", generation: "g1" });
    const entries = JSON.parse(stored["AGAV_SESSION_CONFIG_OVERRIDES"]!).entries as { path: string[]; value: unknown }[];
    expect(entries.filter(entry => entry.path[0] === "fallbackModel").at(-1)).toEqual({
      path: ["fallbackModel"], value: "openai:backup",
    });
    expect(entries.some(entry => entry.value === "anthropic:from-config")).toBe(false);
  });
});
