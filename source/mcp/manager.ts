import { MCPOAuth, MCPAuthenticationRequiredError } from "./oauth.js";
import { MCPClient } from "./client.js";
import type { MCPServerConfig, MCPTool, MCPResource, MCPPrompt, MCPResourceContent } from "./types.js";
import type { ToolContext, ToolDefinition, ToolResult } from "../tools/types.js";

// What `/mcp` shows for one configured server.
export type MCPServerStatus =
  | { name: string; state: "connected"; toolCount: number }
  | { name: string; state: "starting" }
  | { name: string; state: "authentication-required" }
  | { name: string; state: "failed"; error: string };

// A valid server entry has either `command` (stdio) or `url` (remote). Anything else under `mcpServers`
// is schema metadata (description, eg, etc.) or a malformed value, and is not a server.
export function isMCPServerConfig(value: unknown): value is MCPServerConfig {
  return typeof value === "object" && value !== null && ("command" in value || "url" in value);
}

const MAX_STATUS_ERROR_LENGTH = 160;
// Values shorter than this are not worth hiding: they would also mangle ordinary words in the message.
const MIN_SECRET_LENGTH = 4;

// One line, with every header, environment and URL-credential value from the server's configuration
// replaced, so a failed server's error can be shown without leaking what the configuration holds.
export function describeStartupFailure(error: unknown, config: MCPServerConfig): string {
  let message = error instanceof Error ? error.message : String(error);
  const secrets = new Set<string>();
  for (const value of [...Object.values(config.headers ?? {}), ...Object.values(config.env ?? {})]) {
    if (typeof value !== "string") continue;
    secrets.add(value);
    // A header such as "Bearer abc" can show up as only its token.
    const token = value.split(/\s+/).pop();
    if (token) secrets.add(token);
  }
  if (config.url) {
    try {
      const url = new URL(config.url);
      if (url.password) secrets.add(url.password);
      if (url.username) secrets.add(url.username);
      for (const value of url.searchParams.values()) secrets.add(value);
    } catch { /* an invalid URL has nothing to pick apart */ }
  }
  // Longest first, so a value that contains another one is replaced whole.
  for (const secret of [...secrets].filter(value => value.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length)) {
    message = message.split(secret).join("***");
  }
  message = message.replace(/\s+/g, " ").trim() || "unknown error";
  return message.length > MAX_STATUS_ERROR_LENGTH ? `${message.slice(0, MAX_STATUS_ERROR_LENGTH - 1)}…` : message;
}

// Coordinates multiple MCP server clients and exposes them as Agav tools.
export class MCPManager {
  private clients = new Map<string, MCPClient>();
  private authenticationRequired = new Set<string>();
  private startupFailures = new Map<string, string>();
  private logins = new Map<string, { oauth: MCPOAuth; controller: AbortController }>();
  private loggingOut = new Set<string>();
  private starting = new Map<string, MCPClient>();
  private onChange: (() => void) | null = null;

  // Registers a callback invoked whenever any server's tools/resources/prompts change.
  setOnChange(handler: () => void): void {
    this.onChange = handler;
  }

  // Starts or restarts a named MCP server and returns its discovered tools.
  async startServer(name: string, config: MCPServerConfig): Promise<MCPTool[]> {
    if (this.clients.has(name) || this.starting.has(name)) {
      await this.stopServer(name);
    }

    const client = new MCPClient(name, config);
    client.onNotification(() => this.onChange?.());
    this.starting.set(name, client);
    try {
      await client.start();
      if (this.starting.get(name) !== client) throw new Error(`MCP server ${name} stopped during startup`);
      this.starting.delete(name);
      this.clients.set(name, client);
      this.authenticationRequired.delete(name);
      this.startupFailures.delete(name);
      return client.getTools();
    } catch (err) {
      client.stop();
      if (this.starting.get(name) === client) {
        this.starting.delete(name);
        if (err instanceof MCPAuthenticationRequiredError) {
          this.startupFailures.delete(name);
        } else if (!this.clients.has(name)) {
          this.startupFailures.set(name, describeStartupFailure(err, config));
        }
      }
      if (err instanceof MCPAuthenticationRequiredError) this.authenticationRequired.add(name);
      throw err;
    }
  }

  async stopServer(name: string): Promise<void> {
    const client = this.clients.get(name) ?? this.starting.get(name);
    if (client) {
      client.stop();
      this.clients.delete(name);
      this.starting.delete(name);
    }
  }

  getAuthenticationRequired(): string[] {
    return [...this.authenticationRequired].sort();
  }

  // The state of one server, from what startup already found out: nothing is reconnected.
  getServerStatus(name: string): MCPServerStatus {
    const client = this.clients.get(name);
    if (client) return { name, state: "connected", toolCount: client.getTools().length };
    if (this.starting.has(name)) return { name, state: "starting" };
    if (this.authenticationRequired.has(name)) return { name, state: "authentication-required" };
    return { name, state: "failed", error: this.startupFailures.get(name) ?? "not connected" };
  }

