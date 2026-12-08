import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NO_EDITOR_MESSAGE, editInExternalEditor, externalEditorCommand } from "../utils/external-editor.js";

/**
 * A stand-in editor: records its argv and the file it was given, then appends
 * to the file, or exits with the code in its first argument when it is numeric.
 */
const fakeEditorDirs: string[] = [];

function fakeEditor(): { command: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "agav-fake-editor-"));
  fakeEditorDirs.push(dir);
  const script = join(dir, "edit.mjs");
  const log = join(dir, "log.json");
  writeFileSync(script, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "const file = args.at(-1);",
    `writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, file, before: readFileSync(file, 'utf-8') }));`,
    "if (/^\\d+$/.test(args[0])) process.exit(Number(args[0]));",
    "appendFileSync(file, ' edited\\n');",
  ].join("\n"));
  return { command: `"${process.execPath}" "${script}"`, log };
}

describe("external editor", () => {
  afterEach(() => {
    for (const dir of fakeEditorDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("prefers $VISUAL over $EDITOR and reports none when both are unset or blank", () => {
    expect(externalEditorCommand({ VISUAL: "code --wait", EDITOR: "vim" })).toBe("code --wait");
    expect(externalEditorCommand({ VISUAL: " ", EDITOR: "vim" })).toBe("vim");
    expect(externalEditorCommand({ VISUAL: "", EDITOR: "  " })).toBeNull();
  });

  it("round-trips the draft through an editor command with arguments and removes the temp file", async () => {
    const editor = fakeEditor();
    const draft = "fix this\n<<Pasted #1 · 2k chars, 40 lines>> and <<Image #2 · 800x600>>";

    const result = await editInExternalEditor(draft, { ...process.env, VISUAL: `${editor.command} --wait` });

    const log = JSON.parse(readFileSync(editor.log, "utf-8")) as { args: string[]; file: string; before: string };
    expect(log.args).toEqual(["--wait", log.file]);
    expect(log.before).toBe(draft);
    expect(result).toEqual({ ok: true, text: `${draft} edited` });
    expect(existsSync(log.file)).toBe(false);
  });

  it("keeps a trailing newline the draft already had", async () => {
    const editor = fakeEditor();

    const result = await editInExternalEditor("line one\n", { ...process.env, VISUAL: editor.command });

    expect(result).toEqual({ ok: true, text: "line one\n edited\n" });
  });

  it("reports a failing editor without returning text and still removes the temp file", async () => {
    const editor = fakeEditor();

    const result = await editInExternalEditor("draft", { ...process.env, VISUAL: "", EDITOR: `${editor.command} 3` });

    expect(result).toEqual({ ok: false, message: "Editor exited with code 3; prompt left unchanged." });
    const log = JSON.parse(readFileSync(editor.log, "utf-8")) as { file: string };
    expect(existsSync(log.file)).toBe(false);
  });

  it("does nothing when no editor is configured", async () => {
    expect(await editInExternalEditor("draft", {})).toEqual({ ok: false, message: NO_EDITOR_MESSAGE });
  });
});
