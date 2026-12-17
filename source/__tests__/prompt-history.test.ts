import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
  it("merges prompts written by another window between saves instead of overwriting the file", async () => {
    await savePromptHistory("a", historyFile);
    // Simulate another window writing directly to the history file on disk
    await writeFile(historyFile, JSON.stringify(["a", "from-other-window"]), "utf-8");

    const merged = await savePromptHistory("b", historyFile);
    expect(merged).toEqual(["a", "from-other-window", "b"]);
    expect(await loadPromptHistory(historyFile)).toEqual(["a", "from-other-window", "b"]);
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
    await mkdir(join(tempDir, "nested"), { recursive: true });
    await writeFile(historyFile, JSON.stringify(initial), "utf-8");

    const merged = await savePromptHistory("prompt-500", historyFile);
    expect(merged).toHaveLength(500);
    expect(merged?.[0]).toBe("prompt-1");
    expect(merged?.at(-1)).toBe("prompt-500");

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

  it("skips writing and returns undefined on non-ENOENT read errors instead of overwriting", async () => {
    // A directory at the target path triggers EISDIR on both POSIX and Windows
    await mkdir(historyFile, { recursive: true });

    const result = await savePromptHistory("should-not-overwrite", historyFile);
    expect(result).toBeUndefined();
    expect(writeAtomic).not.toHaveBeenCalled();
  });

  it("quarantines corrupted JSON before writing the recovered entry", async () => {
    await savePromptHistory("valid", historyFile);
    await writeFile(historyFile, "{truncated", "utf-8");

    expect(await loadPromptHistory(historyFile)).toEqual([]);
    const merged = await savePromptHistory("recovered", historyFile);
    expect(merged).toEqual(["recovered"]);
    expect(await loadPromptHistory(historyFile)).toEqual(["recovered"]);

    const quarantined = await readdir(join(tempDir, "nested", "quarantine"));
    expect(quarantined.some((name) => name.startsWith("prompt-history.json.corrupt-"))).toBe(true);
  });
});
