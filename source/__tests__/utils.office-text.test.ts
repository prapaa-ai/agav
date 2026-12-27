import { describe, it, expect } from "vitest";
import { zipSync, strToU8 } from "fflate";

import { extractDocxText, extractPptxText } from "../utils/office-text.js";

function docx(documentXml: string): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8("<Types/>"),
    "word/document.xml": strToU8(documentXml),
  });
}

const DOCUMENT = `<?xml version="1.0"?>
<w:document xmlns:w="x"><w:body>
  <w:p><w:r><w:t>Quarterly </w:t></w:r><w:r><w:t xml:space="preserve">report &amp; notes</w:t></w:r></w:p>
  <w:p><w:r><w:t>Left</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Right</w:t></w:r></w:p>
  <w:p><w:r><w:t>One</w:t><w:br/><w:t>Two</w:t></w:r></w:p>
  <w:p><w:r><w:delText>removed</w:delText></w:r></w:p>
</w:body></w:document>`;

describe("utils/office-text", () => {
  it("reads docx runs, tabs, breaks, and entities in document order", () => {
    const { sections } = extractDocxText(docx(DOCUMENT));

    expect(sections).toHaveLength(1);
    expect(sections[0]).toBe("Quarterly report & notes\nLeft\tRight\nOne\nTwo");
  });

  it("skips numeric character references it cannot represent", () => {
    const { sections } = extractDocxText(docx(`<w:p><w:r><w:t>&#8212; &#x2713; &#1114112;</w:t></w:r></w:p>`));

    expect(sections[0]).toBe("— ✓ &#1114112;");
  });

  it("rejects a docx with no document part", () => {
    expect(() => extractDocxText(zipSync({ "word/styles.xml": strToU8("<x/>") }))).toThrow(/no word\/document\.xml/);
  });

  it("orders slides numerically rather than lexically", () => {
    const slide = (text: string) => strToU8(`<p:sld xmlns:a="x"><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`);
    const { sections } = extractPptxText(zipSync({
      "ppt/slides/slide10.xml": slide("Tenth"),
      "ppt/slides/slide2.xml": slide("Second"),
      "ppt/slides/slide1.xml": slide("First"),
    }));

    expect(sections).toEqual(["First", "Second", "Tenth"]);
  });

  it("attaches speaker notes through the slide relationship, not the file number", () => {
    const { sections } = extractPptxText(zipSync({
      "ppt/slides/slide1.xml": strToU8(`<p:sld xmlns:a="x"><a:p><a:r><a:t>Agenda</a:t></a:r></a:p></p:sld>`),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(`<Relationships><Relationship Id="rId2" Target="../notesSlides/notesSlide7.xml"/></Relationships>`),
      "ppt/notesSlides/notesSlide7.xml": strToU8(`<p:notes xmlns:a="x"><a:p><a:r><a:t>Keep it short</a:t></a:r></a:p></p:notes>`),
      "ppt/notesSlides/notesSlide1.xml": strToU8(`<p:notes xmlns:a="x"><a:p><a:r><a:t>Wrong notes</a:t></a:r></a:p></p:notes>`),
    }));

    expect(sections[0]).toBe("Agenda\n\n[Speaker notes]\nKeep it short");
  });

  it("refuses to inflate a part that declares an implausible size", () => {
    // 64MB of zeroes compresses to a few KB, which is the shape of a zip bomb.
    const archive = zipSync({ "word/document.xml": new Uint8Array(64 * 1024 * 1024) });

    expect(() => extractDocxText(archive)).toThrow(/refusing to decompress/);
  });

  it("returns empty sections for a pptx with no slides", () => {
    const { sections } = extractPptxText(zipSync({
      "ppt/presentation.xml": strToU8("<x/>"),
    }));
    expect(sections).toEqual([]);
  });

  it("reads the text after an empty run", () => {
    const { sections: word } = extractDocxText(docx(
      `<w:p><w:r><w:t/></w:r><w:r><w:t xml:space="preserve"/></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>Total</w:t></w:r></w:p>`,
    ));
    const { sections: slides } = extractPptxText(zipSync({
      "ppt/slides/slide1.xml": strToU8(`<p:sld xmlns:a="x"><a:p><a:r><a:t/></a:r><a:r><a:rPr b="1"/><a:t>First point</a:t></a:r></a:p></p:sld>`),
    }));

    expect(word).toEqual(["Total"]);
    expect(slides).toEqual(["First point"]);
  });

  it("reads a text box once, on its own lines", () => {
    const box = (inner: string) => `<w:txbxContent><w:p><w:r><w:t>${inner}</w:t></w:r></w:p></w:txbxContent>`;
    const shape = (text: string, nested = "") =>
      `<mc:AlternateContent><mc:Choice Requires="wps">${box(text)}${nested}</mc:Choice>` +
      `<mc:Fallback>${box(text)}${nested}</mc:Fallback></mc:AlternateContent>`;
    const { sections } = extractDocxText(docx(
      `<w:p w:rsidR="1"><w:r><w:t>Before</w:t></w:r><w:r>${shape("Outer box", shape("Inner box"))}</w:r><w:r><w:t>After</w:t></w:r></w:p>` +
      `<w:p><mc:AlternateContent><mc:Choice Requires="x"><w:t>Kept</w:t></mc:Choice><mc:Fallback/></mc:AlternateContent></w:p>`,
    ));

    expect(sections[0]).toBe("Before\nOuter box\nInner box\nAfter\nKept");
  });

  it("keeps non-breaking hyphens and carriage returns", () => {
    const { sections } = extractDocxText(docx(
      `<w:p><w:r><w:t>555</w:t><w:noBreakHyphen/><w:t>0134</w:t><w:cr/><w:t>Next line</w:t></w:r></w:p>`,
    ));

    expect(sections[0]).toBe("555-0134\nNext line");
  });

  it("strips whitespace-only paragraphs", () => {
    const { sections } = extractDocxText(docx(
      `<w:p><w:r><w:t>Hello</w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>   </w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>World</w:t></w:r></w:p>`
    ));
    expect(sections[0]).toBe("Hello\nWorld");
  });
});
