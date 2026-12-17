import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";
import {
  CloudApiError,
  CloudClient,
  type CloudAgent,
  type CloudProject,
  type CloudSessionEvent,
} from "../cloud/client.js";
import { applyUnifiedDiff, packWorkspaceArchive } from "../cloud/workspace.js";
import { loadEnrolledPolicy } from "../config/enterprise-policy-store.js";
import { resolveControlPlane } from "../enterprise/control-plane-address.js";

const safe = (value: string): string =>
  stripVTControlCharacters(value)
    .replace(/[\r\n]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "");

export const CLOUD_USAGE = `Usage: agav cloud <command> [options]

Commands:
  run <task>          Sync workspace, start a remote agent session, and stream output (SSE)
  sessions            List remote cloud sessions in the project
  diff <session-id>   Show changed files and unified git diff from a remote session
  apply <session-id>  Fetch the remote session's unified diff and apply it locally via git apply
  cancel <run-id>     Cancel an active remote run
  approvals           List pending tool-approval interrupts in the project

Common options:
  --server <url>      Agav Cloud base URL (default: AGAV_CONTROL_PLANE or enrolled control plane)
  --project <slug|id> Target project slug or UUID (auto-selected if you have one project)
  --agent <slug|id>   Target agent slug or UUID (for 'run')
  --title <text>      Optional session title (for 'run')
  --no-sync           Skip uploading the local workspace archive (for 'run')
  -h, --help          Show this help message

Auth:
  Uses the identity token saved by \`agav login --control-plane <url> --auth-code\`
  (or override via the AGAV_CLOUD_TOKEN environment variable).
`;

export interface CloudCliDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  createClient?: (serverUrl: string, token: string) => CloudClient;
  promptApproval?: (toolName: string, toolInput: Record<string, unknown>) => Promise<boolean>;
  packWorkspace?: (cwd: string) => Promise<{ archive: Uint8Array; fileCount: number }>;
  applyDiff?: (cwd: string, diff: string) => Promise<void>;
}

interface ParsedCloudArgs {
  subcommand?: string;
  help: boolean;
  server?: string;
  project?: string;
  agent?: string;
  title?: string;
  noSync: boolean;
  positionals: string[];
}

export function parseCloudArgs(argv: string[]): ParsedCloudArgs | { error: string } {
  const out: ParsedCloudArgs = { help: false, noSync: false, positionals: [] };
  let i = 0;

  // First non-flag token is the subcommand.
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      out.help = true;
      i++;
      continue;
    }
    if (arg === "--no-sync") {
      out.noSync = true;
      i++;
      continue;
    }
    const takeValue = (name: string, inline?: string): string | { error: string } => {
      const value = inline !== undefined ? inline : argv[++i];
      if (!value || (!inline && value.startsWith("-"))) {
        return { error: `${name} requires a value.` };
      }
      return value;
    };

    if (arg === "--server" || arg.startsWith("--server=")) {
      const v = takeValue("--server", arg.includes("=") ? arg.slice("--server=".length) : undefined);
      if (typeof v !== "string") return v;
      out.server = v;
      i++;
      continue;
    }
    if (arg === "--project" || arg.startsWith("--project=")) {
      const v = takeValue("--project", arg.includes("=") ? arg.slice("--project=".length) : undefined);
      if (typeof v !== "string") return v;
      out.project = v;
      i++;
      continue;
    }
    if (arg === "--agent" || arg.startsWith("--agent=")) {
      const v = takeValue("--agent", arg.includes("=") ? arg.slice("--agent=".length) : undefined);
      if (typeof v !== "string") return v;
      out.agent = v;
      i++;
      continue;
    }
    if (arg === "--title" || arg.startsWith("--title=")) {
      const v = takeValue("--title", arg.includes("=") ? arg.slice("--title=".length) : undefined);
      if (typeof v !== "string") return v;
      out.title = v;
      i++;
      continue;
    }
    if (arg === "--token" || arg.startsWith("--token=")) {
      return {
        error: "Don't pass bearer tokens on the command line. Sign in with `agav login` or set AGAV_CLOUD_TOKEN.",
      };
    }
    if (arg.startsWith("-")) {
      return { error: `Unknown option for agav cloud: ${safe(arg)}` };
    }
    if (out.subcommand === undefined) {
      out.subcommand = arg;
    } else {
      out.positionals.push(arg);
    }
    i++;
  }
  return out;
}

async function resolveConnection(
  parsed: ParsedCloudArgs,
  env: NodeJS.ProcessEnv,
): Promise<{ serverUrl: string; token: string } | { error: string }> {
  const enrolled = await loadEnrolledPolicy();
  const serverUrl = resolveControlPlane({
    flag: parsed.server,
    orgConfig: enrolled?.controlPlane ?? enrolled?.policy.controlPlane,
    env,
  });
  const token = env["AGAV_CLOUD_TOKEN"]?.trim() || enrolled?.idToken?.trim();
  if (!token) {
    return {
      error:
        "Not signed in to Agav Cloud.\n" +
        `Run \`agav login --control-plane ${serverUrl} --auth-code\` (or set AGAV_CLOUD_TOKEN).`,
    };
  }
  return { serverUrl, token };
}

