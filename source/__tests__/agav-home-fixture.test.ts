import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgavHomeFixture } from "./fixtures/agav-home.js";

const originalCwd = process.cwd();
const originalAnthropicKey = process.env.ANTHROPIC_API_KEY;
const originalOpenaiKey = process.env.OPENAI_API_KEY;

const fakeHome = await mkdtemp(join(tmpdir(), "agav-fixture-home-"));
const agavDir = join(fakeHome, ".agav");
const projectDir = join(fakeHome, "My Projects", "café repo");
await mkdir(projectDir, { recursive: true });
process.chdir(projectDir);
const activeProjectPath = process.cwd();

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, default: actual, homedir: () => fakeHome };
});

const { createAgavHome } = await import("./fixtures/agav-home.js");
const { loadConfig } = await import("../config/config.js");
const { listSessions } = await import("../config/history.js");
const { loadMemories } = await import("../config/memory.js");
const { readSessionTranscript } = await import("../config/session-transcript.js");
const { SessionRuntimeStore } = await import("../sessions/store.js");

let fixture: AgavHomeFixture;

beforeAll(async () => {
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  fixture = await createAgavHome(agavDir, { activeProjectPath });
});

afterAll(async () => {
  process.chdir(originalCwd);
  if (originalAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalAnthropicKey;
  if (originalOpenaiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalOpenaiKey;
  await rm(fakeHome, { recursive: true, force: true });
});

describe("agav-home fixture", () => {
  it("loads legacy and current sessions while skipping the corrupt history file", async () => {
    const sessions = await listSessions();
    expect(sessions.map((s) => s.id)).toEqual([fixture.currentSessionId, fixture.legacySessionId]);
    expect(sessions[0]?.cwd).toMatch(/ /);
    expect(sessions[0]?.cwd).toMatch(/[^\x00-\x7f]/);
    if (process.platform === "win32") {
      expect(sessions[0]?.cwd).toMatch(/^[A-Za-z]:\\/);
    }
    expect(sessions[1]?.updatedAt).toBeUndefined();
    expect(sessions[1]).not.toHaveProperty("version");
  });

  it("reads the valid runtime and its transcript while skipping the newer-version runtime", async () => {
    const store = new SessionRuntimeStore();
    const runtimes = await store.list();
    expect(runtimes.map((r) => r.id)).toEqual([fixture.runtimeIds.valid]);
    const transcript = await readSessionTranscript(runtimes[0]!);
    expect(transcript).toHaveLength(2);
    await expect(store.read(fixture.runtimeIds.newerVersion)).rejects.toThrow();
  });

  it("loads CRLF project memories and decrypts config keys without throwing", async () => {
    const memories = await loadMemories(true);
    expect(memories.map((m) => m.name)).toEqual(["conventions"]);
    expect(memories[0]?.content).toBe("Keep changes focused.");

    const cfg = await loadConfig({ writeTemplate: false });
    expect(cfg.anthropicApiKey).toBe(fixture.apiKeys.anthropic);
    expect(cfg.openaiApiKey).toBe(fixture.apiKeys.openai);
    const rawConfig = JSON.parse(await readFile(join(agavDir, "config.json"), "utf-8")) as Record<string, string>;
    expect(rawConfig.anthropicApiKey).toMatch(/^enc:/);
    expect(rawConfig.openaiApiKey).toMatch(/^enc:/);
  });

  it("populates CRLF files, extensions, missing-repo memories, and machine-specific folders", async () => {
    expect(await readFile(join(agavDir, "AGAV.md"), "utf-8")).toContain("\r\n");
    expect(existsSync(fixture.cwds.missing)).toBe(false);
    expect(existsSync(join(agavDir, "projects", fixture.projectHashes.withMetadata, "project.json"))).toBe(true);
    expect(existsSync(join(agavDir, "projects", fixture.projectHashes.plain, "memory", "notes.md"))).toBe(true);
    expect(existsSync(join(agavDir, "projects", fixture.projectHashes.missing, "memory", "legacy.md"))).toBe(true);
    for (const rel of [
      "keybindings.json",
      "prompt-history.json",
      "recent-models.json",
      join("skills", "sample-skill", "SKILL.md"),
      join("agents", "sample-agent", "AGENT.md"),
      join("plugins", "sample-plugin.mjs"),
      join("packages", "standalone", "releases", "0.3.0-beta.1", process.platform === "win32" ? "agav.exe" : "agav"),
      join("voice", "ggml-base.en-q5_1.bin"),
      join("background-jobs", "jobs", "placeholder-job", "job.json"),
    ]) {
      expect(existsSync(join(agavDir, rel)), rel).toBe(true);
    }
  });
});
