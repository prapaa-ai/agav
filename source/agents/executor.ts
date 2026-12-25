/**
 * Agent executor - runs native and A2A agents
 */

import type { AgentDefinition } from "./types.js";
import { ConversationState } from "../agent/conversation.js";
import { ToolRegistry } from "../tools/registry.js";
import type { LLMProvider } from "../providers/types.js";
import type { AgavConfig, PermissionMode } from "../config/config.js";
import { resolveOptimizationPolicy, type OptimizationPolicy } from "../agent/optimization.js";
import { runAgentLoop } from "../agent/loop.js";
import { clampPermissionMode } from "../config/org-config.js";
import { orgPolicyError } from "../config/startup.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { decrypt } from "../utils/encrypt.js";
import { isMutatingFetchCall } from "../utils/http-method.js";

// AgavHooks type - defined locally since it's not exported from hooks.js
interface AgavHooks {
  afterEdit?: string;
  afterShell?: string;
  preCommit?: string;
}

/**
 * Load agent credentials from config.json.
 * Tries the agent's own path first, then falls back to the global
 * ~/.agav/agents/<name> path so bundled agents can be configured
 * without touching the app's source directory.
 */
async function loadAgentCredentials(agentPath: string, agentName?: string): Promise<Record<string, string>> {
  const paths = [agentPath];

  if (agentName) {
    const { homedir } = await import("node:os");
    const globalPath = join(homedir(), ".agav", "agents", agentName);
    if (globalPath !== agentPath) paths.push(globalPath);
  }

  for (const p of paths) {
    const configPath = join(p, "config.json");
    try {
      const content = await readFile(configPath, "utf-8");
      const config = JSON.parse(content);

      const decrypted: Record<string, string> = {};
      for (const [key, value] of Object.entries(config)) {
        if (typeof value === "string") {
          try {
            decrypted[key] = decrypt(value);
          } catch {
            // Not encrypted, use as-is
            decrypted[key] = value;
          }
        }
      }

      if (Object.keys(decrypted).length > 0) return decrypted;
    } catch {
      // No config.json at this path — try next
    }
  }

  return {};
}

/**
 * Execute a native agent (JS/TS in-process)
 */
