import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_MENTION_BYTES, readDirectoryContext } from "../utils/file-context.js";

const HINT = "Use read_file with start_line/end_line to read the rest of a file.";
const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

describe("the context of a mentioned directory", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "agav-directory-")));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("says how much of a long file it shows", async () => {
    await writeFile(join(dir, "exact.txt"), `${numbered(100)}\n`);
    await writeFile(join(dir, "long.txt"), `${numbered(250)}\n`);
    await writeFile(join(dir, "short.txt"), "one\r\ntwo");

    const { output, warnings } = await readDirectoryContext(dir);

    expect(output).toBe([
      `<directory_context path="${dir}" files="3">`,
      `--- exact.txt ---\n${numbered(100)}\n`,
      `--- long.txt (showing 100 of 250 lines) ---\n${numbered(100)}\n`,
      "--- short.txt ---\none\ntwo\n",
      HINT,
      "</directory_context>",
    ].join("\n"));
    expect(warnings).toEqual([]);
  });

  it("does not mention read_file when it shows everything", async () => {
    await writeFile(join(dir, "empty.txt"), "");
    await writeFile(join(dir, "short.txt"), "one\n");

    const { output } = await readDirectoryContext(dir);

    expect(output).toBe(`<directory_context path="${dir}" files="2">\n--- empty.txt ---\n\n\n--- short.txt ---\none\n</directory_context>`);
  });

  it("leaves out a line that is too long, and goes on with the other files", async () => {
    await writeFile(join(dir, "bundle.min.js"), `// license\n${"x".repeat(MAX_MENTION_BYTES)}\n// end\n`);
    await writeFile(join(dir, "index.html"), "<p>hello</p>\n");

    const { output, warnings } = await readDirectoryContext(dir);

    expect(output).toContain("--- bundle.min.js (showing 1 of 3 lines) ---\n// license\n\n--- index.html ---\n<p>hello</p>\n");
    expect(output).toContain(HINT);
    expect(warnings).toEqual(["Directory has more than 100KB of text; the rest was omitted."]);
  });

  it("shares one limit between all files", async () => {
    const line = "é".repeat(500);
    for (const name of ["a", "b", "c", "d"]) await writeFile(join(dir, name), `${line}\n`.repeat(40));

    const { output, warnings } = await readDirectoryContext(dir);

    expect(output.match(/^--- .*$/gm)).toEqual([
      "--- a ---", "--- b ---", "--- c (showing 22 of 40 lines) ---", "--- d (showing 0 of 40 lines) ---",
    ]);
    expect(Buffer.byteLength(output)).toBeLessThan(MAX_MENTION_BYTES + 1000);
    expect(warnings).toHaveLength(1);
  });
});