async function resolveProject(
  client: CloudClient,
  requested?: string,
): Promise<CloudProject> {
  const projects = await client.listProjects();
  if (projects.length === 0) {
    throw new Error("No accessible projects found in your organization. Create one in /console or via /api/v1/projects.");
  }
  if (requested) {
    const lower = requested.toLowerCase();
    const match = projects.find((p) => p.id.toLowerCase() === lower || p.slug.toLowerCase() === lower);
    if (!match) {
      const slugs = projects.map((p) => p.slug).join(", ");
      throw new Error(`Project '${safe(requested)}' not found. Available: ${slugs}`);
    }
    return match;
  }
  if (projects.length === 1) {
    return projects[0]!;
  }
  const slugs = projects.map((p) => p.slug).join(", ");
  throw new Error(`Multiple projects available (${slugs}). Specify one with --project <slug>.`);
}

async function resolveAgent(
  client: CloudClient,
  projectId: string,
  requested?: string,
): Promise<CloudAgent> {
  const agents = (await client.listAgents(projectId)).filter((a) => a.status === "active");
  if (agents.length === 0) {
    throw new Error("No active agents found in this project. Create one in /console first.");
  }
  if (requested) {
    const lower = requested.toLowerCase();
    const match = agents.find((a) => a.id.toLowerCase() === lower || a.slug.toLowerCase() === lower);
    if (!match) {
      const slugs = agents.map((a) => a.slug).join(", ");
      throw new Error(`Agent '${safe(requested)}' not found. Available: ${slugs}`);
    }
    return match;
  }
  return agents[0]!;
}

async function defaultPromptApproval(
  toolName: string,
  toolInput: Record<string, unknown>,
): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      `\n[approval required] ${safe(toolName)} ${safe(JSON.stringify(toolInput))}\nApprove? [y/N]: `,
    );
    const norm = answer.trim().toLowerCase();
    return norm === "y" || norm === "yes";
  } finally {
    rl.close();
  }
}

