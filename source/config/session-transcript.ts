import { createHash } from "node:crypto";
import { access, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { TranscriptState } from "../agent/conversation.js";
import type { Message } from "../providers/types.js";
import { writeAtomic } from "../background-jobs/storage/atomic-file.js";
import { getAgavDir } from "./config.js";

/** Both mirrors point to the same immutable archived prefix. No full history in
 * runtime.json (rewritten even for progress deltas), or duplicate archive per generation. */
export interface TranscriptCheckpoint {
  transcriptHead?: string;
  transcriptTailStart?: number;
  transcriptComplete?: boolean;
}

function directory(id: string, runtimeRoot = join(getAgavDir(), "session-runtimes")): string {
  if (!id || /[/\\\0]/.test(id) || id === "." || id === "..") throw new Error("Invalid transcript session id");
  return join(runtimeRoot, ".transcripts", id);
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
// Content-addressed links share the entire unchanged prefix with earlier checkpoints.
const knownHeads = new WeakMap<Message, { dir: string; index: number; previous?: string; head: string }>();

export async function checkpointTranscript(id: string, state?: TranscriptState, runtimeRoot?: string): Promise<TranscriptCheckpoint> {
  const dir = directory(id, runtimeRoot);
  let head: string | undefined;
  const prefix = state?.transcriptPrefix ?? [];
  for (let i = 0; i < prefix.length; i++) {
    const message = prefix[i]!;
    const cached = knownHeads.get(message);
    if (cached && cached.dir === dir && cached.index === i && cached.previous === head) {
      head = cached.head;
      continue;
    }
    const raw = JSON.stringify({ previous: head, message });
    const hash = digest(raw);
    const path = join(dir, hash);
    try { await access(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await writeAtomic(path, raw);
    }
    knownHeads.set(message, { dir, index: i, previous: head, head: hash });
    head = hash;
  }
  return { transcriptHead: head, transcriptTailStart: state?.transcriptTailStart, transcriptComplete: state?.transcriptComplete };
}

export async function readTranscriptPrefix(id: string, head: string | undefined, runtimeRoot?: string): Promise<Message[]> {
  const dir = directory(id, runtimeRoot);
  const prefix: Message[] = [];
  while (head !== undefined) {
    if (typeof head !== "string" || !/^[a-f0-9]{64}$/.test(head)) throw new Error(`Invalid transcript checkpoint: ${id}`);
    const raw = await readFile(join(dir, head), "utf8");
    if (digest(raw) !== head) throw new Error(`Corrupt transcript checkpoint: ${id}`);
    const { previous, message } = JSON.parse(raw);
    prefix.push(message);
    head = previous;
  }
  return prefix.reverse();
}

export function deleteTranscript(id: string): Promise<void> {
  return rm(directory(id), { recursive: true, force: true });
}

/** Materialize the export view for a selected saved session (not provider input). */
export async function readSessionTranscript(record: TranscriptCheckpoint & { id: string; messages: Message[] }): Promise<Message[]> {
  if (record.transcriptTailStart === undefined) return record.messages;
  return [...await readTranscriptPrefix(record.id, record.transcriptHead), ...record.messages.slice(record.transcriptTailStart)];
}
