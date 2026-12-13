import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, parseArgs } from "../main.js";
import { loadConfig, type AgavConfig } from "../config/config.js";
import { createProvider } from "../providers/registry.js";

vi.mock("../config/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/config.js")>(),
  loadConfig: vi.fn(),
}));
vi.mock("../config/keybindings.js", () => ({ setKeyHintCapabilities: () => {}, loadKeybindings: vi.fn(async () => ({})) }));
vi.mock("../config/theme.js", () => ({ loadTheme: vi.fn() }));
vi.mock("../config/history.js", () => ({ findLatestSession: vi.fn(async () => null) }));
vi.mock("../config/org-config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/org-config.js")>(),
  loadOrgPolicy: vi.fn(async () => ({})),
}));
vi.mock("../providers/registry.js", () => ({ createProvider: vi.fn() }));
vi.mock("../utils/auto-update.js", () => ({ checkAndUpdate: vi.fn() }));
vi.mock("../utils/temp-output.js", () => ({ tempOutputManager: { pruneStale: vi.fn() } }));

const originalArgv = process.argv;
const exitError = new Error("process exited");
const providerReached = new Error("provider reached");
let config: AgavConfig;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(process, "exit").mockImplementation(() => { throw exitError; });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  config = {
    provider: "anthropic", model: "configured-model", anthropicApiKey: "test-key",
    effort: "medium", maxTokens: 1024, maxIterations: 37, errorRetries: 1,
    permissionMode: "ask", systemPrompt: "test prompt",
  };
  vi.mocked(loadConfig).mockResolvedValue(config);
  vi.mocked(createProvider).mockImplementation(() => { throw providerReached; });
});
afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

const invalidValues = ["", " ", "0", "00000", "65536", "70000", "-1", "+80", "11434oops", "11434=extra",
  "1.5", "1e3", "0x50", "abc", "1 2", "9007199254740993"];

describe("--ollama-port validation", () => {
  describe.each(["space", "equals"])("%s form", (form) => {
    const args = (value: string) => form === "space" ? ["--ollama-port", value] : [`--ollama-port=${value}`];

    it.each([["1", 1], ["11434", 11434], [" 8080 ", 8080], ["011434", 11434], ["65535", 65535]] as const)(
      "accepts %j", (value, expected) => {
        expect(parseArgs(args(value)).ollamaPort).toBe(expected);
        expect(process.exit).not.toHaveBeenCalled();
      },
    );

    it.each(invalidValues)("rejects %j with an actionable error", (value) => {
      expect(() => parseArgs(args(value))).toThrow(exitError);
      expect(process.exit).toHaveBeenCalledWith(1);
      expect(process.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("--ollama-port must be a port number from 1 to 65535"),
      );
    });
  });

  it.each([["--ollama-port"], ["--ollama-port", "--help"]])("rejects a missing value: %j", (...args) => {
    expect(() => parseArgs(args)).toThrow(exitError);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining("--ollama-port"));
  });

  it.each(["1", "11434", "65535"])("accepts -c ollamaPort=%s", (value) => {
    expect(parseArgs(["-c", `ollamaPort=${value}`]).configOverrides)
      .toEqual([{ path: ["ollamaPort"], value: Number(value) }]);
  });

  it.each(invalidValues)("rejects -c ollamaPort=%j", (value) => {
    expect(() => parseArgs(["-c", `ollamaPort=${value}`])).toThrow(exitError);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining("-c ollamaPort must be a port number from 1 to 65535"),
    );
  });

  it("keeps config/env < -c < --ollama-port precedence", async () => {
    for (const [args, expected] of [
      [[], 12345],
      [["-c", "ollamaPort=2222"], 2222],
      [["-c", "ollamaPort=2222", "--ollama-port", "3333"], 3333],
      [["--ollama-port=4444"], 4444],
    ] as const) {
      config.ollamaPort = 12345;
      process.argv = [process.execPath, "agav", "run", "hello", ...args];
      await expect(main()).rejects.toThrow(providerReached);
      expect(createProvider).toHaveBeenLastCalledWith(expect.objectContaining({ ollamaPort: expected }));
    }
  });

  it.each([["--ollama-port", "11434oops"], ["--ollama-port=0"], ["-c", "ollamaPort=0"]])(
    "fails before loading config or starting a provider: %j", async (...args) => {
      process.argv = [process.execPath, "agav", "run", "hello", ...args];
      await expect(main()).rejects.toThrow(exitError);
      expect(loadConfig).not.toHaveBeenCalled();
      expect(createProvider).not.toHaveBeenCalled();
    },
  );
});
