import { secureURL } from "../enterprise/secure-url.js";

/**
 * Typed HTTP + SSE client for the Agav Cloud Platform API (`/api/v1/*`).
 *
 * Enforces the same transport safety invariants as enterprise auth (`secureURL`
 * requires HTTPS outside loopback, rejects embedded credentials, and sets
 * `redirect: "error"` on every request so tokens can never be redirected).
 */

export class CloudApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudApiError";
    this.status = status;
  }
}

export interface CloudProject {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface CloudAgent {
  id: string;
  project_id: string;
  slug: string;
  name: string;
  provider: string;
  model: string;
  status: string;
}

export interface CloudSession {
  id: string;
  project_id: string;
  agent_id: string;
  title: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface CloudRun {
  id: string;
  session_id: string;
  project_id: string;
  agent_id: string;
  status: string;
  input_text: string;
  output_text: string | null;
  error_message: string | null;
  usage: Record<string, number> | null;
  created_at: string;
  completed_at: string | null;
}

export interface CloudSessionEvent {
  id: string;
  session_id: string;
  run_id: string | null;
  seq: number;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface CloudInterrupt {
  id: string;
  run_id: string;
  session_id: string;
  project_id: string;
  tool_call_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  status: string;
  decision_reason: string | null;
  created_at: string;
}

export interface CloudWorkspaceSyncResult {
  session_id: string;
  backend: string;
  external_id: string;
  workspace_root: string;
  file_count: number;
  archive_bytes: number;
  git_initialized: boolean;
}

export interface CloudChangedFile {
  status: string;
  path: string;
}

export interface CloudWorkspaceDiffResult {
  session_id: string;
  changed_files: CloudChangedFile[];
  diff: string;
  truncated: boolean;
}

export type SseEventHandler = (event: CloudSessionEvent) => void | Promise<void>;

/** Build a validated `/api/v1/...` endpoint URL under `serverUrl`. */
export function cloudEndpoint(serverUrl: string, path: string): URL {
  const base = secureURL(serverUrl);
  const normalizedBase = base.href.endsWith("/") ? base.href : `${base.href}/`;
  const cleanPath = path.startsWith("/") ? path.slice(1) : path;
  return new URL(cleanPath, normalizedBase);
}

/**
 * Parse a `text/event-stream` ReadableStream into typed `CloudSessionEvent`s,
 * handling arbitrary chunk boundaries and both LF and CRLF delimiters.
 */
export async function parseSseStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: SseEventHandler,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const flushBlock = async (block: string): Promise<void> => {
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawJson = dataLines.join("\n");
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      await onEvent(parsed as CloudSessionEvent);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (block.trim()) await flushBlock(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) await flushBlock(buffer);
  } finally {
    reader.releaseLock();
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as Record<string, unknown>;
    if (typeof body.error === "string" && body.error.trim()) return body.error;
  } catch {
    // non-JSON error body
  }
  return `Agav Cloud request failed (HTTP ${response.status}).`;
}

export interface CloudClientOptions {
  serverUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export class CloudClient {
  private readonly serverUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: CloudClientOptions) {
    // Validate early so an insecure URL fails immediately.
    this.serverUrl = secureURL(options.serverUrl).href;
    this.token = options.token;
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(
    path: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<T> {
    const url = cloudEndpoint(this.serverUrl, path);
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "application/json",
      ...init.headers,
    };
    let encodedBody: string | undefined;
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
      encodedBody = JSON.stringify(init.body);
    }

    let response: Response;
    try {
      response = await this.fetchFn(url.href, {
        method: init.method ?? "GET",
        headers,
        body: encodedBody,
        redirect: "error",
        signal: init.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") throw error;
      throw new CloudApiError(
        `Could not reach Agav Cloud at ${url.origin}. Check your connection and server URL.`,
        0,
        { cause: error },
      );
    }

    if (!response.ok) {
      throw new CloudApiError(await readErrorMessage(response), response.status);
    }
    return (await response.json()) as T;
  }

  async listProjects(signal?: AbortSignal): Promise<CloudProject[]> {
    const data = await this.requestJson<{ projects: CloudProject[] }>("api/v1/projects", { signal });
    return data.projects;
  }

  async listAgents(projectId: string, signal?: AbortSignal): Promise<CloudAgent[]> {
    const data = await this.requestJson<{ agents: CloudAgent[] }>(
      `api/v1/projects/${projectId}/agents`,
      { signal },
    );
    return data.agents;
  }

  async listSessions(projectId: string, signal?: AbortSignal): Promise<CloudSession[]> {
    const data = await this.requestJson<{ sessions: CloudSession[] }>(
      `api/v1/projects/${projectId}/sessions`,
      { signal },
    );
    return data.sessions;
  }

  async createSession(
    projectId: string,
    agentId: string,
    title?: string,
    signal?: AbortSignal,
  ): Promise<CloudSession> {
    return this.requestJson<CloudSession>(`api/v1/projects/${projectId}/sessions`, {
      method: "POST",
      body: title ? { agent_id: agentId, title } : { agent_id: agentId },
      signal,
    });
  }

  async syncWorkspace(
    projectId: string,
    sessionId: string,
    archive: Uint8Array,
    options: { initGit?: boolean; signal?: AbortSignal } = {},
  ): Promise<CloudWorkspaceSyncResult> {
    const initGit = options.initGit ?? true;
    const url = cloudEndpoint(
      this.serverUrl,
      `api/v1/projects/${projectId}/sessions/${sessionId}/workspace/sync?init_git=${initGit ? "true" : "false"}`,
    );
    let response: Response;
    try {
      response = await this.fetchFn(url.href, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/json",
          "content-type": "application/gzip",
        },
        body: Buffer.from(archive),
        redirect: "error",
        signal: options.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") throw error;
      throw new CloudApiError(
        `Could not upload workspace to Agav Cloud at ${url.origin}.`,
        0,
        { cause: error },
      );
    }
    if (!response.ok) {
      throw new CloudApiError(await readErrorMessage(response), response.status);
    }
    return (await response.json()) as CloudWorkspaceSyncResult;
  }

  async streamMessage(
    projectId: string,
    sessionId: string,
    content: string,
    onEvent: SseEventHandler,
    options: { idempotencyKey?: string; signal?: AbortSignal } = {},
  ): Promise<{ runId: string | undefined }> {
    const url = cloudEndpoint(
      this.serverUrl,
      `api/v1/projects/${projectId}/sessions/${sessionId}/messages`,
    );
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "text/event-stream",
      "content-type": "application/json",
    };
    if (options.idempotencyKey) {
      headers["idempotency-key"] = options.idempotencyKey;
    }

    let response: Response;
    try {
      response = await this.fetchFn(url.href, {
        method: "POST",
        headers,
        body: JSON.stringify({ content }),
        redirect: "error",
        signal: options.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") throw error;
      throw new CloudApiError(
        `Could not reach Agav Cloud at ${url.origin}.`,
        0,
        { cause: error },
      );
    }
    if (!response.ok) {
      throw new CloudApiError(await readErrorMessage(response), response.status);
    }
    const runId = response.headers.get("x-run-id") ?? undefined;
    if (response.body) {
      await parseSseStream(response.body, onEvent);
    }
    return { runId };
  }

  async streamRespondInterrupt(
    projectId: string,
    runId: string,
    interruptId: string,
    decision: "approved" | "denied",
    onEvent: SseEventHandler,
    options: { reason?: string; signal?: AbortSignal } = {},
  ): Promise<void> {
    const url = cloudEndpoint(
      this.serverUrl,
      `api/v1/projects/${projectId}/runs/${runId}/interrupts/${interruptId}/respond`,
    );
    let response: Response;
    try {
      response = await this.fetchFn(url.href, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify(options.reason ? { decision, reason: options.reason } : { decision }),
        redirect: "error",
        signal: options.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") throw error;
      throw new CloudApiError(`Could not reach Agav Cloud at ${url.origin}.`, 0, { cause: error });
    }
    if (!response.ok) {
      throw new CloudApiError(await readErrorMessage(response), response.status);
    }
    if (response.body) {
      await parseSseStream(response.body, onEvent);
    }
  }

  async getWorkspaceDiff(
    projectId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<CloudWorkspaceDiffResult> {
    return this.requestJson<CloudWorkspaceDiffResult>(
      `api/v1/projects/${projectId}/sessions/${sessionId}/workspace/diff`,
      { signal },
    );
  }

  async cancelRun(projectId: string, runId: string, signal?: AbortSignal): Promise<CloudRun> {
    return this.requestJson<CloudRun>(`api/v1/projects/${projectId}/runs/${runId}/cancel`, {
      method: "POST",
      signal,
    });
  }

  async listProjectInterrupts(
    projectId: string,
    status?: "pending" | "approved" | "denied" | "expired",
    signal?: AbortSignal,
  ): Promise<CloudInterrupt[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    const data = await this.requestJson<{ interrupts: CloudInterrupt[] }>(
      `api/v1/projects/${projectId}/interrupts${qs}`,
      { signal },
    );
    return data.interrupts;
  }
}
