import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as config from "../config/config.js";
import { formatMemoriesForPrompt, getProjectMemoryPath, loadMemories, saveMemory } from "../config/memory.js";

let root: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agav-memory-type-"));
  vi.spyOn(config, "getAgavDir").mockReturnValue(root);
  await saveMemory({ name: "other", description: "Another memory", type: "feedback", content: "Text" });
  const id = await saveMemory({ name: "edited", description: "Edited by hand", type: "user", content: "Text" });
  file = join(await getProjectMemoryPath(), `${id}.md`);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function editType(type: string): Promise<void> {
  const text = await readFile(file, "utf8");
  await writeFile(file, text.replace("type: user", `type: ${type}`));
  await loadMemories(true);
}

describe("the type of a memory file edited by hand", () => {
  it.each(["note", "User", ""])("puts a memory of unknown type %j in the project section of the prompt", async (type) => {
    await editType(type);
    const prompt = await formatMemoriesForPrompt();
    expect(prompt).toContain("**Project context:**\n- **edited**: Edited by hand");
    expect(prompt).toContain("**Feedback & corrections:**\n- **other**: Another memory");
  });

  it.each(['"user"', "'user'"])("reads the quoted type %s", async (type) => {
    await editType(type);
    expect(await formatMemoriesForPrompt()).toContain("**User context:**\n- **edited**: Edited by hand");
  });
});
