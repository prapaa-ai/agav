import { listSessions, deleteSession } from "../config/history.js";
import { stripVTControlCharacters } from "node:util";

const safe = (value: string) => stripVTControlCharacters(value).replace(/[\r\n]+/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");

/**
 * Handle `agav sessions <command> [args]`
 */
export async function runSessionsCommand(
  command: string | undefined,
  args: string[],
): Promise<number> {
  // `--json` is only accepted by `show`; every other flag is rejected early
  // (e.g. `agav sessions delete <id> --bogus`).
  const json = command === "show" && args.includes("--json");
  if (json) args = args.filter((arg) => arg !== "--json");
  for (const arg of args) {
    if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${command === "show" ? safe(arg) : arg}'\n`);
      return 1;
    }
  }

  if (!command) {
    console.error("\nUsage: agav sessions <command> [args]");
    console.error("Commands: show, delete (alias: rm)\n");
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
        console.error(command === "show" ? "Usage: agav sessions show <id-or-prefix> [--json]\n" : "Usage: agav sessions delete <session-id>\n");
        return 1;
      }

      const sessions = await listSessions();

      // Support exact ID match or unique prefix matching
      const exact = command === "show" ? sessions.find((s) => s.id === id) : undefined;
      const matching = exact ? [exact] : sessions.filter((s) => s.id.startsWith(id));

      if (matching.length === 0) {
        console.error(`\nError: Session '${command === "show" ? safe(id) : id}' not found.\n`);
        return 1;
      }

      if (matching.length > 1) {
        console.error(
          `\nError: Ambiguous session ID prefix '${command === "show" ? safe(id) : id}' matches ${matching.length} sessions.\n`,
        );
        return 1;
      }

      const targetId = matching[0]!.id;
      if (command === "show") {
        const session = matching[0]!;
        if (json) {
          const metadata = {
            id: session.id,
            title: session.title,
            provider: session.provider,
            model: session.model,
            createdAt: session.createdAt ?? session.updatedAt ?? null,
            messageCount: session.messages.length,
          };
          // JSON.stringify escapes C0 controls; also escape DEL and C1 controls so
          // persisted metadata cannot emit raw terminal sequences.
          console.log(JSON.stringify(metadata, null, 2).replace(/[\x7f-\x9f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
          return 0;
        }
        console.log(`ID: ${safe(session.id)}\nTitle: ${safe(session.title)}\nProvider: ${safe(session.provider)}\nModel: ${safe(session.model)}\nCreated: ${safe(session.createdAt ?? session.updatedAt ?? "Unknown")}\nMessages: ${session.messages.length}`);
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
      console.error("Usage: agav sessions <show|delete|rm> <session-id>\n");
      return 1;
    }
  }
}
