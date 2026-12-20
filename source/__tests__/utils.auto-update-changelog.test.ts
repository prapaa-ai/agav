import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = await mkdtemp(join(tmpdir(), "agav-changelog-"));
const agavDir = join(home, ".agav");
const statePath = join(agavDir, "update-state.json");
await mkdir(agavDir);

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, default: actual, homedir: () => home };
});

const { getChangelog, getChangelogSummary } = await import("../utils/auto-update.js");
const { changelogCommand } = await import("../commands/changelog.js");
const header = "Agav v0.2.4 (updated from v0.2.3)\n\n";
const missing = "No changelog available. Update state not found.";

async function seed(releaseNotes: string, updatedFrom: string | undefined = "0.2.3") {
  await writeFile(statePath, JSON.stringify({
    lastCheck: 1, latestVersion: "v0.2.4", releaseNotes, updatedFrom, showChangelog: false,
  }));
}

beforeEach(async () => {
  await rm(statePath, { force: true });
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Changelog must use cached state"); }));
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(async () => { await rm(home, { recursive: true, force: true }); });

describe("getChangelog full cached release notes", () => {
  it("preserves headings, long bullets, continuation lines and all sections", async () => {
    const notes = `## Changes\n\n### Features\n\n- ${"Long feature description. ".repeat(12)}\n  Continued with **Markdown**.\n\n### Fixes\n\n* Short fix\n\n### Other changes\n\n- Final change`;
    await seed(`${notes}\n\n## Installation\n\n- Install instructions\n<details>\n<summary>Manual install</summary>\ncurl installer\n</details>`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("shows the complete reviewed notes from the actual release workflow", async () => {
    const workflow = parse(await readFile(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8"));
    const reviewed = (await readFile(new URL("../../docs/releases/v0.2.4.md", import.meta.url), "utf8")).trim();
    const body = workflow.jobs.release.steps.find((s: any) => s.name === "Create GitHub Release").with.body
      .replace("${{ steps.notes.outputs.notes }}", reviewed);
    await seed(body);
    expect(await getChangelog()).toBe(header + "## Changes\n\n" + reviewed);
  });

  it.each(["## Changes", "## What’s Changed", "## What's Changed"])(
    "extracts %s after a release introduction", async (heading) => {
      const notes = `${heading}\n\n### Features\n\n- First\n\n### Fixes\n\n- Last`;
      await seed(`# Agav release\n\nRelease introduction\n\n${notes}\n\n## Installation\nHidden`);
      expect(await getChangelog()).toBe(header + notes);
    },
  );

  it("keeps no-bullet prose beyond 500 characters", async () => {
    const notes = `## Changes\n\n${"Detailed explanation without bullets. ".repeat(30)}END`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    "A legacy release description with **formatting**.",
    `- ${"Legacy long entry. ".repeat(20)}\n\n- Last entry`,
    `### Features\n\n${"Legacy prose. ".repeat(60)}END`,
  ])("preserves legacy notes without a changes heading (%j)", async (notes) => {
    await seed(notes);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["# Installation", "## Installation", "### Installation", "## Installation ##"])(
    "excludes the %s boundary and everything after it", async (boundary) => {
      await seed(`Legacy notes\n\n${boundary}\n\nInstall commands\n\n## What's Changed\n- Generated duplicate`);
      expect(await getChangelog()).toBe(header + "Legacy notes");
    },
  );

  it("excludes legacy HTML manual installation without an installation heading", async () => {
    await seed("Legacy notes\n\n<details>\n<summary>Manual install</summary>\n\ncurl installer\n</details>");
    expect(await getChangelog()).toBe(header + "Legacy notes");
  });

  it.each([
    "<!-- Legacy <summary>Manual install</summary> markup removed. -->",
    "<!--\nLegacy <summary>Manual install</summary> markup removed.\n-->",
    "<details>\n<!-- <summary>Manual install</summary> -->\nRelease details\n</details>",
    "<!-- First comment --> <!-- <summary>Manual installation</summary> -->",
    "<!-- Legacy <summary>Manual install</summary> markup removed.",
  ])("preserves notes containing commented manual-install markup (%j)", async (comment) => {
    const notes = `## Changes\n\n- First fix\n\n${comment}\n\n- Last fix`;
    // An unclosed comment also hides the installation heading from the lexer.
    await seed(comment.endsWith("removed.") ? notes : `${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    "<!-- Legacy markup --> <details><summary>Manual install</summary>\ncurl installer\n</details>",
    "<details>\n<!--\n<summary>Manual install</summary>\n-->\n<summary class=\"install\">Manual installation</summary>\ncurl installer\n</details>",
    "<summary>Manual install</summary>\n\ncurl installer",
  ])("still excludes real manual installation after comments (%j)", async (installation) => {
    const notes = "## Changes\n\n- First fix\n\n- Last fix";
    await seed(`${notes}\n\n${installation}`);
    const preceding = installation.startsWith("<!-- Legacy markup -->") ? "\n\n<!-- Legacy markup -->" : "";
    expect(await getChangelog()).toBe(header + notes + preceding);
  });

  it.each([
    "<summary>Manual install</summary>",
    "## Installation",
    "## Changes\n\n<summary>Manual installation</summary>\n\n## Installation",
  ])("preserves cross-token comments in details containing %j", async (hidden) => {
    const notes = `## Changes\n\n- First fix\n\n<details>\n<!--\n\n${hidden}\n\n-->\n</details>\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["<summary>Manual install</summary>", "## Installation"])(
    "preserves unclosed cross-token comments containing %j", async (hidden) => {
      const notes = `## Changes\n\n- First fix\n\n<details>\n<!--\n\n${hidden}\n\n- Last fix\n\n## Installation\nStill commented`;
      await seed(notes);
      expect(await getChangelog()).toBe(header + notes);
    },
  );

  it.each([
    "## Installation\nHidden",
    "<details>\n<summary>Manual install</summary>\nHidden\n</details>",
    "<!-- Another comment --> <details><summary>Manual installation</summary>\nHidden\n</details>",
  ])("recognizes a genuine boundary after a cross-token comment closes (%j)", async (boundary) => {
    const notes = "## Changes\n\n- First fix\n\n<details>\n<!--\n\n<summary>Manual install</summary>\n\n## Installation\n\n-->\n</details>\n\n- Last fix";
    await seed(`${notes}\n\n${boundary}`);
    const preceding = boundary.startsWith("<!-- Another comment -->") ? "\n\n<!-- Another comment -->" : "";
    expect(await getChangelog()).toBe(header + notes + preceding);
  });

  it("recognizes a real summary in the same HTML token as a cross-token comment closer", async () => {
    const notes = "## Changes\n\n- First fix\n\n<details>\n<!--\n\n<summary>Manual install</summary>";
    await seed(`${notes}\n\n</details> --> <details><summary>Manual installation</summary>\nHidden\n</details>`);
    expect(await getChangelog()).toBe(header + notes + "\n\n</details> -->");
  });

  it.each([
    "```html\n<!--\n## Installation\n<summary>Manual install</summary>\n```",
    "~~~html\n<!--\n## Installation\n<summary>Manual install</summary>\n~~~",
    "```html\n<!--\n-->\n<!--\n```",
    "Example:\n\n    <!--\n    ## Installation\n    <summary>Manual install</summary>",
    "- Example:\n\n  ```html\n  <!--\n  ```",
    "> ```html\n> <!--\n> ```",
    "The literal `<!--` is not a comment.",
    "The literal ``<!-- ` --> <!--`` is not a comment.",
    "The escaped \\<!-- is not a comment.",
  ])("does not let code or escaped comment markers hide a genuine boundary (%j)", async (example) => {
    const notes = `## Changes\n\n- First fix\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["\\<!--", "`<!--`", "``<!--``"])(
    "scans raw HTML comment openings without Markdown masks (%j)", async (opening) => {
      const notes = `## Changes\n\n- First fix\n\n<details>\n${opening}\n\n## Installation\n\n<div>--></div>\n</details>\n\n- Last fix`;
      await seed(`${notes}\n\n## Installation\nHidden`);
      expect(await getChangelog()).toBe(header + notes);
    },
  );

  it.each(["\\-->", "`-->`", "``-->``"])(
    "scans raw HTML comment closings without Markdown masks (%j)", async (closing) => {
      const notes = `## Changes\n\n- First fix\n\n<details>\n<!--\n\n## Installation\n\n<div>${closing}</div>\n</details>\n\n- Last fix`;
      await seed(`${notes}\n\n## Installation\nHidden`);
      expect(await getChangelog()).toBe(header + notes);
    },
  );

  it.each([
    "**The literal `<!--` is not a comment.**",
    "*The literal `<!--` is not a comment.*",
    "***The literal `<!--` is not a comment.***",
    "~~**The literal `<!--` is not a comment.**~~",
    "**The escaped \\<!-- is not a comment.**",
    "*[The literal `<!--` is not a comment.](https://example.com)*",
    "[**The escaped \\<!-- is not a comment.**](https://example.com)",
    "[A link](https://example.com/<!--)",
    '[A link](https://example.com "<!--")',
    "![The literal `<!--`](https://example.com/image)",
    "| Example |\n| --- |\n| **The literal `<!--`** |",
    "> **The literal `<!--` is not a comment.**",
    "- **The literal `<!--` is not a comment.**",
  ])("protects delimiters in nested Markdown contexts (%j)", async (example) => {
    const notes = `## Changes\n\n- First fix\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '[example]: https://example.com "<!--"',
    "[example]: https://example.com '<!--'",
    "[example]: https://example.com (<!--)",
    "[example]: https://example.com/<!--",
    '[example]: <https://example.com/<!--> "title"',
    '[example]: https://example.com\n  "<!--"',
    '[example]: https://example.com "<!--"\n[other]: https://example.com/<!--',
  ])("ignores delimiters in omitted block reference definitions (%j)", async (definition) => {
    const notes = `## Changes\n\n- First fix\n\n${definition}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["<!-->", "<!--->"])("does not let an empty HTML comment hide the Installation heading (%s)", async (comment) => {
    const notes = `## Changes\n\n- First fix ${comment}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("preserves real cross-token comments surrounding reference-definition gaps", async () => {
    const notes = '## Changes\n\n<details>\n<!--\n\n[example]: https://example.com "-->"\n\n## Installation\n\n<div>--></div>\n</details>\n\n- Last fix';
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("does not let nested inline code or escapes close a cross-token comment", async () => {
    const notes = "## Changes\n\n<details>\n<!--\n\n**The literal `-->` and escaped \\--> stay hidden.**\n\n## Installation\n\n<div>--></div>\n</details>\n\n- Last fix";
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    "**The literal `<!--` and `-->` stay literal.**",
    "*[**The literal ``<!-- ` --> <!--``**](https://example.com)*",
    "[The literal `<!--`][example]\n\n[example]: https://example.com \"<!--\"",
    "[The escaped \\<!--][example]\n\n[example]: https://example.com/<!--",
    "Example:\n\n    -->\n    <!--",
    "<details>\n\\<!--\n\n## Installation\n\n<div>`-->`</div>\n</details>",
  ])("recognizes a real manual-install boundary after protected contexts (%j)", async (example) => {
    const notes = `## Changes\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n<details>\n<summary>Manual install</summary>\nHidden\n</details>`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    "**A genuine <!-- comment --> in emphasis.**",
    "[A genuine <!-- comment --> in a link](https://example.com)",
    "<!-- A genuine comment after a definition -->",
  ])("still scans genuine comments in parsed contexts (%j)", async (example) => {
    const notes = `## Changes\n\n[example]: https://example.com \"<!--\"\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    "<details>\n[example]: https://example.com \"<!--\"",
    "[example]: not a reference definition <!--",
    "**A genuine unclosed <!-- comment in emphasis.**",
  ])("does not suppress real comment openings as reference or container syntax (%j)", async (opening) => {
    const notes = `## Changes\n\n${opening}\n\n## Installation\n\n<div>--></div>\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("does not use a commented Changes heading as the start of legacy notes", async () => {
    const notes = "Legacy introduction\n\n<details>\n<!--\n\n## Changes\n\n-->\n</details>\n\n- Last fix";
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("does not let a closing delimiter in fenced code end cross-token comment context", async () => {
    const notes = "## Changes\n\n<details>\n<!--\n\n```html\n-->\n```\n\n## Installation\n\n<summary>Manual install</summary>\n\n-->\n</details>\n\n- Last fix";
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("does not mistake fenced examples or inline mentions for section boundaries", async () => {
    const notes = "## Changes\n\nInstallation handling improved.\n\n```markdown\n## Installation\n<details><summary>Manual install</summary>\n```\n\n### Fixes\n\n- Final fix";
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("preserves reference definitions and Markdown whitespace", async () => {
    const notes = "## Changes\n\n[issue]: https://example.invalid/issue\n\n### Fixes\n\n- Fixed [issue].\n\n[details]: https://example.invalid/details";
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '[setup]: https://example.com/docs "\n## Installation\n"',
    '[setup]: https://example.com/docs "\n## Installation\n## Installation\n"',
    '[setup]: https://example.com/docs "\nInstallation\n------------\n"',
    '[setup]: https://example.com/docs "\n## Changes\n## Installation\n"\n[other]: https://example.com',
  ])("uses consumed source positions past multiline reference titles (%j)", async (definition) => {
    const notes = `## Changes\n\n- Fixed [installer][setup].\n\n${definition}`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    "Installation\n------------",
    // No trailing newline: a blank line would end the title (see below).
    "## Installation",
    '<details>\n<summary>Manual install</summary>\nHidden\n</details>',
  ])("keeps exact source slicing with repeated boundary syntax in reference metadata (%j)", async (boundary) => {
    const notes = `## Changes\n\n- Fixed [installer][setup].\n\n[setup]: https://example.com/docs "\n${boundary}\n"\n\n> ## Installation\n> Quoted example\n\n- Last fix`;
    await seed(`${notes}\n\n${boundary}\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("treats a heading after a blank line inside a would-be title as a real boundary", async () => {
    // CommonMark forbids blank lines in link reference titles, so this is not
    // reference metadata and the heading renders (and slices) as a heading.
    const notes = `## Changes\n\n- Fixed [installer][setup].\n\n[setup]: https://example.com/docs "`;
    await seed(`${notes}\n## Installation\n\n"\n\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("tracks normalized source offsets with CRLF, tabs and nested blocks", async () => {
    const notes = '## Changes\n\n- Example:\n\n  ```md\n  ## Installation\n  ```\n\n[setup]: https://example.com "\n## Installation\n"\n\n\t## Installation\n\n- Last fix';
    await seed(`${notes}\n\n## Installation\nHidden`.replace(/\n/g, "\r\n"));
    expect(await getChangelog()).toBe(header + notes);
  });

  it("does not start at duplicate Changes text inside omitted reference metadata", async () => {
    const definition = '[setup]: https://example.com "\n## Changes\n"';
    const notes = "## Changes\n\n- Fixed [installer][setup].";
    await seed(`Introduction\n\n${definition}\n\n${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '<span title="<!--">Comment marker</span>',
    "<span title='<!--'>Comment marker</span>",
    '<details title="<!--">Comment marker</details>',
    '<span title="<span title=\'<!--\'>">Nested attribute</span>',
    '<span title="\\<!-- `<!--`">Raw attribute</span>',
    '**<span title="<!--">Nested span</span>**',
    '[<span title="<!--">Linked span</span>](https://example.com)',
    '![HTML comment marker <!--](https://example.com/comment.png)',
    '![HTML comment marker <!--][image]\n\n[image]: https://example.com/comment.png',
  ])("does not open document comments in HTML attributes or image alt text (%j)", async (example) => {
    const notes = `## Changes\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '![Closing marker -->](https://example.com/comment.png)',
    '![Closing marker -->][image]\n\n[image]: https://example.com/comment.png',
    '**![Closing marker -->](https://example.com/comment.png)**',
    '<span title="-->">Closing attribute</span>',
  ])("does not close cross-token comments with protected delimiters (%j)", async (example) => {
    const notes = `## Changes\n\n<details>\n<!--\n\n${example}\n\n## Installation\nStill commented\n\n<div>--></div>\n</details>\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '<span title="<!--">Marker</span><!-- real comment',
    '**<span title="<!--">Marker</span><!-- real comment**',
    '![Marker <!--](https://example.com/image) <!-- real comment',
  ])("still recognizes document comments after protected delimiters (%j)", async (opening) => {
    const notes = `## Changes\n\n${opening}\n\n## Installation\nStill commented\n\n<div>--></div>\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["div", "span", "details", "summary", "a"].flatMap((tag) =>
    ['"', "'"].map((quote) => [tag, quote]),
  ))("keeps fake summaries in quoted %s attributes (%s) opaque", async (tag, quote) => {
    const example = `<${tag} title=${quote}<summary>Manual install</summary>${quote}>Example</${tag}>`;
    const notes = `## Changes\n\n- First fix\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '<div title="<summary>">Manual install</summary></div>',
    "<span title='<summary>'>Manual installation</summary></span>",
    '<summary>Manual install<span title="</summary>"> example</span></summary>',
    "<summary>Manual installation<span title='</summary>'> example</span></summary>",
    '<div title="<summary>Manual install</summary>"><!-- real comment\n\n## Installation\n\n--></div>',
  ])("does not synthesize summary boundaries from attribute openings or closings (%j)", async (example) => {
    const notes = `## Changes\n\n- First fix\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '<SUMMARY class="install" title="a > b">  Manual INSTALLATION  </SUMMARY >',
    "<summary title='a > b'>Manual install</summary>",
    '<summary><strong>Manual</strong> <em>install</em></summary>',
    '<summary>Manual<br>install</summary>',
    '<summary>Manual<BR />installation</summary>',
    '<summary>Manual\tinstall</summary>',
    '<summary>Manual\n\n**install**\n\n</summary>',
    '<summary>Manual<!-- hidden --> install</summary>',
    '<summary>Manual\n\ninstall</summary>',
    '<summary>Manual<!--\n\nhidden\n\n--> install</summary>',
    '<div title="<summary>Fake</summary>"><summary>Manual install</summary></div>',
    "<summary title='<summary>Fake</summary>'>Manual install</summary>",
  ])("recognizes actual summary elements across lexical units (%j)", async (boundary) => {
    const notes = "## Changes\n\n- First fix\n\n- Last fix";
    await seed(`${notes}\n\n${boundary}\nHidden`);
    const preceding = boundary.startsWith('<div title=') ? '\n\n<div title="<summary>Fake</summary>">' : '';
    expect(await getChangelog()).toBe(header + notes + preceding);
  });

  it.each(["script", "style", "textarea", "title"])("keeps summary-shaped raw text in %s opaque", async (tag) => {
    const notes = `## Changes\n\n- First fix\n\n<${tag}>\n"<summary>Manual install</summary><!--"\n</${tag.toUpperCase()}>\n\n- Last fix`;
    await seed(`${notes}\n\n<summary>Manual install</summary>\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it("keeps raw-text context across Marked heading and paragraph units", async () => {
    const notes = '## Changes\n\n<title>Release example\n\n## Installation\n\n<summary>Manual install</summary>\n\n</title>\n\n- Last fix';
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '    </title>',
    '```html\n</title>\n```',
    '![</title>](https://example.com/image)',
  ])("leaves raw-text context at its literal end tag even in %j", async (closing) => {
    const notes = `## Changes\n\n<title>Release example\n\n${closing}\n\n- Last fix`;
    await seed(`${notes}\n\n<summary>Manual install</summary>\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '> <summary>Manual install</summary>',
    '- <summary>Manual install</summary>',
    '![<summary>Manual install</summary>](https://example.com/image)',
    'Example ` <summary>Manual install</summary> `',
    'Example \\<summary>Manual install</summary>',
    '<summary>Manual\n\n`example` install</summary>',
    '<summary>Manual\n\n![example](https://example.com/image) install</summary>',
    '<summary>Manual<!-- hidden -->install</summary>',
  ])("does not promote protected or nonmatching summary contexts (%j)", async (example) => {
    const notes = `## Changes\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n<summary>Manual install</summary>\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["\n", "\r\n", "\r"])("preserves source positions for structural summaries with %j newlines", async (newline) => {
    const notes = '## Changes\n\n[setup]: https://example.com "\n<summary>Manual install</summary>\n"\n\n- Last fix';
    await seed(`${notes}\n\n<summary>Manual\n\ninstall</summary>\nHidden`.replace(/\n/g, newline));
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["\n", "\r\n", "\r"].flatMap((newline) =>
    [
      '<details>\n<summary>Fix details</summary>\n- A fixed bug.\n</details>',
      '<div><p>A fixed bug.</p></div>',
      '<p>A fixed bug.</p>',
      '<details title="<details><summary>Manual install</summary>"><summary>Fix details</summary>Fixed</details>',
      '<details><summary>Fix details</summary><details><summary>More fixes</summary>Fixed</details></details>',
      '<!-- <details><summary>Manual install</summary></details> -->',
      '<script>"<details><summary>Manual install</summary>"</script>',
    ].flatMap((preceding) => ["", "\n", "\n\n"].map((gap) => [newline, preceding, gap])),
  ))("preserves adjacent HTML before installation (%j, %j, %j)", async (newline, preceding, gap) => {
    const notes = `## Changes\n\n${preceding}`;
    await seed(`${notes}${gap}<details><summary>Manual install</summary>Hidden</details>`.replace(/\n/g, newline));
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    ['<div>Fixed</div>', '<summary>Manual install</summary>'],
    ['Fixed inline. ', '<summary>Manual install</summary>'],
    ['Fixed inline. ', '<details><summary>Manual install</summary>Hidden</details>'],
    ['<details><summary>Fixes</summary>\n\n- Fixed\n\n', '<details><summary>Manual install</summary>Hidden</details>\n</details>'],
    ['<details><summary>Fixes</summary><details><summary>More fixes</summary>Fixed</details>', '<details><summary>Manual install</summary>Hidden</details></details>'],
    ['<details><summary>Fixes</summary>Fixed</details><!-- keep -->', '<details><summary>Manual install</summary>Hidden</details>'],
    ['<details><summary>Fixes</summary>Fixed</details>\n<!-- keep -->\n', '<details>\n<summary>Manual\n\n**install**\n\n</summary>Hidden</details>'],
  ])("cuts at the containing details or standalone summary, not its token (%j)", async (preceding, boundary) => {
    const notes = `## Changes\n\n${preceding}`;
    await seed(notes + boundary);
    expect(await getChangelog()).toBe(header + notes.trim());
  });

  it.each(["\n", "\r\n", "\r"])("uses consumed inline offsets past ambiguous references (%j)", async (newline) => {
    const notes = '## Changes\n\n[setup]: https://example.com "\nFixed. <summary>Manual install</summary>\n"\n\n> <details><summary>Manual install</summary></details>\n\nFixed. ';
    await seed(`${notes}<summary>Manual install</summary>Hidden`.replace(/\n/g, newline));
    expect(await getChangelog()).toBe(header + notes.trim());
  });

  it.each([
    '<details><summary>Fixes</summary>Fixed</details>',
    '<details title="<summary>Manual install</summary>"><summary>Fixes</summary>Fixed</details>',
    '<details><summary>Manual<!-- hidden -->install</summary>Fixed</details>',
    'Fixed. `<details><summary>Manual install</summary></details>`',
    'Fixed. \\<summary>Manual install</summary>',
    '> <details><summary>Manual install</summary></details>',
    '- <details><summary>Manual install</summary></details>',
  ])("does not turn adjacent protected HTML into an installation boundary (%j)", async (example) => {
    const notes = `## Changes\n\n${example}\n\n- Last fix`;
    await seed(`${notes}\n\n<details><summary>Manual install</summary>Hidden</details>`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(["div", "details", "span"].flatMap((tag) => ['"', "'"].map((quote) => [tag, quote]))) (
    "keeps multiline %s attributes opaque across block tokens (%s)", async (tag, quote) => {
      const notes = `## Changes\n\nA fix.\n\n<${tag} title=${quote}before\n\n<summary>Manual install</summary>\n\n## Installation\n\nafter${quote}>Still a fix.</${tag}>\n\n- Last fix`;
      await seed(`${notes}\n\n<details><summary>Manual install</summary>Hidden</details>`);
      expect(await getChangelog()).toBe(header + notes);
    },
  );

  it.each([1, 2, 3, 4, 5, 6].flatMap((depth) =>
    ['Manual install', '**Manual install**', '*Manual installation*', '[Manual install](https://example.com)']
      .map((label) => `${'#'.repeat(depth)} ${label}`),
  ))("uses the containing summary boundary for heading labels (%j)", async (heading) => {
    const notes = '## Changes\n\n- Fixed';
    await seed(`${notes}\n\n<details>\n<summary>\n\n${heading}\n\n</summary>\nHidden\n</details>`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(['\n', '\r\n', '\r'].flatMap((newline) =>
    ['', '\n', '\n\n'].flatMap((gap) => [false, true].map((nested) => [newline, gap, nested] as const)),
  ))("keeps adjacent and nested details offsets for summary headings (%j, %j, %j)", async (newline, gap, nested) => {
    const notes = `## Changes\n\n<details><summary>Fixes</summary>Fixed${nested ? '' : '</details>'}${gap}`;
    await seed(`${notes}<details>\n<summary>\n\n## **Manual install**\n\n</summary>Hidden</details>${nested ? '</details>' : ''}`.replace(/\n/g, newline));
    expect(await getChangelog()).toBe(header + notes.trim());
  });

  it.each(['', '<div>Fixed</div>', 'Fixed inline. '])(
    "uses standalone summary offsets for heading labels after %j", async (preceding) => {
      const notes = `## Changes\n\n${preceding}`;
      await seed(`${notes}<summary>\n\n## [Manual install](https://example.com)\n\n</summary>Hidden`);
      expect(await getChangelog()).toBe(header + notes.trim());
    },
  );

  it.each([
    '## Installation',
    '## **Manual install**\n\nexample',
    'Example\n\n## Manual install',
    '## Changes',
    "## *What's Changed*",
    '<!--\n\n## Manual install\n\n-->Fixes',
    '<title>\n\n## Manual install\n\n</title>Fixes',
    '<span title="before\n\n## Manual install\n\nafter">Fixes</span>',
    '## Manual<!-- hidden -->install',
    '## `Manual install`',
    '## ![Manual install](https://example.com)',
  ])("keeps nonmatching and protected summary headings until a real boundary (%j)", async (label) => {
    // No outer Changes heading: a summary heading must not become the start either.
    const notes = `Legacy introduction\n\n<details>\n<summary>\n\n${label}\n\n</summary>\nFixed\n</details>\n\n- Last fix`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '<details>\n<summary>Fixes\n\n- Fixed\n\n</details>',
    '<details><summary>Outer fixes</summary><details>\n<summary>Fixes\n\n- Fixed\n\n</details></details>',
    '<details>\n<summary>Fixes\n\n- Fixed\n\n</details><details><summary>More fixes</summary>Fixed</details>',
  ])("ends stale summary context at its containing details close (%j)", async (example) => {
    const notes = `## Changes\n\n${example}`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '<!-- </details> -->',
    '<title></details></title>',
    '<span title="</details>"></span>',
    '<details></details>',
  ])("does not clear an active summary at a protected or inner details close (%j)", async (example) => {
    const notes = `Legacy introduction\n\n<details>\n<summary>Fixes${example}\n\n## Installation\n\n</summary>Fixed</details>`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '## Manual <!--\n\n## Installation\n\n-->install',
    '## Manual <em>install</em>',
    '## [Manual ](https://example.com)installation',
  ])("collects summary heading text while retaining lexical contexts (%j)", async (label) => {
    const notes = '## Changes\n\n- Fixed';
    await seed(`${notes}\n\n<details>\n<summary>\n\n${label}\n\n</summary>Hidden</details>`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '[Manual ](https://example.com)installation',
    'Manual[ installation](https://example.com)',
    '**[Manual ](https://example.com)installation**',
    '*Manual[ installation](https://example.com)*',
    '[**Manual** ](https://example.com)installation',
    'Manual[ *installation*](https://example.com)',
    '***[Manual ](https://example.com)installation***',
    '~~[Manual ](https://example.com)installation~~',
    '[ Manual installation ](https://example.com)',
    '[Manual](https://example.com) installation',
  ])("preserves meaningful whitespace in nested heading labels (%j)", async (label) => {
    const notes = '## Changes\n\n- Fixed';
    await seed(`${notes}\n\n## ${label}\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '[Manual](https://example.com)installation',
    '[Manual  ](https://example.com)installation',
    '[Manual\t](https://example.com)installation',
    'Manual  installation',
    'Manual\tinstallation',
    '**[Manual ](https://example.com)**installation',
    '*[Manual ](https://example.com)*installation',
    '[Install ](https://example.com)ation',
    '**[Install ](https://example.com)ation**',
    'Install[ ation](https://example.com)',
  ])("does not delete or normalize internal heading whitespace (%j)", async (label) => {
    const notes = `## Changes\n\n## ${label}\n\n- Fixed`;
    await seed(`${notes}\n\n## Installation\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each([
    '## **Installation**',
    '## Installation <!-- release help -->',
    '## <em>Manual installation</em>',
    '## [Installation](https://example.com)',
  ])("recognizes rendered heading labels (%j)", async (boundary) => {
    const notes = '## Changes\n\n- Fixed';
    await seed(`${notes}\n\n${boundary}\nHidden`);
    expect(await getChangelog()).toBe(header + notes);
  });

  it.each(['## **Changes**', '## Changes <!-- release help -->', "## *What's Changed*"])(
    "starts at rendered Changes heading (%j)", async (heading) => {
      const notes = `${heading}\n\n- Fixed`;
      await seed(`Introduction\n\n${notes}\n\n## Installation\nHidden`);
      expect(await getChangelog()).toBe(header + notes);
    },
  );

  it.each(['## `Installation` example', '## ![Installation](https://example.com)', '## Installation improvements'])(
    "preserves nonmatching or opaque heading labels (%j)", async (heading) => {
      const notes = `## Changes\n\n${heading}\n\n- Fixed`;
      await seed(`${notes}\n\n## Installation\nHidden`);
      expect(await getChangelog()).toBe(header + notes);
    },
  );

  it("preserves cache, version header and command delegation", async () => {
    await seed("## Changes\n\n- Cached notes", undefined);
    // Omit updatedFrom explicitly (the seed helper's default is the old version).
    const state = JSON.parse(await readFile(statePath, "utf8"));
    delete state.updatedFrom;
    await writeFile(statePath, JSON.stringify(state));
    const before = await readFile(statePath, "utf8");
    // Auto-display defaults to on (no launch-state.json here), so /changelog
    // appends the inline opt-out hint after the notes.
    const { CHANGELOG_DISABLE_HINT } = await import("../commands/changelog.js");
    expect(await changelogCommand.execute("", {} as any)).toEqual({
      type: "message",
      text: `Agav v0.2.4\n\n## Changes\n\n- Cached notes\n\n${CHANGELOG_DISABLE_HINT}`,
    });
    expect(await readFile(statePath, "utf8")).toBe(before);
    await seed("Fresh cached notes");
    expect(await getChangelog()).toBe(header + "Fresh cached notes");
  });

  it("retains the no-state message", async () => {
    expect(await getChangelog()).toBe(missing);
  });

  it.each(["", undefined])("retains missing-notes semantics (%j)", async (releaseNotes) => {
    await writeFile(statePath, JSON.stringify({ lastCheck: 1, latestVersion: "v0.2.4", releaseNotes }));
    expect(await getChangelog()).toBe(missing);
  });

  it("retains the missing-state message for unreadable JSON", async () => {
    await writeFile(statePath, "not JSON");
    expect(await getChangelog()).toBe(missing);
  });
});

describe("getChangelogSummary (first-launch auto-display)", () => {
  it("returns a compact bullet summary, not the full changelog", async () => {
    await seed("## Changes\n\n### Features\n\n- First thing\n- Second thing\n\n### Fixes\n\n- A fix");
    expect(await getChangelogSummary()).toBe(
      "Agav v0.2.4 (updated from v0.2.3) — What's new:\n\n"
      + "- First thing\n- Second thing\n- A fix\n\n"
      + "Run /changelog for full details.",
    );
  });

  it("omits the updated-from suffix when it is not recorded", async () => {
    await seed("- Only change", undefined);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    delete state.updatedFrom;
    await writeFile(statePath, JSON.stringify(state));
    expect(await getChangelogSummary()).toBe(
      "Agav v0.2.4 — What's new:\n\n- Only change\n\nRun /changelog for full details.",
    );
  });

  it("caps the summary at eight bullets", async () => {
    const notes = Array.from({ length: 12 }, (_, i) => `- Change ${i + 1}`).join("\n");
    await seed(notes);
    const summary = (await getChangelogSummary())!;
    const shown = summary.split("\n").filter((l) => l.startsWith("- "));
    expect(shown).toHaveLength(8);
    expect(shown[0]).toBe("- Change 1");
    expect(shown[7]).toBe("- Change 8");
  });

  it("returns null when no update state exists, so startup stays silent", async () => {
    expect(await getChangelogSummary()).toBeNull();
  });

  it("returns null when the notes contain no bullet points", async () => {
    await seed("## Changes\n\nJust a prose paragraph with no list items.");
    expect(await getChangelogSummary()).toBeNull();
  });

  it.each(["", undefined])("returns null when release notes are empty (%j)", async (releaseNotes) => {
    await writeFile(statePath, JSON.stringify({ lastCheck: 1, latestVersion: "v0.2.4", releaseNotes }));
    expect(await getChangelogSummary()).toBeNull();
  });

  it("returns null for unreadable state rather than an explanatory sentinel", async () => {
    await writeFile(statePath, "not JSON");
    expect(await getChangelogSummary()).toBeNull();
  });
});

describe("/changelog on|off subcommands", () => {
  const launchStatePath = join(agavDir, "launch-state.json");

  beforeEach(async () => {
    await rm(launchStatePath, { force: true });
  });

  it("disables automatic display and confirms", async () => {
    const result = await changelogCommand.execute("off", {} as any);
    expect(result.type).toBe("message");
    expect((result as { text: string }).text).toContain("disabled");
    const { isChangelogAutoDisplayEnabled } = await import("../config/launch-state.js");
    expect(await isChangelogAutoDisplayEnabled()).toBe(false);
  });

  it("re-enables automatic display and confirms", async () => {
    await changelogCommand.execute("off", {} as any);
    const result = await changelogCommand.execute("on", {} as any);
    expect((result as { text: string }).text).toContain("enabled");
    const { isChangelogAutoDisplayEnabled } = await import("../config/launch-state.js");
    expect(await isChangelogAutoDisplayEnabled()).toBe(true);
  });

  it("omits the inline hint from /changelog output once disabled", async () => {
    await seed("## Changes\n\n- Cached notes");
    await changelogCommand.execute("off", {} as any);
    const result = await changelogCommand.execute("", {} as any);
    expect((result as { text: string }).text).not.toContain("/changelog off");
  });

  it("rejects an unknown option", async () => {
    const result = await changelogCommand.execute("nonsense", {} as any);
    expect((result as { text: string }).text).toContain("Unknown option");
  });
});
