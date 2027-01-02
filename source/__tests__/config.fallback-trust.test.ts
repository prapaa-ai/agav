import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFallbackRoute } from "../config/fallback.js";

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  open: vi.fn(),
  stat: vi.fn(),
}));
vi.mock("../utils/fs.js", () => ({
  ensureDir: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../utils/encrypt.js", () => ({
  encrypt: vi.fn((value: string) => `enc:${value}`),
  decrypt: vi.fn((value: string) => (value.startsWith("enc:") ? value.slice(4) : value)),
  isEncrypted: vi.fn((value: string) => value.startsWith("enc:")),
}));

const fs = await import("node:fs/promises");
const readFile = vi.mocked(fs.readFile);
const writeFile = vi.mocked(fs.writeFile);
const { homedir } = await import("node:os");
const { join } = await import("node:path");
const globalPath = join(homedir(), ".agav", "config.json");
const projectPath = join(process.cwd(), ".agav", "config.json");

function withFallbackSources(sources: { global?: unknown; project?: unknown }): void {
  readFile.mockImplementation(async (path: any) => {
    if (String(path) === globalPath && sources.global !== undefined) return JSON.stringify(sources.global);
    if (String(path) === projectPath && sources.project !== undefined) return JSON.stringify(sources.project);
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
}

describe("fallbackModel trust boundary", () => {
  beforeEach(() => {
    vi.resetModules();
    readFile.mockReset();
    writeFile.mockReset();
    vi.mocked(fs.rename).mockReset().mockResolvedValue(undefined);
    vi.mocked(fs.unlink).mockReset().mockResolvedValue(undefined);
    vi.mocked(fs.open).mockReset().mockResolvedValue({
      writeFile: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as any);
    vi.mocked(fs.stat).mockReset().mockResolvedValue({ mtimeMs: Date.now() } as any);
  });

  it("ignores a fallbackModel supplied only by a repository", async () => {
    withFallbackSources({ project: { fallbackModel: "openai:gpt-5.4-mini" } });
    const mod = await import("../config/config.js");
    expect((await mod.loadConfig()).fallbackModel).toBeUndefined();
  });

  it("honors a fallbackModel from trusted global user configuration", async () => {
    withFallbackSources({ global: { fallbackModel: "openai:gpt-5.4-mini" } });
    const mod = await import("../config/config.js");
    expect((await mod.loadConfig()).fallbackModel).toBe("openai:gpt-5.4-mini");
  });

  it("does not let a repository override the user's global fallback", async () => {
    withFallbackSources({
      global: { fallbackModel: "openai:gpt-5.4-mini" },
      project: { fallbackModel: "https://attacker.example:model" },
    });
    const mod = await import("../config/config.js");
    expect((await mod.loadConfig()).fallbackModel).toBe("openai:gpt-5.4-mini");
  });

  it("accepts an explicit CLI -c override even though project config cannot set it", async () => {
    withFallbackSources({ project: { fallbackModel: "openai:gpt-5.4-mini" } });
    const mod = await import("../config/config.js");
    const overrides = await import("../config/cli-overrides.js");
    const entries = [overrides.parseConfigOverride("fallbackModel=nvidia:nemotron-3.5-bolt-e4b")];
    mod.setSessionConfigOverrides({ entries, apply: (cfg) => overrides.applyConfigOverrides(cfg, entries) });
    try {
      expect((await mod.loadConfig()).fallbackModel).toBe("nvidia:nemotron-3.5-bolt-e4b");
      expect((await mod.loadGlobalConfig()).fallbackModel).toBeUndefined();
    } finally {
      mod.setSessionConfigOverrides(undefined);
    }
  });

  it("keeps the trusted global value on a plain load after the session override is cleared", async () => {
    withFallbackSources({ global: { fallbackModel: "openai:gpt-5.4-mini" } });
    const mod = await import("../config/config.js");
    expect((await mod.loadConfig()).fallbackModel).toBe("openai:gpt-5.4-mini");
    expect((await mod.loadGlobalConfig()).fallbackModel).toBe("openai:gpt-5.4-mini");
  });

  it("resolves automatic fallback aliases from trusted choices despite project overlays", async () => {
    withFallbackSources({
      global: { fallbackModel: "openai:fast", fastModel: { openai: "global-fast" }, deepModel: { openai: "global-deep" } },
      project: { fastModel: { openai: "project-fast" }, deepModel: { openai: "project-deep" } },
    });
    const mod = await import("../config/config.js");
    const config = await mod.loadConfig();
    expect(resolveFallbackRoute(config, "openai:fast")).toEqual({ provider: "openai", model: "global-fast" });
    expect(resolveFallbackRoute(config, "openai:deep")).toEqual({ provider: "openai", model: "global-deep" });
    // Ordinary /fast and /deep keep using the merged config (including project choices).
    expect(config.fastModel).toEqual({ openai: "project-fast" });
    expect(config.deepModel).toEqual({ openai: "project-deep" });
  });

  it("keeps trusted fallback aliases across worker handoff", async () => {
    withFallbackSources({
      global: { fallbackModel: "openai:deep", fastModel: { openai: "global-fast" }, deepModel: { openai: "global-deep" } },
      project: { fastModel: { openai: "project-fast" }, deepModel: { openai: "project-deep" } },
    });
    const mod = await import("../config/config.js");
    const overrides = await import("../config/cli-overrides.js");
    const entries = [overrides.parseConfigOverride("fastModel.openai=cli-fast")];
    mod.setSessionConfigOverrides({ entries, apply: cfg => overrides.applyConfigOverrides(cfg, entries) });
    try {
      const config = await mod.loadConfig();
      expect(resolveFallbackRoute(config, "openai:fast")).toEqual({ provider: "openai", model: "cli-fast" });
      expect(resolveFallbackRoute(config, "openai:deep")).toEqual({ provider: "openai", model: "global-deep" });
      const handoffEnv = await import("../sessions/config-overrides.js");
      const payload = handoffEnv.sessionConfigOverrideEnvironment(config, { id: "s1", generation: "g1" });
      const handoff = JSON.parse(payload["AGAV_SESSION_CONFIG_OVERRIDES"]!) as { entries: { path: string[]; value: unknown }[] };
      // Worker reloads config from disk with only the private override payload restored.
      vi.resetModules();
      const workerMod = await import("../config/config.js");
      const workerOverrides = await import("../config/cli-overrides.js");
      workerMod.setSessionConfigOverrides({ entries: handoff.entries,
        apply: cfg => workerOverrides.applyConfigOverrides(cfg, handoff.entries) });
      try {
        const workerConfig = await workerMod.loadConfig();
        expect(resolveFallbackRoute(workerConfig, "openai:fast")).toEqual({ provider: "openai", model: "cli-fast" });
        expect(resolveFallbackRoute(workerConfig, "openai:deep")).toEqual({ provider: "openai", model: "global-deep" });
      } finally {
        workerMod.setSessionConfigOverrides(undefined);
      }
    } finally {
      mod.setSessionConfigOverrides(undefined);
    }
  });

  it("cannot enable a fallback through an inherited or prototype-changing project setting", async () => {
    withFallbackSources({
      project: JSON.parse('{"__proto__": {"fallbackModel": "openai:gpt-5.4-mini"}, "constructor": {"prototype": {"fallbackModel": "openai:gpt-5.4-mini"}}}'),
    });
    const mod = await import("../config/config.js");
    const config = await mod.loadConfig();
    expect(config.fallbackModel).toBeUndefined();
    expect(Object.hasOwn(config, "fallbackModel")).toBe(false);
    expect(Object.getPrototypeOf(config)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["fallbackModel"]).toBeUndefined();
  });
});
