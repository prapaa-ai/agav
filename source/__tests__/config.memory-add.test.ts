import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as config from "../config/config.js";
import { getProjectMemoryPath, loadMemories } from "../config/memory.js";
import { memoryCommand } from "../commands/memory.js";
import { memoryTool } from "../tools/memory.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agav-memory-add-"));
  vi.spyOn(config, "getAgavDir").mockReturnValue(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const add = (text: string) =>
  memoryCommand.execute("add " + text, {} as Parameters<typeof memoryCommand.execute>[1]);

describe("memory writes", () => {
  it("keeps colliding notes, returns the selected name and reuses identical content", async () => {
    const slug = "a".repeat(30);
    for (const [text, suffix] of [["one", ""], ["two", "-2"], ["three", "-3"], ["two", "-2"]]) {
      expect(await add(slug + text)).toMatchObject({ text: "Saved memory: " + slug + suffix });
    }
    const entries = await loadMemories(true);
    expect(entries.map(m => m.content)).toEqual(["one", "two", "three"].map(t => slug + t));
    const index = await readFile(join(await getProjectMemoryPath(), "MEMORY.md"), "utf8");
    expect(index).toContain(`[${slug}-2](${slug}-2.md)`);
  });

  it("uses nonempty names for non-ASCII notes", async () => {
    await add("朝の予定");
    await add("夕方の予定");
    const entries = await loadMemories(true);
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry.name).toMatch(/^memory-\d{8}-\d{6}(-\d+)?$/);
  });

  it("keeps the index separate from a note named memory", async () => {
    await add("memory");
    const [entry] = await loadMemories(true);
    expect(entry?.content).toBe("memory");
    expect(entry?.name).toMatch(/^memory-/);
    const index = await readFile(join(await getProjectMemoryPath(), "MEMORY.md"), "utf8");
    expect(index).toContain(`[${entry.name}](${entry.name}.md)`);
  });

  it("reports an intentional replacement by the tool", async () => {
    const input = { name: "tests", type: "project", description: "Test command", content: "npm test" };
    expect((await memoryTool.execute(input)).output).toBe("Memory saved: tests (tests)");
    expect((await memoryTool.execute({ ...input, content: "pnpm test" })).output).toBe("Updated memory tests");
    expect((await loadMemories(true)).map(m => m.content)).toEqual(["pnpm test"]);
  });
});
