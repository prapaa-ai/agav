import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ToolContext, ToolDefinition, ToolResult } from "./types.js";
import type { LLMProvider } from "../providers/types.js";
import type { ToolRegistry } from "./registry.js";
import type { ConfirmationQueue } from "../agent/confirmation-queue.js";
import type { SubagentProgress } from "../agent/subagent-types.js";
import type { AgavConfig, EffortLevel, PermissionMode } from "../config/config.js";
import { fetchAvailableModels, findMatchingModels } from "../commands/model.js";
import type { FetchedModel } from "../commands/model.js";
import { isProviderName, orgPolicyError } from "../config/startup.js";
import { resolveFallbackRoute } from "../config/fallback.js";
import { createProvider } from "../providers/registry.js";
import type { ToolCallInfo } from "../components/tool-call-display.js";
import { ConversationState } from "../agent/conversation.js";
import { runAgentLoop, type SteerDrainOptions } from "../agent/loop.js";
import { ToolRegistry as ToolRegistryClass } from "./registry.js";
import { createWorktree, removeWorktree, applyWorktreeChanges, type WorkerWorktree } from "../utils/worktree.js";
import { createSteerQueue } from "../commands/steer.js";
import { leanRoutingDisabled, selectLeanRoute } from "../agent/lean-routing.js";
import { isLeanFeature, leanFeatureEnabled } from "../agent/optimization.js";
import { checkPathBoundary, isWithinRoot } from "../utils/path-guard.js";
import { fileReadTool } from "./file-read.js";
import { findFilesTool } from "./find-files.js";
import { grepSearchTool } from "./grep-search.js";
import { listDirectoryTool } from "./list-directory.js";

const MAX_CONCURRENT = 5;
const WRITE_KEYWORDS = /\b(fix|edit|write|refactor|implement|create|add|update|modify|change|delete|remove|rename)\b/i;
const INDEPENDENT_CHECK = /\b(independent(?:ly)?|verification|verify|cross[ -]?check|second opinion|review|audit)\b/i;
const LEAN_LOOKUP_TOOLS = new Map([fileReadTool, findFilesTool, grepSearchTool, listDirectoryTool]
  .map(tool => [tool.schema.name, tool]));
const NON_TEXT_EXTENSIONS = /^(?:\.pdf|\.docx?|\.pptx?|\.png|\.jpe?g|\.gif|\.webp|\.bmp|\.tiff?)$/i;
const LEAN_OUTPUT_LIMIT = 2048;
const LEAN_TASK_BYTES = 8192;
const LEAN_LOOKUP_BYTES = 4096;

/** Only wrap actual shipped tools; a plugin with a matching name isn't a read-only capability. */
function leanLookupTool(tool: ToolDefinition, cwd: string): ToolDefinition {
  return {
    schema: tool.schema,
    async execute(input, context) {
      const root = await realpath(cwd);
      const path = resolve(cwd, String(input.path ?? "."));
      const canonical = await realpath(path);
      if (!isWithinRoot(root, canonical)) return { output: "Lean lookups are restricted to the workspace.", isError: true };
      const denied = await checkPathBoundary(canonical, "read");
      if (denied) return { output: denied, isError: true };
      const info = await stat(canonical);
      if ((!info.isFile() && !info.isDirectory()) || (tool === fileReadTool && (
        !info.isFile() || input.start_page !== undefined || input.end_page !== undefined
        || NON_TEXT_EXTENSIONS.test(extname(path)) || NON_TEXT_EXTENSIONS.test(extname(canonical))
      ))) return { output: "Lean lookups support regular text files and directories only.", isError: true };
      const result = await tool.execute({ ...input, path: canonical }, context);
      if (result.contentBlocks?.some(block => block.type !== "text") || Buffer.byteLength(result.output) > LEAN_LOOKUP_BYTES) {
        return { output: "Lean lookup result exceeds the text allowance. Narrow the lookup.", isError: true };
      }
      return { output: result.output, isError: result.isError };
    },
  };
}
export interface SubagentToolDeps {
  provider: LLMProvider;
  parentToolRegistry: ToolRegistry;
  getConfig: () => {
    model: string;
    systemPrompt: string;
    permissionMode: PermissionMode;
    /** Original background consent mode, independent of generic Always. */
    backgroundPermissionMode?: PermissionMode;
    effort: EffortLevel;
    iterationsBudget: { remaining: number, total: number };
    /** Org-managed permission floor; child "Always" cannot widen past it. */
    orgPermissionFloor?: PermissionMode;
    providerIdleTimeout?: number;
  };
  getProviderConfig?: () => AgavConfig;
  confirmationQueue: Pick<ConfirmationQueue, "enqueue" | "rejectBySubagentId">;
  onProgressUpdate: (subagents: SubagentProgress[]) => void;
  /** Drain worker-delivered directives for this child at loop safe points. */
  drainSteers?: (id: string, options?: SteerDrainOptions) => Promise<string[]>;
  onSteerApplied?: (id: string, title: string, directives: string[]) => void;
  onTokenUsage: (usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }) => void;
  getSignal: () => AbortSignal | undefined;
}

