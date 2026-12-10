import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import {
  resetAttachmentCounter,
  createTextAttachment,
  createImageAttachmentFromData,
  createFileAttachment,
  isLargeText,
  parseDroppedImagePaths,
  attachDroppedImages,
  ATTACHMENT_TILE_RE,
  attachmentTileScanner,
} from "../utils/attachments.js";
import { getAttachment, clearAttachmentRegistry, wasEvicted } from "../utils/attachment-registry.js";

describe("dropped image paths", () => {
  it("parses quoted, escaped, and file:// image paths and rejects other pastes", () => {
    expect(parseDroppedImagePaths("'/tmp/a b.png'")).toEqual(["/tmp/a b.png"]);
    expect(parseDroppedImagePaths('"/tmp/a b.jpg"')).toEqual(["/tmp/a b.jpg"]);
    expect(parseDroppedImagePaths("/tmp/a\\ b.png")).toEqual(["/tmp/a b.png"]);
    const file = resolve("img a.png");
    expect(parseDroppedImagePaths(pathToFileURL(file).href)).toEqual([file]);
    expect(parseDroppedImagePaths("/tmp/x.png /tmp/y.gif")).toEqual(["/tmp/x.png", "/tmp/y.gif"]);
    expect(parseDroppedImagePaths("hello world")).toBeNull();
    expect(parseDroppedImagePaths("/tmp/a.png and some text")).toBeNull();
    expect(parseDroppedImagePaths("https://example.com/a.png")).toBeNull();
    expect(parseDroppedImagePaths("/tmp/notes.txt")).toBeNull();
  });

  it("keeps Windows paths intact, quoted or not", () => {
    expect(parseDroppedImagePaths("C:\\pics\\a.png")).toEqual(["C:\\pics\\a.png"]);
    expect(parseDroppedImagePaths('"C:\\My Pictures\\a b.PNG"')).toEqual(["C:\\My Pictures\\a b.PNG"]);
  });

  describe("attaching dropped files", () => {
    let dir: string;
    const png = (width: number, height: number) => {
      const header = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
      header.writeUInt32BE(13, 8);
      header.write("IHDR", 12, "latin1");
      header.writeUInt32BE(width, 16);
      header.writeUInt32BE(height, 20);
      return header;
    };
    beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "agav-drop-")); });
    afterEach(async () => { clearAttachmentRegistry(); await rm(dir, { recursive: true, force: true }); });

    it("labels an image with the size in its header, whatever its file name says", async () => {
      const path = join(dir, "icon-64x64.png");
      await writeFile(path, png(1920, 1080));
      const result = await attachDroppedImages([path]);
      expect(result.status).toBe("attached");
      const [attachment] = result.status === "attached" ? result.attachments : [];
      expect(attachment!.label).toContain("1920x1080");
      expect(attachment!.contentBlock).toMatchObject({ imageWidth: 1920, imageHeight: 1080 });
    });

    it("falls back to text for a missing file, with no notice", async () => {
      expect(await attachDroppedImages([join(dir, "missing.png")])).toEqual({ status: "text" });
    });

    it("falls back to text with a notice for an image over 20 MB", async () => {
      const path = join(dir, "big.png");
      await writeFile(path, png(10, 10));
      await truncate(path, 21 * 1024 * 1024);
      expect(await attachDroppedImages([path])).toEqual({ status: "text", notice: "Image too large to attach (over 20 MB): big.png" });
    });

    it("keeps nothing when any dropped file cannot be attached", async () => {
      const ok = join(dir, "ok.png");
      await writeFile(ok, png(10, 10));
      resetAttachmentCounter();
      expect(await attachDroppedImages([ok, join(dir, "missing.png")])).toEqual({ status: "text" });
      // The tile made for ok.png before the failure is not left registered.
      expect(getAttachment(1)).toBeUndefined();
    });
  });
});

