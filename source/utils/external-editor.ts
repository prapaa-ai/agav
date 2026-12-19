import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ExternalEditResult =
  | { ok: true; text: string }
  | { ok: false; message: string };

export const NO_EDITOR_MESSAGE = "No editor configured. Set $VISUAL or $EDITOR to edit the prompt externally.";

/** `$VISUAL`, then `$EDITOR`, as readline and git pick them; null when neither is set. */
export function externalEditorCommand(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.VISUAL?.trim() || env.EDITOR?.trim() || null;
}

/** Quote a path as one shell word for the platform's default shell. */
function quotePath(path: string): string {
  if (process.platform === "win32") return `"${path}"`;
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/**
 * Open `text` in the user's editor and return what they saved.
 *
 * The editor value runs through the shell, as git does, so values that carry
 * arguments or quoted paths (`code --wait`, `"/opt/My Editor/bin/edit" -w`)
 * work as written. The temporary file is removed whatever the outcome.
 */
export async function editInExternalEditor(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExternalEditResult> {
  const editor = externalEditorCommand(env);
  if (!editor) return { ok: false, message: NO_EDITOR_MESSAGE };

  const dir = await mkdtemp(join(tmpdir(), "agav-prompt-"));
  const file = join(dir, "prompt.md");
  try {
    try {
      await writeFile(file, text, "utf-8");
    } catch (error) {
      return { ok: false, message: `Could not write the prompt for the editor: ${(error as Error).message}` };
    }
    const failure = await new Promise<string | null>((resolve) => {
      const child = spawn(`${editor} ${quotePath(file)}`, { stdio: "inherit", shell: true, env });
      child.on("error", (error) => resolve(`Editor failed to start: ${error.message}`));
      child.on("exit", (code, signal) => {
        if (code === 0) resolve(null);
        else resolve(`Editor exited with ${signal ? `signal ${signal}` : `code ${code}`}; prompt left unchanged.`);
      });
    });
    if (failure) return { ok: false, message: failure };
    let saved: string;
    try {
      saved = await readFile(file, "utf-8");
    } catch (error) {
      return { ok: false, message: `Could not read the edited prompt: ${(error as Error).message}` };
    }
    // Editors end a saved file with a newline the user never typed; drop it
    // unless the draft already ended with one.
    return { ok: true, text: /\n$/.test(text) ? saved : saved.replace(/\r?\n$/, "") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
