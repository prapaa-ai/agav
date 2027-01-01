import { listSessions, deleteSession, renameSession, restoreSessionImages, type SessionRecord } from "../config/history.js";
import { buildOpenAISftRecord, describeMissingReasoning, formatOpenAISftJsonl, writeSftJsonlFile, type OpenAISftRecord } from "../utils/sft-export.js";
import { readSessionTranscript } from "../config/session-transcript.js";
import { stripVTControlCharacters } from "node:util";

const safe = (value: string) => stripVTControlCharacters(value).replace(/[\r\n]+/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");

const EXPORT_USAGE = "Usage: agav sessions export <id-or-prefix|--all> [--output <path>|-o <path>] [--sanitize] [--format jsonl|openai]\n";

async function runSessionsExport(args: string[]): Promise<number> {
  let all = false;
  let sanitize = false;
  let format = "jsonl";
  let outputPath: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--all") {
      all = true;
    } else if (arg === "--sanitize") {
      sanitize = true;
    } else if (arg === "--output" || arg === "-o") {
      const value = args[++i];
      if (!value?.trim() || value.startsWith("-")) {
        console.error(`\nError: ${arg} requires a non-empty file path.\n${EXPORT_USAGE}`);
        return 1;
      }
      outputPath = value;
    } else if (arg.startsWith("--output=")) {
      const value = arg.slice("--output=".length);
      if (!value.trim()) {
        console.error(`\nError: --output requires a non-empty file path.\n${EXPORT_USAGE}`);
        return 1;
      }
      outputPath = value;
    } else if (arg === "--format") {
      const value = args[++i];
      if (!value?.trim() || value.startsWith("-")) {
        console.error(`\nError: --format requires a value (jsonl or openai).\n${EXPORT_USAGE}`);
        return 1;
      }
      format = value;
    } else if (arg.startsWith("--format=")) {
      format = arg.slice("--format=".length);
    } else if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${safe(arg)}'\n${EXPORT_USAGE}`);
      return 1;
    } else {
      positional.push(arg);
    }
  }

  if (format !== "jsonl" && format !== "openai") {
    console.error(`\nError: Unsupported export format '${safe(format)}'. Supported formats: jsonl, openai\n`);
    return 1;
  }

  if (all && positional.length > 0) {
    console.error(`\nError: Cannot combine --all with a session ID.\n${EXPORT_USAGE}`);
    return 1;
  }

  if (positional.length > 1) {
    console.error(`\nError: Unexpected argument '${safe(positional[1]!)}'\n${EXPORT_USAGE}`);
    return 1;
  }

  const id = positional[0]?.trim();
  if (!all && !id) {
    console.error(`\nError: Provide a session ID or --all.\n${EXPORT_USAGE}`);
    return 1;
  }

  const sessions = await listSessions(id);
  let targets = sessions;
  if (!all) {
    const exact = sessions.find((s) => s.id === id);
    const matching = exact ? [exact] : sessions.filter((s) => s.id.startsWith(id!));
    if (matching.length === 0) {
      console.error(`\nError: Session '${safe(id!)}' not found.\n`);
      return 1;
    }
    if (matching.length > 1) {
      console.error(`\nError: Ambiguous session ID prefix '${safe(id!)}' matches ${matching.length} sessions.\n`);
      return 1;
    }
    targets = matching;
  }

  const records: OpenAISftRecord[] = [];
  const missingReasoning: string[] = [];
  for (const session of targets) {
    // listSessions() keeps image sidecar references; exports need the image data itself.
    const { record, reasoning } = buildOpenAISftRecord(await readSessionTranscript(await restoreSessionImages(session)), {
      format: format === "openai" ? "openai" : "distillation",
      systemPrompt: session.systemPrompt,
      tools: session.tools,
      sanitize,
    });
    if (!record) continue;
    records.push(record);
    const warning = format !== "openai" && describeMissingReasoning(reasoning);
    if (warning) missingReasoning.push(warning);
  }

  if (records.length === 0) {
    console.error(all
      ? "\nError: No exportable sessions with a trainable assistant turn found.\n"
      : `\nError: Session '${safe(targets[0]!.id)}' has no exportable messages with a trainable assistant turn.\n`);
    return 1;
  }

  if (records.length < targets.length) console.error(`Skipped ${targets.length - records.length} session(s) without a trainable assistant turn.`);

  // Warnings go to stderr so piped stdout stays valid JSONL.
  if (missingReasoning.length > 0) {
    console.error(records.length === 1
      ? `Warning: ${missingReasoning[0]}`
      : `Warning: ${missingReasoning.length} of ${records.length} exported sessions have no reasoning traces (reasoning_content).`);
  }

  const jsonl = formatOpenAISftJsonl(records);
  if (outputPath) {
    try {
      await writeSftJsonlFile(outputPath, jsonl);
    } catch (error) {
      console.error(`\nError: Failed to write export: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    console.log(`Exported ${records.length} session${records.length === 1 ? "" : "s"} to ${outputPath}`);
    return 0;
  }

  try {
    await writeStdout(jsonl);
    return 0;
  } catch (error) {
    console.error(`Error: Failed to write export: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** main exits explicitly, so wait for the entire payload (including pipe backpressure). */
export async function writeStdout(text: string): Promise<void> {
  const stdout = process.stdout;
  // Node also emits an error event for a failed write; the write callback reports the failure.
  const onError = () => {};
  stdout.once("error", onError);
  try {
    await new Promise<void>((resolve, reject) => stdout.write(text, "utf8", error => error ? reject(error) : resolve()));
  } finally {
    stdout.off("error", onError);
  }
}

function sessionMetadata(session: SessionRecord) {
  return {
    id: session.id,
    title: session.title,
    provider: session.provider,
    model: session.model,
    createdAt: session.createdAt ?? session.updatedAt ?? null,
    updatedAt: session.updatedAt ?? null,
    messageCount: session.messages.length,
  };
}

// JSON.stringify escapes C0 controls; also escape DEL and C1 controls so
// persisted metadata cannot emit raw terminal sequences.
function toSafeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[\x7f-\x9f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const LIST_USAGE = "Usage: agav sessions list [--json|--format table|json] [-n <N>|--max-count <N>]\n";

function parseTimestamp(value: unknown): Date | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time;
}

/** Last activity in UTC: updatedAt, or createdAt when updatedAt is missing or invalid. */
function formatActivity(session: SessionRecord): string {
  const time = parseTimestamp(session.updatedAt) ?? parseTimestamp(session.createdAt);
  return time ? time.toISOString().slice(0, 16).replace("T", " ") : "unknown";
}

async function runSessionsList(args: string[]): Promise<number> {
  let json = false;
  let limit: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let format: string | undefined;
    let count: string | undefined;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      format = arg === "--format" ? args[++i] : arg.slice("--format=".length);
      if (!format?.trim() || format.startsWith("-")) {
        console.error(`\nError: --format requires a value (table or json).\n${LIST_USAGE}`);
        return 1;
      }
    } else if (arg === "-n" || arg === "--max-count") {
      count = args[++i] ?? "";
    } else if (arg.startsWith("--max-count=")) {
      count = arg.slice("--max-count=".length);
    } else if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${safe(arg)}'\n${LIST_USAGE}`);
      return 1;
    } else {
      console.error(`\nError: Unexpected argument '${safe(arg)}'\n${LIST_USAGE}`);
      return 1;
    }

    if (format !== undefined) {
      if (format !== "json" && format !== "table") {
        console.error(`\nError: Unsupported list format '${safe(format)}'. Supported formats: table, json\n`);
        return 1;
      }
      json = format === "json";
    }
    if (count !== undefined) {
      if (!/^[1-9]\d*$/.test(count)) {
        console.error(`\nError: ${arg.startsWith("--max-count") ? "--max-count" : "-n"} requires a positive integer.\n${LIST_USAGE}`);
        return 1;
      }
      limit = Number(count);
    }
  }

  // listSessions() returns the most recent sessions first.
  const sessions = (await listSessions()).slice(0, limit);

  let output: string;
  if (json) {
    output = toSafeJson(sessions.map(sessionMetadata));
  } else if (sessions.length === 0) {
    output = "No saved sessions.";
  } else {
    const rows = sessions.map((s) => [safe(s.id).slice(0, 8), formatActivity(s), safe(s.model), safe(s.title)]);
    const widths = [0, 1, 2].map((col) => rows.reduce((max, row) => Math.max(max, row[col]!.length), 0));
    output = rows.map((row) => row.map((cell, col) => (col < 3 ? cell.padEnd(widths[col]!) : cell)).join("  ").trimEnd()).join("\n");
  }

  try {
    await writeStdout(`${output}\n`);
    return 0;
  } catch (error) {
    console.error(`Error: Failed to write session list: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Find a session by exact ID, then by unique prefix. Reports a missing or ambiguous ID and returns undefined. */
async function findSession(id: string): Promise<SessionRecord | undefined> {
  const sessions = await listSessions(id);
  const exact = sessions.find((s) => s.id === id);
  const matching = exact ? [exact] : sessions.filter((s) => s.id.startsWith(id));
  if (matching.length === 0) {
    console.error(`\nError: Session '${safe(id)}' not found.\n`);
    return undefined;
  }
  if (matching.length > 1) {
    console.error(`\nError: Ambiguous session ID prefix '${safe(id)}' matches ${matching.length} sessions.\n`);
    return undefined;
  }
  return matching[0];
}

const RENAME_USAGE = "Usage: agav sessions rename <id-or-prefix> <name>\n";

async function runSessionsRename(args: string[]): Promise<number> {
  const option = args.find((arg) => arg.startsWith("-"));
  if (option !== undefined) {
    console.error(`\nError: Unknown option '${safe(option)}'\n${RENAME_USAGE}`);
    return 1;
  }
  if (args.length > 2) {
    console.error(`\nError: Unexpected argument '${safe(args[2]!)}'. Quote a name that contains spaces.\n${RENAME_USAGE}`);
    return 1;
  }

  const id = args[0]?.trim();
  if (!id) {
    console.error(`\nError: No session ID provided.\n${RENAME_USAGE}`);
    return 1;
  }

  // Save the name without terminal controls, so every place that lists it shows what is printed here.
  const name = safe(args[1] ?? "").trim();
  if (!name) {
    console.error(`\nError: Provide a non-empty session name.\n${RENAME_USAGE}`);
    return 1;
  }

  const session = await findSession(id);
  if (!session) return 1;

  const targetId = session.id;
  try {
    if (!(await renameSession(targetId, name))) {
      console.error(`\nError: Failed to rename session '${safe(targetId)}'.\n`);
      return 1;
    }
  } catch (error) {
    console.error(`\nError: Failed to rename session '${safe(targetId)}': ${safe(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }

  try {
    await writeStdout(`\n✓ Renamed session ${safe(targetId)} to "${name}"\n\n`);
    return 0;
  } catch (error) {
    console.error(`\nError: Session '${safe(targetId)}' was renamed, but the confirmation could not be written: ${safe(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}

/**
 * Handle `agav sessions <command> [args]`
 */
export async function runSessionsCommand(
  command: string | undefined,
  args: string[],
): Promise<number> {
  if (command === "export") {
    return runSessionsExport(args);
  }
  if (command === "list") {
    return runSessionsList(args);
  }
  if (command === "rename") {
    return runSessionsRename(args);
  }

  // `--json` is only accepted by `show` and `--dry-run` only by `delete`/`rm`;
  // every other flag is rejected early (e.g. `agav sessions delete <id> --bogus`).
  const json = command === "show" && args.includes("--json");
  if (json) args = args.filter((arg) => arg !== "--json");
  const dryRun = (command === "delete" || command === "rm") && args.includes("--dry-run");
  if (dryRun) args = args.filter((arg) => arg !== "--dry-run");
  for (const arg of args) {
    if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${command === "show" ? safe(arg) : arg}'\n`);
      return 1;
    }
  }

  if (!command) {
    console.error("\nUsage: agav sessions <command> [args]");
    console.error("Commands: list, show, export, rename, delete (alias: rm)\n");
    return 1;
  }

  switch (command) {
    case "show":
    case "delete":
    case "rm": {
      if (args.length > 1) {
        console.error(`\nError: Unexpected argument '${command === "show" ? safe(args[1]!) : args[1]}'\n`);
        return 1;
      }

      const id = args[0]?.trim();
      if (!id) {
        console.error("\nError: No session ID provided.");
        console.error(command === "show" ? "Usage: agav sessions show <id-or-prefix> [--json]\n" : "Usage: agav sessions delete <session-id> [--dry-run]\n");
        return 1;
      }

      if (command === "show") {
        const session = await findSession(id);
        if (!session) return 1;
        if (json) {
          console.log(toSafeJson(sessionMetadata(session)));
          return 0;
        }
        console.log(`ID: ${safe(session.id)}\nTitle: ${safe(session.title)}\nProvider: ${safe(session.provider)}\nModel: ${safe(session.model)}\nCreated: ${safe(session.createdAt ?? session.updatedAt ?? "Unknown")}\nLast activity: ${safe(session.updatedAt ?? "Unknown")}\nMessages: ${session.messages.length}`);
        return 0;
      }

      // Unlike show and rename, an exact ID that prefixes other IDs stays ambiguous here.
      const matching = (await listSessions(id)).filter((s) => s.id.startsWith(id));

      if (matching.length === 0) {
        console.error(`\nError: Session '${id}' not found.\n`);
        return 1;
      }

      if (matching.length > 1) {
        console.error(
          `\nError: Ambiguous session ID prefix '${id}' matches ${matching.length} sessions.\n`,
        );
        return 1;
      }

      const targetId = matching[0]!.id;
      if (dryRun) {
        console.log(`\nWould delete session ${safe(targetId)}\nTitle: ${safe(matching[0]!.title)}\nDry run: nothing was removed.\n`);
        return 0;
      }
      const ok = await deleteSession(targetId);
      if (!ok) {
        console.error(`\nError: Failed to delete session '${targetId}'.\n`);
        return 1;
      }

      console.log(`\n✓ Deleted session ${targetId}\n`);
      return 0;
    }

    default: {
      console.error(`\nError: Unknown sessions command '${command}'.`);
      console.error("Usage: agav sessions <list|show|export|rename|delete|rm> [args]\n");
      return 1;
    }
  }
}
