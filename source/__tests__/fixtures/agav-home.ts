import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Message } from "../../providers/types.js";
import type { SessionRuntimeRecord } from "../../sessions/store.js";
import { encrypt } from "../../utils/encrypt.js";

export interface AgavHomeOptions {
  platform?: NodeJS.Platform;
  /** Repo path recorded for the first project memory entry (with `project.json`). */
  activeProjectPath?: string;
  /** Plaintext values encrypted into `config.json` with the current keyring. */
  apiKeys?: { anthropic?: string; openai?: string };
}

export interface AgavHomeFixture {
  dir: string;
  legacySessionId: string;
  currentSessionId: string;
  corruptSessionFile: string;
  runtimeIds: { valid: string; newerVersion: string };
  projectHashes: { withMetadata: string; plain: string; missing: string };
  cwds: { spaced: string; other: string; missing: string };
  apiKeys: { anthropic: string; openai: string };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const projectHash = (projectPath: string) => sha256(projectPath).slice(0, 12);

function platformPaths(platform: NodeJS.Platform) {
  return platform === "win32"
    ? {
        spaced: "C:\\Users\\Dev User\\My Projects\\café app",
        other: "C:\\Users\\Dev User\\Work\\notes app",
        missing: "C:\\Users\\Dev User\\Deleted Repos\\old проект",
      }
    : {
        spaced: "/home/dev user/My Projects/café app",
        other: "/home/dev user/Work/notes app",
        missing: "/home/dev user/Deleted Repos/old проект",
      };
}

/** Populate `dir` with a realistic `~/.agav` tree including legacy, current, and broken entries. */
export async function createAgavHome(dir: string, options: AgavHomeOptions = {}): Promise<AgavHomeFixture> {
  const platform = options.platform ?? process.platform;
  const cwds = platformPaths(platform);
  const activeProjectPath = options.activeProjectPath ?? cwds.spaced;
  const apiKeys = {
    anthropic: options.apiKeys?.anthropic ?? "fixture-anthropic-value",
    openai: options.apiKeys?.openai ?? "fixture-openai-value",
  };
  const writeText = async (rel: string, content: string) => {
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf-8");
  };
  const writeJson = (rel: string, value: unknown) => writeText(rel, JSON.stringify(value, null, 2) + "\n");
  const writeMemory = async (hash: string, slug: string, description: string, type: string, body: string, eol = "\n") => {
    const base = join("projects", hash, "memory");
    await writeText(join(base, "MEMORY.md"), `# Memories${eol}${eol}- [${slug}](${slug}.md) — ${description}${eol}`);
    await writeText(join(base, `${slug}.md`), `---${eol}name: ${slug}${eol}description: ${description}${eol}metadata:${eol}  type: ${type}${eol}---${eol}${eol}${body}${eol}`);
  };

  const legacySessionId = "legacy-session";
  const currentSessionId = "current-session";
  const corruptSessionFile = "corrupt-session.json";
  const runtimeIds = { valid: "runtime-current", newerVersion: "runtime-v2" };
  const projectHashes = { withMetadata: projectHash(activeProjectPath), plain: projectHash(cwds.other), missing: projectHash(cwds.missing) };

  const prefixMessage: Message = { role: "user", content: [{ type: "text", text: "Earlier transcript turn" }] };
  const tailMessage: Message = { role: "assistant", content: [{ type: "text", text: "Latest runtime reply" }] };
  const transcriptRaw = JSON.stringify({ previous: undefined, message: prefixMessage });
  const transcriptHead = sha256(transcriptRaw);

  await writeJson(join("history", `${legacySessionId}.json`), {
    id: legacySessionId, title: "Legacy session", model: "claude-sonnet-4-20250514", provider: "anthropic",
    createdAt: "2024-03-15T10:00:00.000Z", cwd: cwds.missing, messages: [{ role: "user", content: [{ type: "text", text: "Old prompt" }] }],
  });
  await writeJson(join("history", `${currentSessionId}.json`), {
    version: 1, id: currentSessionId, title: "Current session", model: "claude-sonnet-4-20250514", provider: "anthropic",
    createdAt: "2025-02-01T09:00:00.000Z", updatedAt: "2025-02-01T10:00:00.000Z", cwd: cwds.spaced, messages: [prefixMessage, tailMessage],
  });
  await writeText(join("history", corruptSessionFile), "{not valid json\r\n");

  const validRuntime: SessionRuntimeRecord = {
    version: 1, id: runtimeIds.valid, generation: "gen-current", cwd: cwds.spaced, model: "claude-sonnet-4-20250514", provider: "anthropic",
    permissionMode: "ask", backgroundPermissionMode: "ask", sandboxRequired: false, title: "Runtime session", status: "completed",
    messages: [tailMessage], transcriptHead, transcriptTailStart: 0, transcriptComplete: true,
    createdAt: "2025-02-02T09:00:00.000Z", updatedAt: "2025-02-02T10:00:00.000Z",
  };
  await writeText(join("session-runtimes", ".transcripts", runtimeIds.valid, transcriptHead), transcriptRaw);
  await writeJson(join("session-runtimes", runtimeIds.valid, "runtime.json"), validRuntime);
  await writeJson(join("session-runtimes", runtimeIds.newerVersion, "runtime.json"), {
    ...validRuntime, version: 2, id: runtimeIds.newerVersion, generation: "gen-v2", cwd: cwds.missing,
  });

  await writeJson(join("projects", projectHashes.withMetadata, "project.json"), { v: 1, path: activeProjectPath, updatedAt: "2025-02-01T10:00:00.000Z" });
  await writeMemory(projectHashes.withMetadata, "conventions", "Repo rules", "project", "Keep changes focused.", "\r\n");
  await writeMemory(projectHashes.plain, "notes", "General notes", "reference", "Second project memory.");
  await writeMemory(projectHashes.missing, "legacy", "Archived notes", "project", "Repo no longer exists.");

  await writeJson("config.json", {
    provider: "anthropic", model: "claude-sonnet-4-20250514", effort: "medium", permissionMode: "ask",
    anthropicApiKey: encrypt(apiKeys.anthropic), openaiApiKey: encrypt(apiKeys.openai),
  });
  await writeText("AGAV.md", "# Global instructions\r\nPrefer concise answers.\r\n");
  await writeJson("keybindings.json", { toggleThinking: ["ctrl+t"] });
  await writeJson("prompt-history.json", ["fix the failing test", "explain src/main.ts"]);
  await writeJson("recent-models.json", [{ provider: "anthropic", id: "claude-sonnet-4-20250514" }]);

  await writeText(join("skills", "sample-skill", "SKILL.md"), "---\nname: sample-skill\ndescription: Example user skill\n---\n\nRun checks before replying.\n");
  await writeText(join("agents", "sample-agent", "AGENT.md"), "---\nname: sample-agent\ndescription: Example user agent\nversion: 1.0.0\n---\n\nYou help inspect files.\n");
  await writeJson(join("agents", "registry.json"), {
    agents: { "sample-agent": { name: "sample-agent", enabled: true, installedAt: "2025-01-01T00:00:00.000Z", version: "1.0.0" } },
  });
  await writeText(
    join("plugins", "sample-plugin.mjs"),
    'export default { schema: { name: "sample_tool", description: "Sample plugin", inputSchema: { type: "object", properties: {} } }, execute: async () => ({ output: "ok", isError: false }) };\n',
  );

  await writeText(join("packages", "standalone", "releases", "0.3.0-beta.1", platform === "win32" ? "agav.exe" : "agav"), "placeholder-binary");
  await writeText(join("voice", "ggml-base.en-q5_1.bin"), "placeholder-voice-model");
  await writeText(join("background-jobs", "jobs", "placeholder-job", "job.json"), "{}\n");

  return { dir, legacySessionId, currentSessionId, corruptSessionFile, runtimeIds, projectHashes, cwds, apiKeys };
}
