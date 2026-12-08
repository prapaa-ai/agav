import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

// Bun's process.cwd() can return an unresolved value (e.g. the literal "." when
// PWD is relative in the launch environment), which would surface verbatim in
// /status and the startup banner. Resolve against the kernel's real working
// directory so the displayed path is always absolute, with layered fallbacks
// that never throw.
export function resolvedCwd(): string {
  const raw = process.cwd();
  if (isAbsolute(raw)) return raw;
  try {
    return realpathSync(".");
  } catch {
    return resolve(raw);
  }
}
