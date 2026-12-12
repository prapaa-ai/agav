import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isWithinRoot } from "./path-guard.js";

/**
 * Canonical start directory for a `run_command` cwd, and whether it lies outside
 * the workspace (the current working directory). Symlinks are resolved when the
 * path exists. A path that does not exist is judged lexically, and the tool
 * rejects it anyway, so it cannot run.
 */
export function resolveShellCwd(cwd: string): { dir: string; outside: boolean } {
  const workspace = realpathSync(process.cwd());
  const requested = resolve(process.cwd(), cwd);
  let dir: string;
  try { dir = realpathSync(requested); }
  catch { dir = requested; }
  return { dir, outside: !isWithinRoot(workspace, dir) };
}
