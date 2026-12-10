import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgavDir } from "../config/config.js";

const INSTRUCTION_FILES = ["AGAV.md", ".agavrc"];

/** An instruction file that exists on disk. `bytes` is its size as read. */
export interface InstructionFile {
  path: string;
  bytes: number;
}

/** A file that exists but is not used, and why. */
export interface SkippedInstructionFile extends InstructionFile {
  reason: "empty" | "overridden";
}

/** Which instruction files `loadProjectInstructions` uses, without their contents. */
export interface InstructionSources {
  global: InstructionFile | null;
  project: InstructionFile | null;
  skipped: SkippedInstructionFile[];
}

interface ReadFile extends InstructionFile {
  content: string;
}

async function readInstructionFile(path: string): Promise<ReadFile | null> {
  try {
    const raw = await readFile(path, "utf-8");
    return { path, bytes: Buffer.byteLength(raw, "utf-8"), content: raw.trim() };
  } catch {
    return null; // File doesn't exist
  }
}

async function resolveInstructionFiles(): Promise<{
  global: ReadFile | null;
  project: ReadFile | null;
  skipped: SkippedInstructionFile[];
}> {
  const skipped: SkippedInstructionFile[] = [];
  const skip = (file: ReadFile, reason: SkippedInstructionFile["reason"]) =>
    skipped.push({ path: file.path, bytes: file.bytes, reason });

  let global = await readInstructionFile(join(getAgavDir(), "AGAV.md"));
  if (global && !global.content) {
    skip(global, "empty");
    global = null;
  }

  // AGAV.md takes precedence over .agavrc: the first non-empty file wins.
  let project: ReadFile | null = null;
  const cwd = process.cwd();
  for (const file of INSTRUCTION_FILES) {
    const found = await readInstructionFile(join(cwd, file));
    if (!found) continue;
    if (!found.content) skip(found, "empty");
    else if (project) skip(found, "overridden");
    else project = found;
  }

  return { global, project, skipped };
}

export async function loadProjectInstructions(): Promise<string | null> {
  const { global, project } = await resolveInstructionFiles();
  if (global && project) {
    return `${global.content}\n\n${project.content}`;
  }
  return global?.content ?? project?.content ?? null;
}

/** Report the instruction files in use (paths and sizes only, never contents). */
export async function describeInstructionSources(): Promise<InstructionSources> {
  const { global, project, skipped } = await resolveInstructionFiles();
  const info = (file: ReadFile | null): InstructionFile | null =>
    file ? { path: file.path, bytes: file.bytes } : null;
  return { global: info(global), project: info(project), skipped };
}
