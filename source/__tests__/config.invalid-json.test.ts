import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const root = await mkdtemp(join(tmpdir(), "agav-invalid-config-"));
const home = join(root, "home");
const project = join(root, "project");
const agavDir = join(home, ".agav");
const globalPath = join(agavDir, "config.json");
const projectPath = join(project, ".agav", "config.json");

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, default: actual, homedir: () => home };
});

type ConfigModule = typeof import("../config/config.js");
let config: ConfigModule;
// config.ts joins paths from process.cwd(), which resolves symlinks (macOS tmpdir).
let cwdProjectPath = projectPath;
const originalCwd = process.cwd();
const orgConfigEnv = process.env.AGAV_ORG_CONFIG;

/** A config a user broke by hand: one trailing comma on line 3. */
const TRAILING_COMMA = '{\n  "model": "my-model",\n  "maxTokens": 1234,\n}\n';

/** Names of the backup copies currently next to the global config. */
async function backups(): Promise<string[]> {
  return (await readdir(agavDir)).filter((name) => name.startsWith("config.json.bak-"));
}

beforeEach(async () => {
  await rm(root, { recursive: true, force: true });
  await mkdir(agavDir, { recursive: true });
  await mkdir(join(project, ".agav"), { recursive: true });
  process.chdir(project);
  cwdProjectPath = join(process.cwd(), ".agav", "config.json");
  // Keep a developer machine's org policy out of the loaded config.
  process.env.AGAV_ORG_CONFIG = join(root, "no-org-policy.json");
  vi.resetModules();
  config = await import("../config/config.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  if (orgConfigEnv === undefined) delete process.env.AGAV_ORG_CONFIG;
  else process.env.AGAV_ORG_CONFIG = orgConfigEnv;
});

afterAll(async () => { await rm(root, { recursive: true, force: true }); });

describe("loading an invalid config.json", () => {
  it("reports a global config with a trailing comma instead of silently ignoring it", async () => {
    await writeFile(globalPath, TRAILING_COMMA);

    const loaded = await config.loadConfig({ writeTemplate: false });

    // The broken file contributes nothing, exactly as before.
    expect(loaded.model).not.toBe("my-model");
    expect(loaded.maxTokens).not.toBe(1234);
    const problems = config.getConfigFileProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]!.path).toBe(globalPath);
    expect(problems[0]!.reason).toBe("expected a double-quoted property name at line 4 column 1");
  });

  it("stays silent when no config file exists", async () => {
    await config.loadConfig({ writeTemplate: false });
    expect(config.getConfigFileProblems()).toEqual([]);
    expect(config.formatConfigFileWarning(config.getConfigFileProblems())).toBeUndefined();
  });

  it("loads valid global and project configs as before, with nothing to report", async () => {
    await writeFile(globalPath, JSON.stringify({ model: "global-model", maxTokens: 1234 }));
    await writeFile(projectPath, JSON.stringify({ model: "project-model" }));

    const loaded = await config.loadConfig({ writeTemplate: false });

    expect(loaded.model).toBe("project-model");
    expect(loaded.maxTokens).toBe(1234);
    expect(config.getConfigFileProblems()).toEqual([]);
  });

  it("reports a broken project config, keeps the global one, and leaves the file untouched", async () => {
    await writeFile(globalPath, JSON.stringify({ model: "global-model" }));
    await writeFile(projectPath, TRAILING_COMMA);

    // writeTemplate defaults to true: the template refresh must not rewrite a broken file.
    const loaded = await config.loadConfig();

    expect(loaded.model).toBe("global-model");
    expect(config.getConfigFileProblems().map((problem) => problem.path)).toEqual([cwdProjectPath]);
    expect(await readFile(projectPath, "utf-8")).toBe(TRAILING_COMMA);
  });

  it("leaves a project config that is valid JSON but not an object untouched", async () => {
    await writeFile(projectPath, "[]");

    await config.loadConfig();

    expect(config.getConfigFileProblems()).toEqual([
      { path: cwdProjectPath, reason: "expected a JSON object at the top level" },
    ]);
    expect(await readFile(projectPath, "utf-8")).toBe("[]");
  });

  it("reports valid JSON that is not an object", async () => {
    await writeFile(globalPath, "[]");

    const loaded = await config.loadConfig({ writeTemplate: false });

    expect(loaded.provider).toBeTruthy();
    expect(config.getConfigFileProblems()).toEqual([
      { path: globalPath, reason: "expected a JSON object at the top level" },
    ]);
  });

  it("stops reporting a file once it has been repaired", async () => {
    await writeFile(globalPath, TRAILING_COMMA);
    await config.loadConfig({ writeTemplate: false });
    expect(config.getConfigFileProblems()).toHaveLength(1);

    await writeFile(globalPath, JSON.stringify({ model: "my-model" }));
    const loaded = await config.loadConfig({ writeTemplate: false });

    expect(loaded.model).toBe("my-model");
    expect(config.getConfigFileProblems()).toEqual([]);
  });

  it("reports a broken global config from loadGlobalConfig too", async () => {
    await writeFile(globalPath, TRAILING_COMMA);

    const loaded = await config.loadGlobalConfig();

    expect(loaded.model).not.toBe("my-model");
    expect(config.getConfigFileProblems().map((problem) => problem.path)).toEqual([globalPath]);
  });

  it("does not depend on the runtime's JSON.parse message for the position", async () => {
    await writeFile(globalPath, TRAILING_COMMA);
    // Bun and older Node report no line or column at all.
    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new SyntaxError("JSON Parse error: Property name must be a string literal");
    });

    await config.loadGlobalConfig();

    expect(config.getConfigFileProblems()[0]!.reason)
      .toBe("expected a double-quoted property name at line 4 column 1");
  });

  it("never quotes the file's contents, which may hold a credential", async () => {
    await writeFile(globalPath, '{\n  "openaiApiKey": sk-proj-abcdefgh123456\n}\n');

    await config.loadGlobalConfig();

    const reason = config.getConfigFileProblems()[0]!.reason;
    expect(reason).toBe("expected a value at line 2 column 19");
    expect(reason).not.toContain("sk-proj");
  });

  it.each([
    ['{"a": 1 "b": 2}', "expected ',' or '}' at line 1 column 9"],
    ['{"a" 1}', "expected ':' at line 1 column 6"],
    ['{"a": [1, 2', "expected ',' or ']' at line 1 column 12"],
    ['{"a": "unterminated', "expected a closing double quote at line 1 column 20"],
    ['{"a": "bad \\x escape"}', "expected a valid escape sequence at line 1 column 13"],
    ['{"a": 1} extra', "expected the end of the file at line 1 column 10"],
    ["", "expected a value at line 1 column 1"],
    ["{'a': 1}", "expected a double-quoted property name at line 1 column 2"],
  ])("explains %j", async (text, reason) => {
    await writeFile(globalPath, text);
    await config.loadGlobalConfig();
    expect(config.getConfigFileProblems()).toEqual([{ path: globalPath, reason }]);
  });

  it("accepts every JSON construct a valid config can contain", async () => {
    await writeFile(globalPath, '{ "a": [ ], "b": { }, "c": [true, false, null, -1.5e+3, "q\\"\\u00e9\\n"], "model": "my-model" }\n');
    const loaded = await config.loadGlobalConfig();
    expect(loaded.model).toBe("my-model");
    expect(config.getConfigFileProblems()).toEqual([]);
  });
});