/**
 * Give a default child its own failover route state. Sharing `deps.provider`
 * would let a child's failover mutate the parent's sticky route, so the next
 * parent request would silently switch without a visible failover event.
 * Providers without dynamic routes (plain adapters, test mocks) stay as-is.
 */
function isolateDefaultChildProvider(
  deps: SubagentToolDeps,
  config: ReturnType<SubagentToolDeps["getConfig"]>,
): LLMProvider {
  const provider = deps.provider;
  if (typeof provider.projectRoute !== "function") return provider;
  const providerConfig = deps.getProviderConfig?.();
  if (!providerConfig) return provider;
  try {
    const effective = provider.projectRoute(config.model);
    if (!isProviderName(effective.provider)) return provider;
    const spec = providerConfig.fallbackModel?.trim();
    const fallbackRoute = spec ? resolveFallbackRoute(providerConfig, spec) : undefined;
    const alreadyOnFallback = fallbackRoute
      && fallbackRoute.provider === effective.provider && fallbackRoute.model === effective.model;
    const fallbackModel = !alreadyOnFallback && fallbackRoute
      ? `${fallbackRoute.provider}:${fallbackRoute.model}`
      : undefined;
    return createProvider({
      ...providerConfig,
      provider: effective.provider,
      model: effective.model,
      fallbackModel,
    });
  } catch {
    return provider;
  }
}

