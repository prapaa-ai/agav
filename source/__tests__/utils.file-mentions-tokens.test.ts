import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as fileContext from "../utils/file-context.js";
import {
  clearMentionContextCache,
  estimateMentionedFilesForWarning,
  expandFileMentions,
} from "../utils/file-mentions.js";
import {
  formatApproxTokenLabel,
  getLargeAttachmentWarning,
  resetAttachmentCounter,
} from "../utils/attachments.js";
import { clearAttachmentRegistry } from "../utils/attachment-registry.js";
import { estimateTokens } from "../utils/tokens.js";

describe("file-mentions token estimation", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agav-mention-tokens-")));
    resetAttachmentCounter();
    clearAttachmentRegistry();
    clearMentionContextCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearMentionContextCache();
    clearAttachmentRegistry();
    await rm(dir, { recursive: true, force: true });
  });

  it("shows approximate token count on expanded file mention tiles from inlined content", async () => {
    const filePath = join(dir, "notes.txt");
    const content = "alpha beta gamma delta epsilon\n".repeat(40);
    await writeFile(filePath, content, "utf8");

    const spy = vi.spyOn(fileContext, "readFileContext");
    const expansion = await expandFileMentions("Review @notes.txt", { cwd: dir });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(expansion.files).toHaveLength(1);
    const inlinedSection = expansion.expanded.split("\n\n").slice(1).join("\n\n");
    const expectedTokens = estimateTokens(inlinedSection);
    expect(expansion.files[0]!.estimatedTokens).toBe(expectedTokens);
    expect(expansion.displayText).toBe(
      `Review <<File #1 · notes.txt · ${formatApproxTokenLabel(expectedTokens)}>>`,
    );
  });

  it("estimates summarized large files from the inlined outline without reading twice", async () => {
    const filePath = join(dir, "huge.ts");
    const lines = Array.from({ length: 650 }, (_, i) => `export function fn${i}() { return ${i}; }`);
    await writeFile(filePath, lines.join("\n"), "utf8");

    const spy = vi.spyOn(fileContext, "readFileContext");
    const expansion = await expandFileMentions("Inspect @huge.ts", { cwd: dir });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(expansion.files[0]!.summarized).toBe(true);
    const inlinedSection = expansion.expanded.split("\n\n").slice(1).join("\n\n");
    const expectedTokens = estimateTokens(inlinedSection);
    expect(expansion.files[0]!.estimatedTokens).toBe(expectedTokens);
    expect(expansion.displayText).toContain(formatApproxTokenLabel(expectedTokens));
    // Outline estimate is smaller than estimating the full 650-line body.
    expect(expectedTokens).toBeLessThan(estimateTokens(lines.join("\n")));
  });

  it("caches pre-send warning checks while always reading fresh file content on submit", async () => {
    const filePath = join(dir, "context.txt");
    const initialContent = "token ".repeat(1200) + "OLD";
    const updatedContent = "token ".repeat(1200) + "NEW";
    expect(Buffer.byteLength(updatedContent)).toBe(Buffer.byteLength(initialContent));
    await writeFile(filePath, initialContent, "utf8");
    // Pin a whole-second mtime: restoring a sub-millisecond mtime (APFS, ext4) is
    // not exact, which would change the cache key and hide a stale-cache bug.
    const pinnedTime = new Date("2025-01-01T00:00:00Z");
    await utimes(filePath, pinnedTime, pinnedTime);
    const originalStat = await stat(filePath);

    const spy = vi.spyOn(fileContext, "readFileContext");
    const preSend1 = await estimateMentionedFilesForWarning("Summarize @context.txt", {
      cwd: dir,
      remainingTokens: 2000,
    });
    const preSend2 = await estimateMentionedFilesForWarning("Summarize @context.txt please", {
      cwd: dir,
      remainingTokens: 2000,
    });
    expect(preSend1).toHaveLength(1);
    expect(preSend1[0]!.estimatedTokens).toBeGreaterThan(1000);
    expect(preSend2).toEqual(preSend1);
    // Repeated composer warning checks reuse the pre-send cache.
    expect(spy).toHaveBeenCalledTimes(1);

    // Rewrite with same byte length and preserved timestamps (e.g. cp -p / rsync -t).
    await writeFile(filePath, updatedContent, "utf8");
    await utimes(filePath, pinnedTime, pinnedTime);
    // Precondition: the rewrite must look unchanged to the (path, mtimeMs, size) cache key.
    const rewrittenStat = await stat(filePath);
    expect(rewrittenStat.mtimeMs).toBe(originalStat.mtimeMs);
    expect(rewrittenStat.size).toBe(originalStat.size);

    // Submit path must always read fresh bytes and never send stale cached content.
    const expansion = await expandFileMentions("Summarize @context.txt", { cwd: dir });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(expansion.expanded).toContain("NEW");
    expect(expansion.expanded).not.toContain("OLD");
  });

  it("does not skip dense content files that exceed 0.5 tokens/byte", async () => {
    const filePath = join(dir, "data.csv");
    const denseCsv = "1,".repeat(20_000); // 40,000 bytes, ~32.7k estimated tokens
    await writeFile(filePath, denseCsv, "utf8");

    const preSend = await estimateMentionedFilesForWarning("Analyze @data.csv", {
      cwd: dir,
      remainingTokens: 60_000,
    });
    expect(preSend).toHaveLength(1);
    expect(preSend[0]!.estimatedTokens).toBeGreaterThan(30_000);
    expect(getLargeAttachmentWarning(preSend, 60_000)).toContain("uses most of the remaining context");
  });

  it("skips disk reads during pre-send warning check for files that cannot exceed threshold", async () => {
    const filePath = join(dir, "tiny.txt");
    await writeFile(filePath, "hello world\n", "utf8");

    const spy = vi.spyOn(fileContext, "readFileContext");
    const preSend = await estimateMentionedFilesForWarning("Check @tiny.txt", {
      cwd: dir,
      remainingTokens: 128_000,
    });
    expect(preSend).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("leaves image file mentions without a text token count", async () => {
    const pngPath = join(dir, "shot.png");
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "latin1");
    header.writeUInt32BE(16, 16);
    header.writeUInt32BE(16, 20);
    await writeFile(pngPath, header);

    const expansion = await expandFileMentions("Look at @shot.png", { cwd: dir });
    expect(expansion.files[0]!.kind).toBe("image");
    expect(expansion.files[0]!.estimatedTokens).toBeUndefined();
    expect(expansion.displayText).toBe("Look at <<File #1 · shot.png>>");
  });
});
