import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { estimateMentionedFilesForWarning, expandFileMentions } from "../utils/file-mentions.js";

describe("file mentions next to punctuation", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agav-mention-")));
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "app.ts"), "export const app = 1;\n");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ["Fix @src/app.ts.", "Fix ", "."],
    ["What is in @src/app.ts?", "What is in ", "?"],
    ["Look at @src/app.ts: it fails", "Look at ", ": it fails"],
    ["Fix @src/app.ts!", "Fix ", "!"],
    ["See @src/app.ts...", "See ", "..."],
    ["(See @src/app.ts.)", "(See ", ".)"],
  ])("attaches the file and keeps the punctuation in %j", async (prompt, before, after) => {
    const { expanded, files } = await expandFileMentions(prompt, { cwd: dir });

    expect(files.map((file) => file.relativePath)).toEqual([join("src", "app.ts")]);
    expect(expanded.startsWith(`${before}${join(dir, "src", "app.ts")}${after}\n\n`)).toBe(true);
  });

  it("attaches a file once when only one of its mentions ends a sentence", async () => {
    const { files, displayText } = await expandFileMentions("Fix @src/app.ts, only @src/app.ts.", { cwd: dir });

    expect(files).toHaveLength(1);
    expect(displayText).toMatch(/^Fix (<<File #\d+ .+?>>), only \1\.$/);
  });

  it("attaches a directory at the end of a sentence", async () => {
    const { files } = await expandFileMentions("Review @src.", { cwd: dir });

    expect(files.map((file) => file.relativePath)).toEqual(["src"]);
  });

  // Windows cannot store a file name that ends in a dot.
  it.skipIf(process.platform === "win32")("prefers a file whose name ends in punctuation", async () => {
    await writeFile(join(dir, "src", "app.ts."), "other\n");

    const { files } = await expandFileMentions("Fix @src/app.ts.", { cwd: dir });

    expect(files.map((file) => file.relativePath)).toEqual([join("src", "app.ts.")]);
  });

  it("still reports a file that does not exist", async () => {
    await expect(expandFileMentions("Fix @src/missing.ts.", { cwd: dir })).rejects.toThrow("File not found: src/missing.ts.");
    await expect(expandFileMentions('Fix @"src/app.ts!"', { cwd: dir })).rejects.toThrow("File not found: src/app.ts!");
    await expect(expandFileMentions("Wait @...", { cwd: dir })).rejects.toThrow("File not found: ...");
  });

  it("counts the file in the large-attachment warning", async () => {
    const estimates = await estimateMentionedFilesForWarning("Fix @src/app.ts.", { cwd: dir, remainingTokens: 1 });

    expect(estimates.map((estimate) => estimate.name)).toEqual([join("src", "app.ts")]);
  });
});