/** Build the subagent tool, including progress tracking and optional isolated worktrees. */
export function createSubagentTool(deps: SubagentToolDeps): ToolDefinition & { cancelSubagent: (id: string) => void } {
  let counter = 0;
  const active = new Map<string, SubagentProgress>();
  const controllers = new Map<string, AbortController>();
  // Scoped to this tool instance and the parent's current turn. Suppression
  // never forwards another child's result, provider instance or approval.
  const pendingAutomatic = new Set<{
    key: string; budget: object; signal?: AbortSignal; contextSignal?: AbortSignal;
    stillCurrent: () => boolean;
  }>();
  let automaticApprovals = 0;
  let modelCatalogCache: { key: string; models: Promise<FetchedModel[]> } | undefined;

  // Throttle UI updates to ~15 fps so concurrent subagents don't flood
  // React with state updates on every streaming_text delta.
  let broadcastDirty = false;
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  const BROADCAST_INTERVAL_MS = 66; // ~15 fps

  /** Push the latest active subagent snapshot to the UI layer. */
  function broadcast(): void {
    broadcastDirty = true;
    if (broadcastTimer !== null) return; // flush is already scheduled
    broadcastTimer = setTimeout(flushBroadcast, BROADCAST_INTERVAL_MS);
  }

  /** Flush immediately — for terminal events that must appear right away. */
  function broadcastNow(): void {
    if (broadcastTimer !== null) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    broadcastDirty = false;
    deps.onProgressUpdate(Array.from(active.values()));
  }

  function flushBroadcast(): void {
    broadcastTimer = null;
    if (broadcastDirty) {
      broadcastDirty = false;
      deps.onProgressUpdate(Array.from(active.values()));
    }
  }

  const schema = {
    name: "subagent",
    description:
      "Spawn an independent subagent to handle a self-contained task. " +
      "The subagent runs its own agent loop with access to all tools (files, shell, search, etc.) " +
      "but has its own conversation context. Use this when a task can be decomposed into independent pieces " +
      "that can run in parallel. Provide all necessary context in the task description — the subagent cannot " +
      "ask follow-up questions. Returns the subagent's final response.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description:
            "A short, action-oriented label describing what this subagent does (e.g. 'Analyzing dependencies', 'Fixing auth validation', 'Writing unit tests'). Shown to the user as a progress indicator.",
        },
        task: {
          type: "string",
          description:
            "A clear, self-contained description of what the subagent should accomplish. " +
            "Include file paths, function names, and any context needed.",
        },
        model: {
          type: "string",
          description: "Only set this when the user explicitly requested a different model. Omit to use the active model. The requested model must exist."
        },
      },
      required: ["title", "task"],
    },
  };

  return {
    schema,
    getLeanRoutingSchema(snapshot) {
      const providerConfig = deps.getProviderConfig?.();
      if (!providerConfig || providerConfig.provider !== snapshot.provider || deps.provider.name !== snapshot.provider
        || providerConfig.model !== snapshot.model || providerConfig.effort !== snapshot.effort
        || providerConfig.orgManagedModel || orgPolicyError(providerConfig)) return;
      const properties = schema.inputSchema.properties;
      return {
        ...schema,
        inputSchema: {
          ...schema.inputSchema,
          properties: {
            ...properties,
            model: {
              ...properties.model,
              description: "Only set this when the user explicitly requested a different model. Omit to allow the harness to choose when eligible. The requested model must exist.",
            },
            task_type: {
              type: "string",
              description: "Use extraction for narrow text extraction or search for local read-only lookups. Not for review or independent verification.",
            },
            complexity: { type: "string", enum: ["low", "medium", "high", "critical"] },
            required_tools: {
              type: "array", items: { type: "string" },
              description: "Exact local tools needed for a low-complexity lookup (read_file, find_files, grep_search, list_directory). Omit for inline extraction. Prefer a direct tool for a simple lookup.",
            },
            reuse_inflight: {
              type: "boolean",
              description: "Allow suppression of identical concurrent automatic work. Never set for independent evidence or verification.",
            },
          },
        },
      };
    },

    async execute(input: Record<string, unknown>, context?: ToolContext): Promise<ToolResult> {
      const title = String(input.title ?? "Subagent");
      const task = String(input.task ?? "");
      if (!task) {
        return { output: "No task provided.", isError: true };
      }

      const config = deps.getConfig();
      const requestedModel = typeof input.model === "string" && input.model.trim()
        ? input.model.trim()
        : config.model;
      const cwd = process.cwd();
      const providerConfig = deps.getProviderConfig?.();
      const activePolicyError = providerConfig && orgPolicyError({ ...providerConfig, model: config.model });
      if (requestedModel === config.model && activePolicyError) {
        return { output: `Subagent cannot use the configured model: ${activePolicyError}`, isError: true };
      }
      const policy = context?.optimizationPolicy;
      const signal = deps.getSignal();
      const taskType = input.task_type;
      const toolHints: unknown = input.required_tools === undefined ? [] : input.required_tools;
      const lookupTools = Array.isArray(toolHints) && toolHints.length <= LEAN_LOOKUP_TOOLS.size
        ? [...new Set<unknown>(toolHints)].map(name => {
          if (typeof name !== "string") return;
          const builtin = LEAN_LOOKUP_TOOLS.get(name);
          return builtin && deps.parentToolRegistry.get(name) === builtin ? builtin : undefined;
        }) : undefined;
      const routedTools = lookupTools?.every(tool => tool !== undefined) ? lookupTools as ToolDefinition[] : undefined;
      const subagentSystemPrompt = [
        config.systemPrompt,
        "You are a subagent working on a specific task. Complete it thoroughly and report your results. " +
        "Do not ask questions — work with the information provided. Be concise in your final response.",
      ].filter(Boolean).join("\n");
      const routedPrompt = subagentSystemPrompt + "\nThis is a text-only read-only task. If the available evidence is insufficient, say so.";
      const outputTokens = Math.min(LEAN_OUTPUT_LIMIT, providerConfig?.maxTokens ?? LEAN_OUTPUT_LIMIT);
      const reserveFeature = "reserve";
      const hasRouteBudget = () => config.iterationsBudget.remaining >= (routedTools?.length ? 2 : 1)
        + (isLeanFeature(reserveFeature) && leanFeatureEnabled(policy, reserveFeature) ? 2 : 0);
      const routingSnapshot = context?.leanRouting;
      const routeRequest = routingSnapshot !== null && policy?.mode === "lean" && !leanRoutingDisabled(policy) && !context?.headless
        && providerConfig && providerConfig.provider === deps.provider.name && providerConfig.model === config.model
        && providerConfig.effort === config.effort && input.model === undefined && input.effort === undefined
        && (taskType === "extraction" || taskType === "search") && input.complexity === "low"
        && typeof input.task === "string" && Buffer.byteLength(task) <= LEAN_TASK_BYTES
        && !WRITE_KEYWORDS.test(task) && !INDEPENDENT_CHECK.test(`${title} ${task}`) && routedTools && (taskType !== "search" || routedTools.length > 0)
        ? {
          provider: providerConfig.provider, model: config.model, effort: config.effort, taskClass: taskType,
          tools: routedTools.map(tool => tool.schema.name),
          // Use a byte-based upper estimate for task, prompt and schemas, plus protocol overhead.
          inputTokens: 256 + Buffer.byteLength(task + routedPrompt + JSON.stringify(routedTools.map(tool => tool.schema))),
          outputTokens,
          permitted: (model: string) => !orgPolicyError({ ...providerConfig, model }),
        } as const : undefined;
      const automatic = routeRequest && hasRouteBudget() ? selectLeanRoute(routeRequest, policy, routingSnapshot ?? undefined) : undefined;
      const duplicateKey = automatic && input.reuse_inflight === true
        ? JSON.stringify([title, task, taskType, routeRequest!.tools, cwd, config.model, config.effort, automatic.model])
        : undefined;
      if (duplicateKey && !signal?.aborted && !context?.signal?.aborted && [...pendingAutomatic].some(entry =>
        entry.key === duplicateKey && entry.budget === config.iterationsBudget && entry.signal === signal
        && entry.contextSignal === context?.signal && entry.stillCurrent())) {
        return { output: "An identical automatic read-only delegation is in progress. Use its result once; this call supplies no independent evidence.", isError: true };
      }
      if (active.size + automaticApprovals >= MAX_CONCURRENT) {
        return {
          output: `Maximum concurrent subagents (${MAX_CONCURRENT}) reached. Wait for existing subagents to complete.`,
          isError: true,
        };
      }

      const id = `sa-${++counter}`;
      let childProvider = isolateDefaultChildProvider(deps, config);
      let childModel = config.model;
      let contextWindow: number | undefined;
      let clearDuplicate = () => {};
      if (automatic && routeRequest && providerConfig && routedTools) {
        if (signal?.aborted || context?.signal?.aborted) return { output: "Subagent cancelled.", isError: true };
        // Snapshot the account, endpoint and org limits, not just the model string.
        // Keep this in this call; neither the cache nor the approval contains credentials.
        const approvedConfig = structuredClone(providerConfig);
        const routeStillValid = () => {
          const live = deps.getConfig();
          if (live.model !== config.model || live.effort !== config.effort || live.systemPrompt !== config.systemPrompt
            || live.permissionMode !== config.permissionMode || live.orgPermissionFloor !== config.orgPermissionFloor
            || live.iterationsBudget !== config.iterationsBudget || deps.getSignal() !== signal
            || !isDeepStrictEqual(approvedConfig, deps.getProviderConfig?.())
            || routedTools.some(tool => deps.parentToolRegistry.get(tool.schema.name) !== tool)) return false;
          const current = selectLeanRoute(routeRequest, policy, routingSnapshot ?? undefined);
          return current?.model === automatic.model && current.snapshot === automatic.snapshot;
        };
        let dispatchReady = false;
        if (duplicateKey) {
          const entry = {
            key: duplicateKey, budget: config.iterationsBudget, signal, contextSignal: context?.signal,
            stillCurrent: routeStillValid,
          };
          pendingAutomatic.add(entry);
          clearDuplicate = () => { pendingAutomatic.delete(entry); };
        }
        automaticApprovals++;
        try {
          const approval = await deps.confirmationQueue.enqueue({
            toolName: "subagent_model",
            input: { title, provider: routeRequest.provider, model: automatic.model, activeModel: config.model, effort: config.effort },
            subagentTask: title,
            explicitApprovalOnly: true,
          }, signal && context?.signal && signal !== context.signal ? AbortSignal.any([signal, context.signal]) : signal ?? context?.signal);
          if (approval !== "yes") return { output: "Automatic subagent model change was not approved.", isError: true };
          if (signal?.aborted || context?.signal?.aborted) return { output: "Subagent cancelled.", isError: true };
          if (!routeStillValid() || !hasRouteBudget() || process.cwd() !== cwd || active.size >= MAX_CONCURRENT) {
            return { output: "Approved automatic route is no longer eligible. No subagent was started.", isError: true };
          }
          const provider = createProvider({ ...approvedConfig, model: automatic.model, fallbackModel: undefined });
          if (provider.name !== routeRequest.provider) throw new Error("Provider changed.");
          // The host snapshot supplies the context; don't trigger provider model
          // discovery. Recheck before an actual stream (the loop awaits steers).
          childProvider = {
            name: provider.name,
            getThinkingPrefix: provider.getThinkingPrefix?.bind(provider),
            reportsCachedInputSeparately: provider.reportsCachedInputSeparately?.bind(provider),
            async *stream(params) {
              if (!routeStillValid() || params.model !== automatic.model || params.effort !== config.effort) {
                throw new Error("Approved automatic subagent route is no longer eligible.");
              }
              const inputBytes = Buffer.byteLength(JSON.stringify([params.systemPrompt, params.messages, params.tools]));
              const maxTokens = Math.min(params.maxTokens ?? outputTokens, outputTokens);
              if (inputBytes + maxTokens + 256 > automatic.contextWindow) {
                throw new Error("Automatic subagent request exceeds its text allowance. Narrow the task.");
              }
              yield* provider.stream({ ...params, maxTokens });
            },
          };
          childModel = automatic.model;
          contextWindow = automatic.contextWindow;
          dispatchReady = true;
        } catch {
          return { output: "Automatic subagent model could not be approved or initialized.", isError: true };
        } finally {
          automaticApprovals--;
          if (!dispatchReady) clearDuplicate();
        }
      }

      if (requestedModel !== config.model) {
        if (!providerConfig) {
          return { output: "Cannot select a different subagent model: provider configuration is unavailable.", isError: true };
        }
        const approvedConfig = structuredClone(providerConfig);
        // Config is read per call in use-agent; only reuse a catalog while the
        // provider settings which affect its contents remain unchanged.
        const catalogConfig = JSON.stringify({
          anthropicApiKey: providerConfig.anthropicApiKey,
          openaiApiKey: providerConfig.openaiApiKey,
          openrouterApiKey: providerConfig.openrouterApiKey,
          nvidiaApiKey: providerConfig.nvidiaApiKey,
          deepseekApiKey: providerConfig.deepseekApiKey,
          geminiApiKey: providerConfig.geminiApiKey,
          vertexAICredentialsPath: providerConfig.vertexAICredentialsPath,
          vertexAILocation: providerConfig.vertexAILocation,
          ollamaEndpoint: providerConfig.ollamaEndpoint,
          ollamaHost: providerConfig.ollamaHost,
          ollamaPort: providerConfig.ollamaPort,
        });
        const catalogKey = createHash("sha256").update(catalogConfig).digest("hex");
        if (modelCatalogCache?.key !== catalogKey) {
          const models = fetchAvailableModels(providerConfig).then(({ models }) => models);
          modelCatalogCache = { key: catalogKey, models };
          void models.catch(() => {
            if (modelCatalogCache?.models === models) modelCatalogCache = undefined;
          });
        }
        const models = await modelCatalogCache.models;
        const matches = findMatchingModels(models, requestedModel);
        const selectedModel = matches.find((candidate) => candidate.provider === providerConfig.provider)
          ?? matches.find((candidate) => candidate.id === requestedModel)
          ?? (matches.length === 1 ? matches[0] : undefined);
        if (!selectedModel) {
          return { output: `Model '${requestedModel}' does not exist or is not available${matches.length > 1 ? " unambiguously" : ""}.`, isError: true };
        }
        if (!isProviderName(selectedModel.provider)) {
          return { output: `Model '${requestedModel}' has an unsupported provider and cannot be initialized.`, isError: true };
        }

        // A subagent inherits the parent's org policy: a requested model/provider
        // must satisfy any managed pin or allowlist, so it cannot route inference
        // around the policy through a different model on a cached/new provider.
        const childPolicyError = orgPolicyError({
          ...providerConfig,
          provider: selectedModel.provider,
          model: selectedModel.id,
        });
        if (childPolicyError) {
          return { output: `Subagent cannot use that model: ${childPolicyError}`, isError: true };
        }

        const approval = await deps.confirmationQueue.enqueue({
          toolName: "subagent_model",
          input: { title, provider: selectedModel.provider, model: selectedModel.id, activeModel: config.model },
          subagentTask: title,
          explicitApprovalOnly: true,
        }, deps.getSignal());
        if (approval !== "yes") {
          return { output: `Subagent model change to '${requestedModel}' was not approved.`, isError: true };
        }

        if (signal?.aborted || context?.signal?.aborted || !isDeepStrictEqual(approvedConfig, deps.getProviderConfig?.())) {
          return { output: "Subagent provider configuration changed or the call was cancelled. No subagent was started.", isError: true };
        }
        try {
          const childConfig = {
            ...approvedConfig,
            provider: selectedModel.provider,
            model: selectedModel.id,
          };
          // An explicit approval names one provider/model. A fallback is a
          // second destination, so inherit it only when it names that same
          // approved route or the user authorizes it in its own prompt.
          let fallbackModel: string | undefined;
          const fallbackSpec = approvedConfig.fallbackModel?.trim();
          if (fallbackSpec) {
            const route = resolveFallbackRoute(childConfig, fallbackSpec);
            const alternateRoute = route.provider !== selectedModel.provider || route.model !== selectedModel.id;
            if (!alternateRoute) {
              fallbackModel = approvedConfig.fallbackModel;
            } else {
              const fallbackApproval = await deps.confirmationQueue.enqueue({
                toolName: "subagent_model",
                input: {
                  title,
                  provider: route.provider,
                  model: route.model,
                  activeModel: selectedModel.id,
                  fallbackFor: `${selectedModel.provider}:${selectedModel.id}`,
                },
                subagentTask: title,
                explicitApprovalOnly: true,
              }, deps.getSignal());
              if (signal?.aborted || context?.signal?.aborted
                || !isDeepStrictEqual(approvedConfig, deps.getProviderConfig?.())) {
                return { output: "Subagent provider configuration changed or the call was cancelled. No subagent was started.", isError: true };
              }
              if (fallbackApproval === "yes") fallbackModel = approvedConfig.fallbackModel;
            }
          }
          childProvider = createProvider({ ...childConfig, fallbackModel });
          childModel = selectedModel.id;
          contextWindow = selectedModel.contextWindow;
        } catch (error) {
          return {
            output: `Model '${requestedModel}' exists but could not be initialized: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
          };
        }
      }

      const childRegistry = new ToolRegistryClass();
      // Carry the parent's privileged-name reservations so the child registry
      // keeps the same shadowing protection, and install the copied (trusted)
      // parent tools past the reservation guard.
      childRegistry.reserveNames(deps.parentToolRegistry.reservedNames());
      for (const tool of deps.parentToolRegistry.list()) {
        if (automatic) {
          if (routedTools?.includes(tool)) childRegistry.registerBuiltin(leanLookupTool(tool, cwd));
        } else if (tool.schema.name !== "subagent") {
          childRegistry.registerBuiltin(tool);
        }
      }

      const conversation = new ConversationState();
      conversation.setModel(childModel);
      conversation.setContextWindow(contextWindow);
      conversation.addUserMessage(task);

      let steerQueue: ReturnType<typeof createSteerQueue>;
      try {
        steerQueue = createSteerQueue(id);
      } catch (error) {
        clearDuplicate();
        throw error;
      }
      const progress: SubagentProgress = {
        id,
        title,
        task,
        model: childModel,
        status: "running",
        toolCalls: [],
        thinkingText: "",
        streamingText: "",
        startedAt: Date.now(),
        totalToolCalls: 0,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
      };
      active.set(id, progress);
      broadcast();

      const useWorktree = !automatic && WRITE_KEYWORDS.test(task);
      let worktree: WorkerWorktree | null = null;
      let retainWorktree = false;
      let deliveryCompleted = false;
      const originalCwd = process.cwd();

      let finalText = "";

      // Create the child controller before any async work so cancellation is
      // possible during worktree setup, not only once streaming starts.
      const childController = new AbortController();
      controllers.set(id, childController);
      const parentSignals = new Set([signal, context?.signal]);
      const abortChild = () => childController.abort();
      for (const parentSignal of parentSignals) {
        if (parentSignal?.aborted) abortChild();
        else parentSignal?.addEventListener("abort", abortChild, { once: true });
      }

      try {
        if (useWorktree) {
          worktree = await createWorktree(id);
          if (worktree) {
            process.chdir(worktree.path);
          }
        }

        // If cancelled during worktree setup, bail out before starting the loop.
        if (childController.signal.aborted) {
          if (worktree) {
            process.chdir(originalCwd);
            await removeWorktree(worktree).catch(() => { });
          }
          progress.status = "error";
          progress.endedAt ??= Date.now();
          progress.error = "Cancelled";
          active.set(id, { ...progress });
          controllers.delete(id);
          broadcastNow();
          return { output: "Subagent cancelled.", isError: true };
        }

        const confirmTool = (
          toolName: string,
          toolInput: Record<string, unknown>,
          diffLines?: import("../utils/diff.js").DiffLine[],
        ) => {
          return deps.confirmationQueue.enqueue({
            toolName,
            input: toolInput,
            diffLines,
            subagentId: id,
            subagentTask: task.length > 60 ? task.slice(0, 60) + "..." : task,
          });
        };

        const childLedger = context?.attemptLedger?.createScope({
          agentId: id,
          parentId: context.attemptLedger.scope.agentId,
          defaultPhase: "delegation",
        });

        const loop = runAgentLoop({
          provider: childProvider,
          optimizationPolicy: context?.optimizationPolicy,
          ...(childLedger ? { attemptLedger: childLedger } : {}),
          conversation,
          toolRegistry: childRegistry,
          model: childModel,
          systemPrompt: automatic ? routedPrompt : subagentSystemPrompt,
          ...(automatic ? { maxTokens: outputTokens, attemptPhase: "delegation" as const } : {}),
          signal: childController.signal,
          ...(context?.headless ? { headless: true } : {}),
          confirmTool,
          permissionMode: config.permissionMode,
          backgroundPermissionMode: config.backgroundPermissionMode,
          permissionFloor: config.orgPermissionFloor,
          effort: config.effort,
          iterationsBudget: config.iterationsBudget,
          providerIdleTimeout: config.providerIdleTimeout,
          drainSteers: async (options = {}) => {
            const localSteers = steerQueue.drain();
            const externalSteers = await deps.drainSteers?.(id, {
              ...options, hasLocalSteers: localSteers.length > 0,
            }) ?? [];
            const directives = options.canContinue === false ? [] : [...externalSteers, ...localSteers];
            if (directives.length) clearDuplicate(); // The work no longer matches its original request.
            if (options.final && !directives.length) steerQueue.dispose();
            return directives;
          },
        });

        const MAX_RECENT_ACTIONS = 10;

        let startNewReasoningSummary = true;

        const updateToolCall = (
          toolCallId: string | undefined,
          toolName: string,
          update: (toolCall: ToolCallInfo) => ToolCallInfo,
        ) => {
          const matchingIndex = toolCallId
            ? progress.toolCalls.findIndex((toolCall) => toolCall.toolCallId === toolCallId)
            : progress.toolCalls.map((toolCall, index) => ({ toolCall, index })).reverse()
              .find(({ toolCall }) => toolCall.toolName === toolName && toolCall.status === "running")?.index ?? -1;

          if (matchingIndex < 0) return;
          progress.toolCalls = progress.toolCalls.map((toolCall, index) =>
            index === matchingIndex ? update(toolCall) : toolCall,
          );
        };

        for await (const event of loop) {
          if (childController.signal.aborted) break;

          switch (event.type) {
            case "thinking":
              progress.thinkingText = (startNewReasoningSummary ? event.text : progress.thinkingText + event.text).slice(-2_000);
              startNewReasoningSummary = false;
              broadcast();
              break;

            case "streaming_text":
              progress.streamingText += event.text;
              broadcast();
              break;

            case "tool_call_start":
              progress.totalToolCalls++;
              progress.toolCalls = [
                ...progress.toolCalls,
                { toolName: event.toolName, toolCallId: event.toolCallId, input: {}, argsJson: "", status: "running" as const },
              ].slice(-MAX_RECENT_ACTIONS);
              broadcast();
              break;

            case "tool_call_input_delta":
              updateToolCall(event.toolCallId, "", (toolCall) => {
                const argsJson = (toolCall.argsJson ?? "") + event.argsJson;
                try {
                  return { ...toolCall, argsJson, input: JSON.parse(argsJson) };
                } catch {
                  return { ...toolCall, argsJson };
                }
              });
              broadcast();
              break;

            case "tool_result": {
              updateToolCall(event.toolCallId, event.toolName, (toolCall) => ({
                ...toolCall,
                status: event.isError ? "error" : "done",
                result: event.output,
                diffLines: event.diffLines,
              }));
              broadcast();
              break;
            }

            case "assistant_message_complete":
              finalText = event.text;
              progress.streamingText = "";
              startNewReasoningSummary = true;
              broadcastNow();
              break;

            case "failover":
              progress.model = event.to.model;
              progress.notice = event.message;
              broadcastNow();
              break;

            case "steer_applied":
              deps.onSteerApplied?.(id, title, event.directives);
              break;

            case "turn_complete":
              steerQueue.dispose();
              break;

            case "usage":
              progress.tokenUsage.inputTokens += event.inputTokens;
              progress.tokenUsage.outputTokens += event.outputTokens;
              progress.tokenUsage.cacheReadTokens += event.cacheReadTokens ?? 0;
              deps.onTokenUsage({
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                cacheReadTokens: event.cacheReadTokens ?? 0,
                cacheWriteTokens: event.cacheWriteTokens ?? 0,
              });
              broadcast();
              break;

            case "error":
              progress.status = "error";
              progress.endedAt ??= Date.now();
              progress.error = event.error.message;
              active.set(id, { ...progress });
              controllers.delete(id);
              broadcastNow();
              if (worktree) {
                process.chdir(originalCwd);
                await removeWorktree(worktree).catch(() => { });
              }
              return {
                output: `Subagent error: ${event.error.message}`,
                isError: true,
              };
          }
        }

        if (worktree) {
          process.chdir(originalCwd);
          // Once delivery starts, any failure (including an exception) retains
          // the worktree. Only a successful merge or safe cancellation discards it.
          if (!childController.signal.aborted) {
            retainWorktree = true;
            const result = await applyWorktreeChanges(worktree, childController.signal);
            if (!result.applied && !result.cancelled) {
              throw new Error(result.error || "Worker integration failed");
            }
            retainWorktree = false;
            deliveryCompleted = result.applied;
          }
          // Delivery is finished. A later cancel must not report already merged
          // output as discarded while asynchronous cleanup is running.
          controllers.delete(id);
          await removeWorktree(worktree).catch(() => { });
        }

        if (childController.signal.aborted && !deliveryCompleted) {
          progress.status = "error";
          progress.endedAt ??= Date.now();
          progress.error = "Cancelled";
          active.set(id, { ...progress });
          controllers.delete(id);
          broadcastNow();
          if (!automatic) setTimeout(() => { active.delete(id); broadcastNow(); }, 100);
          return { output: "Subagent cancelled.", isError: true };
        }

        if (automatic && !finalText.trim()) throw new Error("Automatic subagent produced no usable answer.");
        progress.status = "done";
        progress.endedAt ??= Date.now();
        progress.result = finalText;
        progress.streamingText = "";
        active.set(id, { ...progress });
        controllers.delete(id);
        broadcastNow();

        setTimeout(() => {
          active.delete(id);
          broadcastNow();
        }, 100);

        return {
          output: finalText || "Subagent completed but produced no output.",
          isError: false,
        };
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        const errMsg = retainWorktree && worktree
          ? `Worker finished, but automatic integration failed. ${cause}\nRecoverable work retained at: ${worktree.path}\nBranch: ${worktree.branchName}`
          : cause;
        progress.status = "error";
        progress.endedAt ??= Date.now();
        progress.error = errMsg;
        active.set(id, { ...progress });
        controllers.delete(id);
        broadcastNow();

        if (worktree) {
          process.chdir(originalCwd);
          if (!retainWorktree) await removeWorktree(worktree).catch(() => { });
        }

        if (!automatic) setTimeout(() => {
          active.delete(id);
          broadcastNow();
        }, 100);

        return { output: `${finalText ? `${finalText}\n\n` : ""}Subagent error: ${errMsg}`, isError: true };
      } finally {
        clearDuplicate();
        if (automatic && progress.status === "error") {
          setTimeout(() => { if (active.delete(id)) broadcastNow(); }, 100);
        }
        for (const parentSignal of parentSignals) parentSignal?.removeEventListener("abort", abortChild);
        steerQueue.dispose();
      }
    },

    cancelSubagent(id: string) {
      const controller = controllers.get(id);
      if (controller) {
        controller.abort();
      }
      // Unblock any confirmation the subagent is waiting on so its loop can exit.
      deps.confirmationQueue.rejectBySubagentId(id);
    },
  };
}