describe("formatConfigFileWarning", () => {
  it("names the file and the parse error in one warning", () => {
    expect(config.formatConfigFileWarning([{ path: "/home/dev/.agav/config.json", reason: "bad comma (line 4 column 1)" }]))
      .toBe("Ignoring invalid config /home/dev/.agav/config.json: bad comma (line 4 column 1). Its settings are not applied until the JSON is fixed.");
  });

  it("covers several broken files in a single warning", () => {
    const warning = config.formatConfigFileWarning([
      { path: "/home/dev/.agav/config.json", reason: "first" },
      { path: "/work/app/.agav/config.json", reason: "second" },
    ]);
    expect(warning).toBe("Ignoring invalid config /home/dev/.agav/config.json: first; /work/app/.agav/config.json: second. Their settings are not applied until the JSON is fixed.");
  });
});

describe("saving over an invalid global config.json", () => {
  const layout = [{ id: "model" as const, enabled: true }];

  it("saveStatusBarLayout backs the broken file up before replacing it", async () => {
    await writeFile(globalPath, TRAILING_COMMA);

    const backupPath = await config.saveStatusBarLayout(layout);

    expect(backupPath).toMatch(/config\.json\.bak-\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
    expect(await readFile(backupPath!, "utf-8")).toBe(TRAILING_COMMA);
    expect(JSON.parse(await readFile(globalPath, "utf-8"))).toEqual({ statusBar: layout });
    expect(config.formatConfigBackupNotice(backupPath!)).toContain(basename(backupPath!));
  });

  it("keeps the backup private even when the broken file was world-readable", async () => {
    await writeFile(globalPath, TRAILING_COMMA, { mode: 0o644 });

    const backupPath = await config.saveStatusBarLayout(layout);

    // Windows has no POSIX permission bits to assert on.
    if (process.platform !== "win32") expect((await stat(backupPath!)).mode & 0o777).toBe(0o600);
  });

  it("copies the exact bytes, including ones that are not valid UTF-8", async () => {
    const bytes = Buffer.concat([Buffer.from('{ "model": "'), Buffer.from([0xff, 0xfe]), Buffer.from('", }')]);
    await writeFile(globalPath, bytes);

    const backupPath = await config.saveStatusBarLayout(layout);

    expect((await readFile(backupPath!)).equals(bytes)).toBe(true);
  });

  it("stops reporting the global config once a save has replaced it", async () => {
    await writeFile(globalPath, TRAILING_COMMA);
    await config.loadGlobalConfig();
    expect(config.getConfigFileProblems()).toHaveLength(1);

    await config.saveStatusBarLayout(layout);

    expect(config.getConfigFileProblems()).toEqual([]);
  });

  it("saveConfig backs the broken file up before replacing it", async () => {
    await writeFile(globalPath, TRAILING_COMMA);
    const loaded = await config.loadConfig({ writeTemplate: false });

    const backupPath = await config.saveConfig({ ...loaded, model: "new-model" });

    expect(await backups()).toHaveLength(1);
    expect(await readFile(backupPath!, "utf-8")).toBe(TRAILING_COMMA);
    expect(JSON.parse(await readFile(globalPath, "utf-8")).model).toBe("new-model");
  });

  it("leaves the broken file alone when the backup cannot be written", async () => {
    await writeFile(globalPath, TRAILING_COMMA);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T03:04:05.006Z"));
    // Something already sits where the backup would go; it must not be overwritten.
    const taken = join(agavDir, "config.json.bak-2026-01-02T03-04-05-006Z");
    await writeFile(taken, "earlier backup");

    await expect(config.saveStatusBarLayout(layout)).rejects.toThrow(/EEXIST/);

    expect(await readFile(taken, "utf-8")).toBe("earlier backup");
    expect(await readFile(globalPath, "utf-8")).toBe(TRAILING_COMMA);
  });

  it("makes no backup when the stored config is valid or missing", async () => {
    expect(await config.saveStatusBarLayout(layout)).toBeUndefined();
    expect(await config.saveStatusBarLayout(undefined)).toBeUndefined();
    const loaded = await config.loadConfig({ writeTemplate: false });
    expect(await config.saveConfig(loaded)).toBeUndefined();
    expect(await backups()).toEqual([]);
  });
});
