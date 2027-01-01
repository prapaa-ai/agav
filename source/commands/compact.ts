import type { SlashCommand, CommandResult, CommandContext } from "./types.js";
import { buildSummarySystemPrompt, resolveRouteContextWindow, type FailoverEvent } from "../agent/loop.js";
import { attributeRequest } from "../utils/usage-attribution.js";
import { formatKeyStroke } from "../config/keybindings.js";

/** Handles the /compact command. */
export const compactCommand: SlashCommand = {
  name: "compact",
  description: "Compact conversation history to free up context",
  argumentHint: "[instructions]",
  usage: "Usage: /compact [instructions]\n\nSummarizes and drops older messages to free up context window space.\nHappens automatically when context gets full, but you can trigger it manually.\n\nOptional instructions say what the summary must keep, e.g.\n  /compact keep the API design decisions and the failing test names\nThey only shape the summary; which messages are dropped does not change.",
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const before = context.conversation.tokenCount;
    const systemPrompt = buildSummarySystemPrompt(args);

    context.showStatus("Compacting conversation...");

    let summarize: ((msgs: import("../providers/types.js").Message[]) => Promise<string>) | undefined;
    // Why the summary is missing, when it is. Compaction still succeeds with a
    // placeholder, but silently discarding the history the user asked to have
    // summarized is worth saying out loud.
    let summarizeError: string | undefined;
    // A summary can fail over while it is being written. Keep the transition
    // for the caller and adopt the route it actually used before returning.
    const failovers: FailoverEvent[] = [];
    const reportedRoutes = new Set<string>();

    if (context.provider) {
      const provider = context.provider;
      const model = context.config.model;
      summarize = async (msgs) => {
        let result = "";
        // As in automatic compaction: the instruction is Agav's, the messages the session's.
        context.addUsageAttribution?.(attributeRequest({ systemPrompt, systemPromptFallback: "other", messages: msgs }));
        try {
          for await (const event of provider.stream({
            model,
            messages: msgs,
            systemPrompt,
            maxTokens: 2048,
            effort: context.config.effort,
            optimizationPolicy: context.optimization?.active,
          })) {
            if (event.type === "failover") {
              await resolveRouteContextWindow({
                provider, conversation: context.conversation, model: event.to.model,
              });
              const key = `${event.from.provider}/${event.from.model}->${event.to.provider}/${event.to.model}`;
              if (!reportedRoutes.has(key)) {
                reportedRoutes.add(key);
                failovers.push(event);
              }
            }
            if (event.type === "text_delta") result += event.text;
            if (event.type === "usage") {
              context.addTokenUsage({
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                cacheReadTokens: event.cacheReadTokens ?? 0,
                cacheWriteTokens: event.cacheWriteTokens ?? 0,
              });
            }
          }
        } catch (error) {
          summarizeError = error instanceof Error ? error.message : String(error);
          throw error;
        }
        if (!result.trim()) {
          summarizeError = "the model returned an empty summary";
          throw new Error(summarizeError);
        }
        return result;
      };
    }

    const { compacted, droppedCount } = await context.conversation.compactIfNeeded(true, summarize);
    const transitionNotice = failovers.map(event => event.message).join("\n");

    if (!compacted) {
      return {
        type: "message",
        text: transitionNotice
          ? `${transitionNotice}\nConversation is already compact (~${before} tokens).`
          : `Conversation is already compact (~${before} tokens).`,
      };
    }

    context.saveSession();
    context.refreshDisplay();

    const after = context.conversation.tokenCount;

    const prefix = transitionNotice ? `${transitionNotice}\n` : "";
    if (summarizeError) {
      return {
        type: "message",
        text: prefix + `\x1b[33mCompacted ${droppedCount} messages without a summary (${summarizeError}). `
          + `Those messages are gone from context — ~${before} → ~${after} tokens.\x1b[0m`,
      };
    }

    return {
      type: "message",
      text: prefix + `\x1b[2mCompacted: ${droppedCount} messages summarized, ~${before} → ~${after} tokens (${formatKeyStroke("ctrl+o")} to see full summary)\x1b[0m`,
    };
  },
};
