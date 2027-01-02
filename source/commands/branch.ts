import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import { listSessions, saveSession, type SessionRecord } from "../config/history.js";
import { loadResumableSession } from "../sessions/history.js";
import { applySession, formatSessionTitle } from "./history.js";
import { sessionBedrockRoute } from "../config/bedrock.js";

/**
 * Return a session's top-level chat, following parent links defensively.
 * When an ancestor was deleted, its recorded ID stays the shared root so
 * surviving siblings remain grouped.
 */
function getBranchRoot(session: SessionRecord, byId: Map<string, SessionRecord>): string {
  const seen = new Set<string>();
  let current = session;
  while (current.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = byId.get(current.parentId);
    if (!parent) return current.parentId;
    current = parent;
  }
  return current.id;
}

/** List the saved branches that belong to the active chat. */
async function listBranches(context: CommandContext): Promise<CommandResult> {
  const sessions = await listSessions();

  if (sessions.length === 0) {
    return { type: "message", text: "No saved sessions. Use /branch <name> to create one." };
  }

  const byId = new Map(sessions.map((session) => [session.id, session]));
  const current = context.currentSessionId ? byId.get(context.currentSessionId) : undefined;
  const currentRoot = current ? getBranchRoot(current, byId) : undefined;
  const relatedSessions = currentRoot
    ? sessions.filter((session) => getBranchRoot(session, byId) === currentRoot)
    : [];

  if (relatedSessions.length === 0) {
    return { type: "message", text: "No saved branches for the current chat. Use /branch <name> to create one." };
  }

  const lines = relatedSessions.slice(0, 10).map((s) => {
    const date = new Date(s.createdAt).toLocaleDateString();
    const shortId = s.id.slice(0, 8);
    const marker = s.id === context.currentSessionId ? "*" : " ";
    return `${marker} ${shortId}  ${s.title.slice(0, 50).padEnd(50)}  ${s.messages.length} msgs  ${date}`;
  });

  const footer = relatedSessions.length > 10
    ? `\n  ... and ${relatedSessions.length - 10} more`
    : "";

  return {
    type: "message",
    text: "Branches for current chat (* current):\n" + lines.join("\n") + footer + "\n\nSwitch with: /branch checkout <id> · Resume with: agav --resume <id>",
  };
}

/** Fork a new named session or list branches from the active session. */
export const branchCommand: SlashCommand = {
  name: "branch",
  description: "Fork a new session or list branches",
  argumentHint: "[name] | checkout <id>",
  usage: "Usage: /branch [name] | /branch checkout <id-or-prefix>\n\n  /branch                        List all branches of this session\n  /branch experiment             Fork current session into a new branch\n  /branch checkout 1a2b3c4d      Load one of this chat's saved branches\n\nBranching creates a copy of the current conversation so you can\nexplore a different approach without losing the original.",
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const trimmed = args.trim();
    if (trimmed === "checkout" || trimmed.startsWith("checkout ")) {
      const prefix = trimmed.slice("checkout".length).trim();
      if (!prefix) return { type: "message", text: "Usage: /branch checkout <id-or-prefix>" };

      const sessions = await listSessions();
      const byId = new Map(sessions.map((session) => [session.id, session]));
      const current = context.currentSessionId ? byId.get(context.currentSessionId) : undefined;
      const root = current ? getBranchRoot(current, byId) : undefined;
      const related = root ? sessions.filter((session) => getBranchRoot(session, byId) === root) : [];
      const matching = related.filter((session) => session.id === prefix || session.id.startsWith(prefix));
      const exact = matching.find((session) => session.id === prefix);
      if (!exact && matching.length === 0) {
        return { type: "message", text: `No branch in this chat matches "${prefix}". Use /branch to list them.` };
      }
      if (!exact && matching.length > 1) {
        // Full IDs: a shortened one could itself be the ambiguous prefix.
        const list = matching.slice(0, 5)
          .map((session) => `  ${session.id}  ${formatSessionTitle(session.title) ?? "Untitled session"}`)
          .join("\n");
        const more = matching.length > 5 ? `\n  ... and ${matching.length - 5} more` : "";
        return {
          type: "message",
          text: `Branch prefix "${prefix}" is ambiguous:\n${list}${more}\nUse more characters.`,
          // IDs and titles are stored data; keep Markdown from mangling them.
          plainText: true,
        };
      }
      const target = exact ?? matching[0]!;
      if (target.id === context.currentSessionId) {
        return { type: "message", text: `Already on branch ${target.id.slice(0, 8)}.` };
      }
      const loaded = await loadResumableSession(target.id);
      if (!loaded) return { type: "message", text: "Failed to load branch." };
      // applySession goes through loadSession, which already switches the
      // active session id, name, plan and runtime attachment. Calling
      // activateSession afterwards would overwrite the name with the title,
      // save the outgoing draft into this branch, and detach a live runtime.
      return applySession(loaded, context, `Checked out branch ${loaded.id.slice(0, 8)}.\n`);
    }
    const name = trimmed;
    if (!name) return listBranches(context);

    const messages = context.conversation.getMessages().map(message => ({
      ...message,
      inherited: true as const,
    }));
    if (messages.length === 0) {
      return { type: "message", text: "Nothing to branch — conversation is empty." };
    }

    const debug = context.getDebugState();
    const compacted = context.conversation.wasCompacted;
    const exportContext = context.conversation.getExportContext();
    exportContext.transcriptPrefix = exportContext.transcriptPrefix?.map(message => ({ ...message, inherited: true }));
    const branchId = await saveSession(
      messages,
      context.config.model,
      context.config.provider,
      undefined,
      debug.tokenUsage,
      compacted,
      name,
      context.currentSessionId,
      undefined,
      true,
      // The branch inherits the totals, so it inherits their attribution too.
      debug.usageAttribution,
      { ...exportContext, bedrock: sessionBedrockRoute(context.config) },
    );
    context.activateSession(branchId, name);
    context.conversation.setMessages(messages, compacted, exportContext);

    const shortId = branchId.slice(0, 8);
    return {
      type: "message",
      text: `Branched conversation as "${name}" (${shortId}) with ${messages.length} messages.\nResume with: agav --resume ${shortId}`,
    };
  },
};