describe("utils/attachments", () => {
  it("creates numbered text attachments with size labels", () => {
    resetAttachmentCounter();
    const att1 = createTextAttachment("one\ntwo");
    const att2 = createTextAttachment("x".repeat(1000));

    expect(att1.id).toBe(1);
    expect(att1.kind).toBe("paste");
    expect(att1.label).toContain("Pasted #1");
    expect(att1.label).toContain("7 chars, 2 lines");
    expect(att2.id).toBe(2);
    expect(att2.label).toContain("1k chars");
  });

  it("detects large text by length and line count", () => {
    expect(isLargeText("a".repeat(501))).toBe(true);
    expect(isLargeText(Array.from({ length: 11 }, () => "x").join("\n"))).toBe(true);
    expect(isLargeText("small\ntext")).toBe(false);
  });

  it("registers every attachment under the shared session-unique id source", () => {
    resetAttachmentCounter();
    clearAttachmentRegistry();
    const paste = createTextAttachment("hello");
    const image = createImageAttachmentFromData("YWJj", "image/png", 800, 600);
    const file = createFileAttachment("/abs/src/app.ts", "src/app.ts");

    expect(paste.id).not.toBe(image.id);
    expect(image.id).not.toBe(file.id);
    expect(getAttachment(paste.id)).toBe(paste);
    expect(getAttachment(image.id)).toBe(image);
    expect(getAttachment(file.id)).toBe(file);
  });

  it("builds labels in the `<<Kind #id · summary>>` grammar", () => {
    resetAttachmentCounter();
    const paste = createTextAttachment("x".repeat(20));
    const image = createImageAttachmentFromData("YWJj", "image/png", 800, 600);
    const file = createFileAttachment("/abs/src/app.ts", "src/app.ts");

    expect(paste.label).toMatch(/^<<Pasted #\d+ · .+>>$/);
    expect(image.label).toMatch(/^<<Image #\d+ · 800x600>>$/);
    expect(file.label).toMatch(/^<<File #\d+ · src\/app\.ts>>$/);
  });

  it("substitutes '>' in a summary so a tile can never run past its own delimiter", () => {
    resetAttachmentCounter();
    const file = createFileAttachment("/abs/weird>name.ts", "weird>name.ts");
    expect(file.label).not.toMatch(/weird>name\.ts/);
    expect(file.label).toContain("weird?name.ts");
    // And the tile still matches as a single, well-formed unit.
    expect(ATTACHMENT_TILE_RE.test(file.label)).toBe(true);
  });
});

describe("ATTACHMENT_TILE_RE / attachmentTileScanner", () => {
  it("matches all three kinds", () => {
    expect(ATTACHMENT_TILE_RE.test("<<Pasted #1 · 2k chars, 40 lines>>")).toBe(true);
    expect(ATTACHMENT_TILE_RE.test("<<Image #2 · 800x600>>")).toBe(true);
    expect(ATTACHMENT_TILE_RE.test("<<File #3 · src/app.ts>>")).toBe(true);
  });

  it("does not match a malformed tile", () => {
    expect(ATTACHMENT_TILE_RE.test("<<Pasted 2k chars>>")).toBe(false);
    expect(ATTACHMENT_TILE_RE.test("<<Weird #1 · foo>>")).toBe(false);
    expect(ATTACHMENT_TILE_RE.test("<<Pasted #1: 2k chars>>")).toBe(false);
  });

  it("matches two adjacent tiles separately", () => {
    const text = "<<Pasted #1 · a>><<Image #2 · b>>";
    const scanner = attachmentTileScanner();
    const matches = [...text.matchAll(scanner)];
    expect(matches).toHaveLength(2);
    expect(matches[0]![1]).toBe("1");
    expect(matches[1]![1]).toBe("2");
  });
});

describe("attachment registry eviction", () => {
  it("evicts the oldest record once the cap is exceeded and reports it as evicted", async () => {
    resetAttachmentCounter();
    clearAttachmentRegistry();
    const first = createTextAttachment("first");
    for (let i = 0; i < 200; i++) createTextAttachment(`filler-${i}`);

    expect(getAttachment(first.id)).toBeUndefined();
    expect(wasEvicted(first.id)).toBe(true);
  });
});