export async function executeNativeAgent(
  agent: AgentDefinition,
  task: string,
  deps: {
    provider: LLMProvider;
    config: AgavConfig;
    readonly optimizationPolicy?: OptimizationPolicy;
    readonly attemptLedger?: import("../agent/attempt-ledger.js").AttemptLedgerRecorder;
    hooks?: AgavHooks;
    signal?: AbortSignal;
    /** Called for each AgentEvent emitted by the child loop, keyed by a per-invocation callId. */
    onProgressUpdate?: (callId: string, event: import("../agent/loop.js").AgentEvent) => void | Promise<void>;
    /** Parent's confirmTool — when provided, agent sub-tools that are marked
     *  destructive will pause and surface HITL confirmation to the user. */
    confirmTool?: (toolName: string, input: Record<string, unknown>, diff?: any[]) => Promise<import("../agent/loop.js").ConfirmResult>;
    /** Explicit mode for direct executions such as a full-access agent lock. */
    permissionMode?: PermissionMode;
    /** Original background consent mode, independent of generic Always. */
    backgroundPermissionMode?: PermissionMode;
    iterationsBudget?: { remaining: number, total: number }
    /** Strict gate (workflow nodes): `native-tools` only restricts, never pre-approves; see LoopParams.toolGate. */
    toolGate?: { safeTools: ReadonlySet<string> };
  }
): Promise<string> {
  const optimizationPolicy = deps.optimizationPolicy ?? resolveOptimizationPolicy(deps.config);
  const callId = `${agent.manifest.name}-${randomUUID().slice(0, 8)}`;

  // Load per-agent runtime config: credentials + optional model/effort overrides.
  // Priority: config.json > AGENT.md manifest > session config.
  const runtimeConfig = await loadAgentCredentials(agent.path, agent.manifest.name);

  const requestedModel = runtimeConfig["model"] || agent.manifest.model || deps.config.model;
  // A child agent inherits the parent's org policy. A manifest/runtime model
  // override must not escape a managed pin or allowlist, so validate it against
  // the parent config and reject an out-of-policy model rather than silently
  // routing inference through the disallowed model on the inherited provider.
  const childModelError = orgPolicyError({ ...deps.config, model: requestedModel });
  if (childModelError) {
    throw new Error(`Agent "${agent.manifest.name}" cannot run: ${childModelError}`);
  }
  const model = requestedModel;
  const effort = (runtimeConfig["effort"] || agent.manifest.effort || deps.config.effort) as import("../config/config.js").EffortLevel;

  // Start per-agent MCP servers (credentials passed via subprocess env, not process.env)
  let agentMCPManager: import("../mcp/manager.js").MCPManager | null = null;
  const mcpServersDecl = agent.manifest["mcp-servers"] ?? [];
  if (mcpServersDecl.length > 0) {
    const { MCPManager } = await import("../mcp/manager.js");
    const manager = new MCPManager();
    agentMCPManager = manager;
    await Promise.all(mcpServersDecl.map(async (srv) => {
      const serverConfig = {
        command: srv.command,
        args: srv.args ?? [],
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>, ...srv.env, ...runtimeConfig },
        // Carry the per-server tool selection so a delegated agent honours the
        // same narrowed catalog the workspace server was restricted to.
        ...(srv.tools ? { tools: srv.tools } : {}),
      };
      try {
        await manager.startServer(srv.key, serverConfig);
      } catch (err) {
        console.warn(`[agent:${agent.manifest.name}] Failed to start MCP server "${srv.key}":`, err);
      }
    }));
  }

  let finalText = "";
  let completedPartialText = "";
  let streamingText = "";
  let loopError: Error | null = null;

  try {
    // Wrap each tool's execute to inject credentials via context, not process.env.
    // Tools access credentials via process.env during their execute() call only.
    const childRegistry = new ToolRegistry();
    // Reserve the full privileged namespace so agent-defined or per-agent MCP
    // tools cannot shadow a built-in name (e.g. read_file) to inherit the
    // permission gate's name-based trust — even for built-ins not in this
    // agent's restricted native-tools set.
    const { createBuiltinToolRegistry, PRIVILEGED_TOOL_NAMES } = await import("../tools/registry-factory.js");
    childRegistry.reserveNames(PRIVILEGED_TOOL_NAMES);
    const nativeTools = agent.manifest["native-tools"] ?? [];
    if (nativeTools.length > 0) {
      // Copied built-ins are trusted: install them past the reservation guard.
      for (const tool of createBuiltinToolRegistry(nativeTools).list()) {
        childRegistry.registerBuiltin(tool);
      }
    }
    // Agent-defined and per-agent MCP tools are untrusted: register() refuses
    // any that claim a reserved privileged name.
    for (const tool of agent.tools) {
      childRegistry.register({
        schema: tool.schema,
        execute: (input, context) => tool.execute(input, { ...context, env: runtimeConfig }),
      });
    }

    if (agentMCPManager) {
      // The manager lists servers as they finish starting; keep manifest order.
      const mcpTools = agentMCPManager.getToolDefinitions();
      for (const srv of mcpServersDecl) {
        for (const tool of mcpTools) {
          if (tool.mcpServerName === srv.key) childRegistry.register(tool);
        }
      }
    }

    const conversation = new ConversationState();
    conversation.addUserMessage(task);

    const base = deps.config.systemPrompt ?? "";
    const systemPrompt = base ? `${base}\n\n${agent.systemPrompt}` : agent.systemPrompt;

    // Resolve the child's permission mode, then clamp it to the parent's
    // org-managed floor. A child must never run looser than the org permits,
    // even when invoked directly with an explicit auto-accept override.
    const requestedChildMode = deps.permissionMode ?? (deps.confirmTool ? "ask" : "deny-writes");
    const childPermissionMode = clampPermissionMode(requestedChildMode, deps.config.orgPermissionFloor);

    const childLedger = deps.attemptLedger?.createScope({
      agentId: callId,
      parentId: deps.attemptLedger.scope.agentId,
      defaultPhase: "delegation",
    });

    const loopGenerator = runAgentLoop({
      provider: deps.provider,
      optimizationPolicy,
      ...(childLedger ? { attemptLedger: childLedger } : {}),
      conversation,
      toolRegistry: childRegistry,
      model,
      systemPrompt,
      effort,
      maxTokens: deps.config.maxTokens,
      signal: deps.signal,
      confirmTool: deps.confirmTool ?? (childPermissionMode === "auto-accept" &&
        (deps.backgroundPermissionMode ?? childPermissionMode) === "auto-accept"
        // Full-access retains ordinary native-tool behavior, but cannot stand
        // in for a real authorization callback for state-changing HTTP calls.
        ? async (name, input) => isMutatingFetchCall(name, input) ? "no" : "yes"
        : undefined),
      permissionMode: childPermissionMode,
      backgroundPermissionMode: deps.backgroundPermissionMode === undefined ? undefined
        : clampPermissionMode(deps.backgroundPermissionMode, deps.config.orgPermissionFloor),
      // Carry the parent's floor so the child's interactive "Always" cannot
      // widen past the org-managed permission policy either.
      permissionFloor: deps.config.orgPermissionFloor,
      iterationsBudget: deps.iterationsBudget ?? { remaining: deps.config.maxIterations, total: deps.config.maxIterations },
      allowedTools: nativeTools,
      ...(deps.toolGate ? { toolGate: deps.toolGate } : {}),
      hooks: deps.hooks,
      providerIdleTimeout: deps.config.providerIdleTimeout,
    });

    for await (const event of loopGenerator) {
      await deps.onProgressUpdate?.(callId, event);

      if (event.type === "streaming_text") {
        streamingText += event.text;
      } else if (event.type === "assistant_message_complete") {
        // Completed messages replace narration from earlier tool iterations.
        finalText = event.text;
        // Empty tool-only messages must not erase recoverable completed work.
        if (event.text) completedPartialText = event.text;
        streamingText = "";
      } else if (event.type === "error") {
        loopError = event.error;
        throw loopError;
      }
    }

    if (deps.signal?.aborted) {
      throw new Error("Aborted");
    }

    return finalText || "Agent completed with no output.";
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    // Emitted errors were already forwarded; thrown errors still need to
    // terminate progress without being overwritten by a success event.
    if (!loopError) await deps.onProgressUpdate?.(callId, { type: "error", error });
    loopError = error;
    const partialOutput = [completedPartialText, streamingText].filter(Boolean).join("\n\n");
    if (partialOutput) {
      throw new Error(
        `Agent work incomplete: ${error.message}\n\nPartial output (not a final answer):\n${partialOutput}`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    if (!loopError) deps.onProgressUpdate?.(callId, { type: "turn_complete" });

    if (agentMCPManager) {
      await agentMCPManager.stopAll();
    }
  }
}

/**
 * Execute an A2A agent (external process via HTTP)
 */
export async function executeA2AAgent(
  agent: AgentDefinition,
  task: string
): Promise<string> {
  const { executeA2AAgent: a2aExecute } = await import("./a2a-client.js");

  const output = await a2aExecute(agent, task);
  return output;
}
