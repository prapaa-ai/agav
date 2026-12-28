import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Page images need Poppler and add nothing here.
vi.mock("../utils/media-tools.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../utils/media-tools.js")>(),
  rasterisePdfRange: vi.fn(async () => null),
}));

import { readFileContext } from "../utils/file-context.js";

/** A PDF with one page for each content stream, and the fonts F1 and F2. */
function pdf(...contents: string[]): string {
  const pages = contents.map((_, index) => 5 + index * 2);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((page) => `${page} 0 R`).join(" ")}] >>`,
    ...["Helvetica", "Times-Italic"].map((font) => `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding /WinAnsiEncoding >>`),
    ...contents.flatMap((content, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pages[index]! + 1} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  return `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`;
}

describe("the text of a PDF", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agav-pdf-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the lines of a page and the words that change font", async () => {
    const path = join(dir, "spec.pdf");
    await writeFile(path, pdf(
      "BT 14 TL /F1 12 Tf 72 720 Td (4.3 Speci) Tj /F2 12 Tf (fi) Tj /F1 12 Tf (cations) Tj T* (A client ) Tj /F2 12 Tf (must) Tj /F1 12 Tf ( check it.) Tj ET",
      "BT 14 TL /F1 12 Tf 72 720 Td (Name) Tj 100 0 Td (Size) Tj -100 -14 Td (a.txt) Tj 100 0 Td (12) Tj ET",
    ), "latin1");

    const { output, pageCount } = await readFileContext(path);

    expect(pageCount).toBe(2);
    expect(output.split("\n").slice(0, 8)).toEqual([
      `Document: ${path}`,
      "Pages 1-2 of 2",
      "--- Page 1 ---",
      "4.3 Specifications",
      "A client must check it.",
      "--- Page 2 ---",
      "Name Size",
      "a.txt 12",
    ]);
  });
});
