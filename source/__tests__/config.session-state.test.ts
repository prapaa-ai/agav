import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

let root: string;
vi.mock("../config/config.js", () => ({ getAgavDir: () => root }));

it("replaces legacy transcripts with a small marker on turns and both exit paths", async () => {
  root = await mkdtemp(join(tmpdir(), "agav-state-"));
  try {
    const { saveSessionState, markCleanExit, markCleanExitSync } = await import("../config/session-state.js");
    const file = join(root, "session-state.json");
    const state = async () => JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ messages: ["x".repeat(100_000)], clean: false }));
    await saveSessionState(false);
    expect(await state()).toEqual({ clean: false });
    await markCleanExit();
    expect(await state()).toEqual({ clean: true });
    await saveSessionState(false);
    markCleanExitSync();
    expect(await state()).toEqual({ clean: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
