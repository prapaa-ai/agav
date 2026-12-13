import { describe, it, expect } from "vitest";

const { renderMarkdown } = await import("../components/markdown-text.js");

const ESC = String.fromCharCode(27);
const plain = (s: string) => s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const render = (md: string) => plain(renderMarkdown(md));

describe("renderMarkdown named character references", () => {
  it("decodes common named references in prose", () => {
    expect(render("x &copy; y")).toBe("x © y");
    expect(render("&mdash; &hellip; &trade; &euro; &rarr;")).toBe("— … ™ € →");
    expect(render("&nbsp;a")).toBe("\u00a0a");
  });

  it("decodes them inside emphasis and list items", () => {
    expect(render("**&copy; bold**")).toBe("© bold");
    expect(render("- &rarr; next").trim()).toBe("• → next");
  });

  it("sizes table cells by the decoded text", () => {
    expect(render("| &copy; |\n|---|\n| &rarr; |")).toContain("│ © │");
  });

  it("keeps references inside inline code literal", () => {
    expect(render("`&copy;` code")).toBe("&copy; code");
  });

  it("leaves escaped, unknown and basic references as before", () => {
    expect(render("&amp;copy;")).toBe("&copy;");
    expect(render("&notanentity;")).toBe("&notanentity;");
    expect(render("&amp; &lt; &gt; &#169;")).toBe("& < > ©");
  });

  it("decodes the HTML5 apostrophe and common Greek letters", () => {
    expect(render("it&apos;s")).toBe("it's");
    expect(render("&alpha; &beta; &lambda; &mu; &pi; &sigma; &Delta; &Omega;")).toBe("α β λ μ π σ Δ Ω");
  });

  it("keeps invisible references literal", () => {
    expect(render("a&zwj;b c&zwnj;d e&shy;f")).toBe("a&zwj;b c&zwnj;d e&shy;f");
  });

  it("lets a backslash escape win over decoding", () => {
    expect(render("\\&copy;")).toBe("&copy;");
  });
});
