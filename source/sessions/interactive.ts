import { resolve } from "node:path";
import { realpath } from "node:fs/promises";
import type { AgavConfig } from "../config/config.js";
import { clampPermissionMode } from "../config/org-config.js";
import type { OptimizationPolicy } from "../agent/optimization.js";
import { sessionOptimizationEnvironment } from "./optimization.js";
import type { ConversationState } from "../agent/conversation.js";
import { getSharedCoordinator } from "../background-jobs-integration.js";
import { getPlatformAdapter } from "../background-jobs/platform/index.js";
import { normalizeLaunchSpec } from "../background-jobs/launch-spec/normalize.js";
import { hashLaunchSpecForConsent } from "../background-jobs/authorization/spec-hash.js";
import { createSessionExecution } from "./runner.js";
import { failSessionWorkerBeforeAdmission, launchSessionWorker, sessionWorkerStartRequest } from "./launch.js";
import { SessionRuntimeStore } from "./store.js";
import { sessionConfigOverrideEnvironment } from "./config-overrides.js";

/** Values use the supervisor's private channel, never persisted launch descriptors. */
export function sessionWorkerEnvironmentNames(provider?: AgavConfig["provider"]): string[] {
  return ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
    "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENROUTER_API_KEY",
    "NVIDIA_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY", "OLLAMA_API_KEY", "OLLAMA_ENDPOINT", "OLLAMA_HOST", "OLLAMA_PORT",
    "VERTEX_AI_CREDENTIALS_PATH", "VERTEX_AI_LOCATION", "GOOGLE_APPLICATION_CREDENTIALS",
    ...(provider === "bedrock" ? [
      "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_PROFILE", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE",
      "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_EC2_METADATA_DISABLED",
      "AWS_ROLE_ARN", "AWS_ROLE_SESSION_NAME", "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    ] : []),
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "AGAV_ORG_CONFIG", "ProgramData", "AGAV_NO_SANDBOX"].filter(name => process.env[name] !== undefined);
}

/** Start execution in its permanent owner before tools or model streaming begin. */
export async function startInteractiveSessionWorker(config: AgavConfig, conversation: ConversationState,
  options: { id?: string; previousGeneration?: string; permissionMode: AgavConfig["permissionMode"]; iterationsBudget: { remaining: number; total: number }; signal: AbortSignal; onCreated?: (record: import("./store.js").SessionRuntimeRecord) => void | Promise<void>;
    confirmedBedrockRoute?: import("../config/bedrock.js").BedrockRoute;
    /** Snapshot already captured by the submitter before planning. */
    optimizationPolicy?: OptimizationPolicy;
    /** Component spans of `config.systemPrompt`, for `/usage`. */
    systemPromptSegments?: import("../utils/usage-attribution.js").PromptSegment[];
    /** The session's usage so far, as a pair; the worker adds its requests to it. */
    tokenUsage?: import("../config/history.js").SessionTokenUsage;
    usageAttribution?: import("../utils/usage-attribution.js").UsageAttribution }) {
  if (config.backgroundJobsEnabled !== true) throw new Error("Detached execution requires backgroundJobsEnabled=true.");
  // Enablement selects worker ownership; submitting the turn authorizes only its exact
  // process owner. Arbitrary background commands and worker tools retain separate consent.
  options.signal.throwIfAborted();
  const { loadConfig, getSessionConfigOverridePaths } = await import("../config/config.js");
  const persisted = await loadConfig();
  const credentialKey = { anthropic: "anthropicApiKey", openai: "openaiApiKey", openrouter: "openrouterApiKey",
    nvidia: "nvidiaApiKey", deepseek: "deepseekApiKey", gemini: "geminiApiKey", ollama: "ollamaApiKey",
    "vertex-ai": "vertexAICredentialsPath", bedrock: undefined }[config.provider] as keyof AgavConfig | undefined;
  // Registered -c keys are transferred privately using their effective values,
  // including a higher-precedence dedicated flag. Other transient keys still fail closed.
  const transfersCredential = getSessionConfigOverridePaths().some(path => path[0] === credentialKey);
  if (credentialKey && !transfersCredential && config[credentialKey] !== persisted[credentialKey]) {
    throw new Error("Background execution cannot reload this transient credential override. Configure the credential in the environment or saved config before starting the session.");
  }
  const store = new SessionRuntimeStore();
  const record = await createSessionExecution(store, config, { conversation, ...options });
  let inheritedEnv: Record<string, string>;
  let coordinator: Awaited<ReturnType<typeof getSharedCoordinator>>;
  let cliPath: string;
  let names: string[];
  let expectedHash: string;
  try {
    inheritedEnv = { ...sessionConfigOverrideEnvironment(config, record),
      ...sessionOptimizationEnvironment(record, options.optimizationPolicy) };
    // Publish ownership before admission: a lost response must never permit a second local loop.
    await options.onCreated?.(record);
    options.signal.throwIfAborted();
    cliPath = await realpath(resolve(process.argv[1] ?? "")).catch(() => resolve(process.argv[1] ?? ""));
    names = [...sessionWorkerEnvironmentNames(config.provider), ...Object.keys(inheritedEnv)];
    coordinator = await getSharedCoordinator();
    const request = sessionWorkerStartRequest(record, cliPath, names);
    const adapter = await getPlatformAdapter();
    const capabilities = await adapter.detectCapabilities();
    const expected = await normalizeLaunchSpec({ ...request, headless: false, platform: adapter.platform,
      ownershipScope: capabilities.strongestOwnershipScope, canonicalizeCwd: path => adapter.canonicalizePath(path) });
    expectedHash = hashLaunchSpecForConsent(expected);
    options.signal.throwIfAborted();
  } catch (error) {
    throw await failSessionWorkerBeforeAdmission(store, record, error);
  }
  await launchSessionWorker(record, { store, coordinator, cliPath, envNames: names, interactiveOwner: true,
    // Ask authorization records a grant only for this exact executable/argv/cwd/environment/
    // isolation/limits/generation. No reusable auto-accept or headless-action grant is installed.
    // Keep restrictive caller and org policy intact, even for launching the internal owner.
    session: { permissionMode: clampPermissionMode(config.permissionMode, config.orgPermissionFloor) === "deny-writes" ? "deny-writes" : "ask",
      headlessApprovedActions: [], signal: options.signal, inheritedEnv,
      confirmBackgroundAction: async (action, spec) => action === "start" && !options.signal.aborted &&
        hashLaunchSpecForConsent(spec) === expectedHash },
  });
  return record;
}