  async authenticateServer(name: string, config: MCPServerConfig): Promise<void> {
    if (this.loggingOut.has(name)) throw new Error(`MCP server ${name} is logging out.`);
    if (this.logins.has(name)) throw new Error(`MCP server ${name} is already authenticating.`);
    const oauth = new MCPOAuth(name, config);
    const controller = new AbortController();
    this.logins.set(name, { oauth, controller });
    try {
      await oauth.auth(controller.signal);
      controller.signal.throwIfAborted();
      try {
        await this.startServer(name, config);
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw new Error(`OAuth succeeded, but MCP connection failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      controller.signal.throwIfAborted();
      this.onChange?.();
    } finally {
      this.logins.delete(name);
    }
  }

  async logoutServer(name: string, config: MCPServerConfig): Promise<void> {
    if (!config.url) throw new Error(`MCP server "${name}" is not a configured remote server.`);
    if (config.oauth === false || Object.keys(config.headers ?? {}).some(key => key.toLowerCase() === "authorization")) {
      throw new Error(`MCP server "${name}" uses configured authentication. Remove its Authorization header or credentials from configuration instead.`);
    }
    if (this.loggingOut.has(name)) throw new Error(`MCP server ${name} is already logging out.`);
    this.loggingOut.add(name);
    try {
      const login = this.logins.get(name);
      login?.controller.abort(new Error("MCP authentication cancelled by logout."));
      await this.stopServer(name);
      this.authenticationRequired.add(name);
      this.onChange?.(); // Remove tools even if deleting the credential file fails.
      await (login?.oauth ?? new MCPOAuth(name, config)).disconnect();
    } finally {
      this.loggingOut.delete(name);
    }
  }

  cancelAuthentication(): void {
    for (const [name, login] of this.logins) {
      login.controller.abort(new Error("MCP authentication cancelled."));
      this.starting.get(name)?.stop();
    }
  }

  stopAll(): void {
    this.cancelAuthentication();
    for (const client of [...this.clients.values(), ...this.starting.values()]) {
      client.stop();
    }
    this.clients.clear();
    this.starting.clear();
    this.startupFailures.clear();
  }

  getAllTools(): MCPTool[] {
    const tools: MCPTool[] = [];
    for (const client of this.clients.values()) {
      tools.push(...client.getTools());
    }
    return tools;
  }

  // Adapts live MCP tools into the local ToolDefinition shape used by the agent loop.
  getToolDefinitions(): ToolDefinition[] {
    return this.getAllTools().map((mcpTool) => ({
      schema: {
        name: mcpTool.name,
        description: `[MCP: ${mcpTool.serverName}] ${mcpTool.description}`,
        inputSchema: mcpTool.inputSchema,
      },
      mcpServerName: mcpTool.serverName,
      execute: async (input: Record<string, unknown>, context?: ToolContext): Promise<ToolResult> => {
        const client = this.clients.get(mcpTool.serverName);
        if (!client) {
          return { output: `MCP server ${mcpTool.serverName} is not running`, isError: true };
        }
        try {
          return await client.callTool(mcpTool.name, input, context?.signal);
        } catch (err) {
          return {
            output: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    }));
  }

  getServerNames(): string[] {
    return [...this.clients.keys()];
  }

  getAllResources(): MCPResource[] {
    const resources: MCPResource[] = [];
    for (const client of this.clients.values()) {
      resources.push(...client.getResources());
    }
    return resources;
  }

  async readResource(serverName: string, uri: string): Promise<MCPResourceContent[]> {
    const client = this.clients.get(serverName);
    if (!client) {
      throw new Error(`MCP server ${serverName} is not running`);
    }
    return client.readResource(uri);
  }

  // Finds which connected server owns a resource URI, without relying on the caller to know.
  findResourceServer(uri: string): string | undefined {
    return this.getAllResources().find((r) => r.uri === uri)?.serverName;
  }

  // Reads a resource by URI alone, resolving the owning server from the last-known resource list.
  async readResourceByUri(uri: string): Promise<MCPResourceContent[]> {
    const serverName = this.findResourceServer(uri);
    if (!serverName) {
      throw new Error(`No connected MCP server exposes resource ${uri}`);
    }
    return this.readResource(serverName, uri);
  }

  getAllPrompts(): MCPPrompt[] {
    const prompts: MCPPrompt[] = [];
    for (const client of this.clients.values()) {
      prompts.push(...client.getPrompts());
    }
    return prompts;
  }

  async getPrompt(serverName: string, promptName: string, args: Record<string, string>) {
    const client = this.clients.get(serverName);
    if (!client) {
      throw new Error(`MCP server ${serverName} is not running`);
    }
    return client.getPrompt(promptName, args);
  }

  // Builds a short listing of discovered resources for injection into the system prompt.
  getResourceContextBlock(): string {
    const resources = this.getAllResources();
    if (resources.length === 0) return "";

    return resources
      .map((r) => `- uri: ${r.uri} — name: ${r.name}${r.description ? ` — ${r.description}` : ""}`)
      .join("\n");
  }

  // A single on-demand tool the agent can use to fetch a resource's contents by URI.
  // Takes only the URI — the server it belongs to is resolved internally, since URIs are already
  // unique across connected servers and asking the model to also track a serverName invites mixups
  // (e.g. mistaking a resource's own URI scheme for the MCP server's name).
  getResourceToolDefinition(): ToolDefinition {
    return {
      schema: {
        name: "mcp_read_resource",
        description:
          "Reads the contents of an MCP resource discovered from a connected MCP server. " +
          "Provide the uri exactly as listed in the system prompt's 'Available MCP resources' section.",
        inputSchema: {
          type: "object",
          properties: {
            uri: { type: "string", description: "URI of the resource to read" },
          },
          required: ["uri"],
        },
      },
      execute: async (input: Record<string, unknown>): Promise<ToolResult> => {
        const uri = String(input.uri ?? "");
        try {
          const contents = await this.readResourceByUri(uri);
          const output = contents
            .map((c) => c.text ?? (c.blob ? `[Binary content: ${c.mimeType ?? "unknown type"}]` : ""))
            .filter(Boolean)
            .join("\n");
          return { output: output || "No output", isError: false };
        } catch (err) {
          return {
            output: err instanceof Error ? err.message : String(err),
            isError: true,
          };
        }
      },
    };
  }
}