export async function runCloudCli(argv: string[], deps: CloudCliDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY);

  const parsed = parseCloudArgs(argv);
  if ("error" in parsed) {
    err(`Error: ${parsed.error}\n\n${CLOUD_USAGE}`);
    return 1;
  }
  if (parsed.help || !parsed.subcommand) {
    out(CLOUD_USAGE);
    return 0;
  }

  const conn = await resolveConnection(parsed, env);
  if ("error" in conn) {
    err(`Error: ${conn.error}\n`);
    return 1;
  }

  let client: CloudClient;
  try {
    client = deps.createClient
      ? deps.createClient(conn.serverUrl, conn.token)
      : new CloudClient({ serverUrl: conn.serverUrl, token: conn.token });
  } catch (error) {
    err(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  try {
    const project = await resolveProject(client, parsed.project);

    switch (parsed.subcommand) {
      case "sessions": {
        const sessions = await client.listSessions(project.id);
        if (sessions.length === 0) {
          out(`No cloud sessions in project ${project.slug}.\n`);
          return 0;
        }
        for (const s of sessions) {
          out(`${s.id}  [${s.status}]  ${safe(s.title ?? "(untitled)")}\n`);
        }
        return 0;
      }

      case "approvals": {
        const interrupts = await client.listProjectInterrupts(project.id, "pending");
        if (interrupts.length === 0) {
          out(`No pending approvals in project ${project.slug}.\n`);
          return 0;
        }
        for (const intr of interrupts) {
          out(
            `${intr.id}  run=${intr.run_id}  tool=${safe(intr.tool_name)}  input=${safe(JSON.stringify(intr.tool_input))}\n`,
          );
        }
        return 0;
      }

      case "diff": {
        const sessionId = parsed.positionals[0];
        if (!sessionId) {
          err("Error: `agav cloud diff` requires a <session-id>.\n");
          return 1;
        }
        const diff = await client.getWorkspaceDiff(project.id, sessionId);
        if (diff.changed_files.length === 0 && !diff.diff) {
          out("No workspace changes.\n");
          return 0;
        }
        for (const f of diff.changed_files) {
          err(`${f.status}\t${safe(f.path)}\n`);
        }
        if (diff.diff) out(diff.diff.endsWith("\n") ? diff.diff : `${diff.diff}\n`);
        if (diff.truncated) err("[diff truncated by server limit]\n");
        return 0;
      }

      case "apply": {
        const sessionId = parsed.positionals[0];
        if (!sessionId) {
          err("Error: `agav cloud apply` requires a <session-id>.\n");
          return 1;
        }
        const diff = await client.getWorkspaceDiff(project.id, sessionId);
        if (!diff.diff.trim()) {
          out("No workspace changes to apply.\n");
          return 0;
        }
        const applyFn = deps.applyDiff ?? applyUnifiedDiff;
        await applyFn(cwd, diff.diff);
        out(`Applied changes from session ${sessionId} (${diff.changed_files.length} file(s)).\n`);
        return 0;
      }

      case "cancel": {
        const runId = parsed.positionals[0];
        if (!runId) {
          err("Error: `agav cloud cancel` requires a <run-id>.\n");
          return 1;
        }
        const run = await client.cancelRun(project.id, runId);
        out(`Run ${run.id}: ${run.status}\n`);
        return 0;
      }

      case "run": {
        const prompt = parsed.positionals.join(" ").trim();
        if (!prompt) {
          err("Error: `agav cloud run` requires a task prompt.\n");
          return 1;
        }
        const agent = await resolveAgent(client, project.id, parsed.agent);
        const session = await client.createSession(
          project.id,
          agent.id,
          parsed.title ?? prompt.slice(0, 80),
        );
        err(`Session ${session.id} (project=${project.slug}, agent=${agent.slug}/${agent.model})\n`);

        if (!parsed.noSync) {
          const packFn = deps.packWorkspace ?? packWorkspaceArchive;
          const packed = await packFn(cwd);
          try {
            const synced = await client.syncWorkspace(project.id, session.id, packed.archive);
            err(`Synced ${synced.file_count} file(s) to ${synced.workspace_root}.\n`);
          } catch (syncError) {
            if (syncError instanceof CloudApiError && syncError.status === 404) {
              err("Note: sandbox backend is disabled on server; continuing without workspace sync.\n");
            } else {
              throw syncError;
            }
          }
        }

        let pendingInterrupt:
          | { runId: string; interruptId: string; toolName: string; toolInput: Record<string, unknown> }
          | undefined;
        let runFailed = false;
        let printedDelta = false;

        const handleEvent = (event: CloudSessionEvent): void => {
          const payload = event.payload ?? {};
          if (event.event_type === "assistant.delta") {
            const delta = typeof payload.delta === "string" ? payload.delta : "";
            if (delta) {
              out(delta);
              printedDelta = true;
            }
          } else if (event.event_type === "tool.started") {
            if (printedDelta) { out("\n"); printedDelta = false; }
            err(`[tool] ${safe(String(payload.tool_name ?? ""))}...\n`);
          } else if (event.event_type === "tool.completed") {
            err(`[tool done] ${safe(String(payload.tool_name ?? ""))}\n`);
          } else if (event.event_type === "tool.denied") {
            err(`[tool denied] ${safe(String(payload.tool_name ?? ""))}: ${safe(String(payload.reason ?? ""))}\n`);
          } else if (event.event_type === "interrupt.requested") {
            if (printedDelta) { out("\n"); printedDelta = false; }
            pendingInterrupt = {
              runId: String(payload.run_id ?? event.run_id ?? ""),
              interruptId: String(payload.interrupt_id ?? ""),
              toolName: String(payload.tool_name ?? "tool"),
              toolInput:
                payload.tool_input && typeof payload.tool_input === "object"
                  ? (payload.tool_input as Record<string, unknown>)
                  : {},
            };
          } else if (event.event_type === "run.failed") {
            if (printedDelta) { out("\n"); printedDelta = false; }
            err(`Run failed: ${safe(String(payload.error ?? "unknown error"))}\n`);
            runFailed = true;
          }
        };

        const { runId } = await client.streamMessage(project.id, session.id, prompt, handleEvent);

        const promptFn = deps.promptApproval ?? defaultPromptApproval;
        while (pendingInterrupt !== undefined) {
          const current = pendingInterrupt;
          pendingInterrupt = undefined;
          if (!isTTY && !deps.promptApproval) {
            err(
              `\nRun paused for approval (run=${current.runId}, interrupt=${current.interruptId}, tool=${safe(current.toolName)}).\n` +
              "Approve or deny in /console or re-run in an interactive terminal.\n",
            );
            return 2;
          }
          const approved = await promptFn(current.toolName, current.toolInput);
          await client.streamRespondInterrupt(
            project.id,
            current.runId || runId || "",
            current.interruptId,
            approved ? "approved" : "denied",
            handleEvent,
          );
        }

        if (printedDelta) out("\n");
        err(
          `\nSession: ${session.id}${runId ? ` · Run: ${runId}` : ""}\n` +
          `Inspect changes: agav cloud diff ${session.id}\n` +
          `Apply locally:   agav cloud apply ${session.id}\n`,
        );
        return runFailed ? 1 : 0;
      }

      default:
        err(`Error: Unknown cloud command '${safe(parsed.subcommand)}'.\n\n${CLOUD_USAGE}`);
        return 1;
    }
  } catch (error) {
    err(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
