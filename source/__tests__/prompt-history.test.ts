import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../background-jobs/storage/atomic-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../background-jobs/storage/atomic-file.js")>();
  return { ...actual, writeAtomic: vi.fn(actual.writeAtomic) };
});

import { writeAtomic } from "../background-jobs/storage/atomic-file.js";
import { loadPromptHistory, savePromptHistory } from "../config/prompt-history.js";

let tempDir: string;
let historyFile: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "agav-prompt-history-test-"));
  historyFile = join(tempDir, "nested", "prompt-history.json");
  vi.clearAllMocks();
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("prompt-history", () => {
  it("merges prompts from separate sessions instead of overwriting the file", async () => {
    await savePromptHistory("shared-initial", historyFile);
    expect(await loadPromptHistory(historyFile)).toEqual(["shared-initial"]);

    // Session A writes a prompt, then Session B writes without having reloaded first
    const afterA = await savePromptHistory("from-session-a", historyFile);
    expect(afterA).toEqual(["shared-initial", "from-session-a"]);

    const afterB = await savePromptHistory("from-session-b", historyFile);
    expect(afterB).toEqual(["shared-initial", "from-session-a", "from-session-b"]);
    expect(await loadPromptHistory(historyFile)).toEqual([
      "shared-initial",
      "from-session-a",
      "from-session-b",
    ]);
  });

  it("drops an earlier duplicate and moves the prompt to the end", async () => {
    await savePromptHistory("first", historyFile);
    await savePromptHistory("second", historyFile);
    await savePromptHistory("third", historyFile);

    const merged = await savePromptHistory("first", historyFile);
    expect(merged).toEqual(["second", "third", "first"]);
    expect(await loadPromptHistory(historyFile)).toEqual(["second", "third", "first"]);
  });

  it("caps stored history to the most recent 500 entries", async () => {
    const initial = Array.from({ length: 500 }, (_, i) => `prompt-${i}`);
    await savePromptHistory(initial, historyFile);

    const merged = await savePromptHistory("prompt-500", historyFile);
    expect(merged).toHaveLength(500);
    expect(merged[0]).toBe("prompt-1");
    expect(merged.at(-1)).toBe("prompt-500");

    const loaded = await loadPromptHistory(historyFile);
    expect(loaded).toHaveLength(500);
    expect(loaded[0]).toBe("prompt-1");
    expect(loaded.at(-1)).toBe("prompt-500");
  });

  it("writes atomically via writeAtomic and leaves no temp files behind", async () => {
    await savePromptHistory("atomic-entry", historyFile);

    expect(writeAtomic).toHaveBeenCalledTimes(1);
    expect(writeAtomic).toHaveBeenCalledWith(historyFile, JSON.stringify(["atomic-entry"]));

    const files = await readdir(join(tempDir, "nested"));
    expect(files).toEqual(["prompt-history.json"]);
  });

  it("preserves all entries when multiple saves fire back-to-back in the same process", async () => {
    await Promise.all([
      savePromptHistory("one", historyFile),
      savePromptHistory("two", historyFile),
      savePromptHistory("three", historyFile),
    ]);

    expect(await loadPromptHistory(historyFile)).toEqual(["one", "two", "three"]);
  });

  it("recovers cleanly when the on-disk file is corrupted JSON", async () => {
    await savePromptHistory("valid", historyFile);
    await writeFile(historyFile, "{truncated", "utf-8");

    expect(await loadPromptHistory(historyFile)).toEqual([]);
    const merged = await savePromptHistory("recovered", historyFile);
    expect(merged).toEqual(["recovered"]);
    expect(await loadPromptHistory(historyFile)).toEqual(["recovered"]);
  });
});
