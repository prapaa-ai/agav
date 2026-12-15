import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isWithinRoot } from "./path-guard.js";

/**
 * Canonical start directory for a `run_command` cwd, whether it lies outside
 * the workspace (the current working directory), and whether it exists. Symlinks
 * are resolved when the path exists. A path that does not exist is judged
 * lexically; the tool rejects it when it runs, and a call in the same batch may
 * create it (for example as a symlink), so callers must not auto-approve it.
 */
export function resolveShellCwd(cwd: string): { dir: string; outside: boolean; exists: boolean } {
  const workspace = realpathSync(process.cwd());
  const requested = resolve(process.cwd(), cwd);
  let dir: string;
  let exists = true;
  try { dir = realpathSync(requested); }
  catch { dir = requested; exists = false; }
  return { dir, outside: !isWithinRoot(workspace, dir), exists };
}
