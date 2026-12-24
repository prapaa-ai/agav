import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { debugCommand } from "../commands/debug.js";
import type { CommandContext } from "../commands/types.js";
import type { AgavConfig } from "../config/config.js";

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/config.js")>(),
  getAgavDir: () => home.dir,
}));
vi.mock("../config/memory.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/memory.js")>(),
  loadMemories: async () => [],
}));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));
vi.mock("../agent/planner.js", () => ({ setPlanScope: vi.fn(), ensurePlanFile: async () => {}, clearPlan: async () => {}, loadPlan: async () => null, prunePlans: async () => {}, isPlanActive: () => false }));

const tool = (name: string) =>
  `{ schema: { name: "${name}", description: "", inputSchema: {} }, execute: async () => ({ output: "", isError: false }) }`;

async function writePlugins(files: Record<string, string>) {
  await mkdir(join(home.dir, "plugins"));
  for (const [file, source] of Object.entries(files)) await writeFile(join(home.dir, "plugins", file), source);
}

beforeEach(async () => {
  home.dir = await mkdtemp(join(tmpdir(), "agav-plugins-"));
  vi.resetModules();
});
afterEach(async () => {
  await rm(home.dir, { recursive: true, force: true });
});

describe("loadPlugins", () => {
  const load = async () => (await import("../plugins/loader.js")).loadPlugins();

  it("returns the valid tools and the reason each other file failed", async () => {
    await writePlugins({
      "a-single.mjs": `export default ${tool("single")};`,
      "b-list.js": `export const tools = [${tool("one")}, ${tool("two")}];`,
      "c-throws.mjs": `throw new Error("missing API key");`,
      "d-empty.mjs": `export const helper = 1;`,
      "e-invalid-list.mjs": `export const tools = [{ schema: {} }];`,
      "f-syntax.mjs": `export default {`,
      "notes.txt": "not a plugin",
    });
    const { tools, failures } = await load();
    expect(tools.map(({ schema }) => schema.name)).toEqual(["single", "one", "two"]);
    expect(failures).toEqual([
      { file: "c-throws.mjs", error: "missing API key" },
      { file: "d-empty.mjs", error: "no valid tool export" },
      { file: "e-invalid-list.mjs", error: "no valid tool export" },
      { file: "f-syntax.mjs", error: expect.stringMatching(/\S/) },
    ]);
  });

  it("reports nothing without a plugins directory", async () => {
    expect(await load()).toEqual({ tools: [], failures: [] });
  });
});

it("shows only registered plugin tools as loaded and lists the others in /debug", async () => {
  await writePlugins({
    "clash.mjs": `export default ${tool("read_file")};`,
    "good.mjs": `export default ${tool("run_count")};`,
    "throws.mjs": `throw new Error("missing API key");`,
  });
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 80, rows: 24, write: () => true }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  // The loader reads the plugins path when it is imported, so import after writing the files.
  const { useAgent } = await import("../hooks/use-agent.js");
  const { default: render } = await import("../ink/render.js");
  let agent!: ReturnType<typeof useAgent>;
  function App() { agent = useAgent(null, { model: "mock" } as AgavConfig); return null; }
  const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  try {
    await vi.waitFor(() => expect(agent.loadedPlugins).toEqual(["run_count"]), { timeout: 10_000 });
    expect(agent.pluginFailures).toEqual([
      "throws.mjs: missing API key",
      "read_file: conflicts with a built-in tool",
    ]);
    const { loadedPlugins, pluginFailures, tokenUsage, conversation } = agent;
    const result = await debugCommand.execute("", {
      conversation,
      getDebugState: () => ({ tokenUsage, loadedPlugins, pluginFailures, mcpServers: [], mcpResources: 0, mcpPrompts: 0 }),
    } as unknown as CommandContext);
    expect((result as { text: string }).text).toContain([
      "Loaded plugins:",
      "  - run_count",
      "Failed plugins:",
      "  - throws.mjs: missing API key",
      "  - read_file: conflicts with a built-in tool",
    ].join("\n"));
  } finally {
    instance.unmount();
  }
});
