import { EventEmitter } from "node:events";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import { MCPManager } from "../mcp/manager.js";
import { mcpCommand } from "../commands/mcp.js";
import { MCPAuthenticationRequiredError } from "../mcp/oauth.js";
import type { AgavConfig } from "../config/config.js";
import type { CommandContext } from "../commands/types.js";
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));
vi.mock("../agent/planner.js", () => ({ setPlanScope: vi.fn(), ensurePlanFile: async () => {}, clearPlan: async () => {}, loadPlan: async () => null, prunePlans: async () => {}, isPlanActive: () => false }));
afterEach(() => vi.restoreAllMocks());

function context(reconnect: (name: string) => Promise<number>, isLoading = false, workerAttached = false) {
  return { reconnectMCPServer: reconnect, isLoading, isWorkerAttached: () => workerAttached, showStatus: vi.fn() } as unknown as CommandContext;
}

describe("/mcp reconnect", () => {
  it.each([[0, "0 tools"], [1, "1 tool"], [3, "3 tools"]])("reports the tool count (%i)", async (count, label) => {
    const reconnect = vi.fn(async () => count);
    expect(await mcpCommand.execute("reconnect local", context(reconnect))).toEqual({ type: "message", text: `Reconnected MCP server "local" with ${label}.` });
    expect(reconnect).toHaveBeenCalledExactlyOnceWith("local");
  });

  it("reports the startup error", async () => {
    const result = await mcpCommand.execute("reconnect local", context(async () => { throw new Error("spawn fixture ENOENT"); }));
    expect(result).toEqual({ type: "message", text: 'MCP reconnect failed for "local": spawn fixture ENOENT' });
  });

  it("refuses while a turn is running", async () => {
    const reconnect = vi.fn(async () => 1);
    const result = await mcpCommand.execute("reconnect local", context(reconnect, true));
    expect(result).toEqual({ type: "message", text: "Cannot reconnect an MCP server while a turn is running. Try again when the turn finishes." });
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("refuses while attached to a background session", async () => {
    const reconnect = vi.fn(async () => 1);
    const result = await mcpCommand.execute("reconnect local", context(reconnect, false, true));
    expect(result).toEqual({ type: "message", text: "Cannot reconnect an MCP server while attached to a background session: its MCP servers run in the background worker." });
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("points a server that needs sign-in to /mcp auth", async () => {
    const result = await mcpCommand.execute("reconnect linear", context(async () => { throw new MCPAuthenticationRequiredError("Run: agav mcp auth linear"); }));
    expect(result).toEqual({ type: "message", text: 'MCP server "linear" requires sign-in. Run /mcp auth linear to sign in.' });
  });

  it("suggests reconnecting servers that failed to start", async () => {
    const listing = (statuses: unknown[]) => mcpCommand.execute("", { getMCPServerStatuses: () => statuses } as unknown as CommandContext);
    expect(await listing([{ name: "local", state: "failed", error: "spawn fixture ENOENT" }, { name: "remote", state: "connected", toolCount: 2 }])).toEqual({ type: "message", text: [
      "MCP servers (2):",
      "  local: failed to start: spawn fixture ENOENT",
      "  remote: connected, 2 tools",
      "Run /mcp reconnect <name> to retry.",
      "Run /mcp auth <name> to sign in. Only this explicit action opens your browser.",
    ].join("\n") });
    expect((await listing([{ name: "remote", state: "connected", toolCount: 2 }]) as { text: string }).text).not.toContain("/mcp reconnect");
  });

  it("completes the subcommand", () => {
    expect(mcpCommand.argumentChoices).toEqual(["list", "tools", "reconnect", "auth", "logout"]);
  });

  it("restarts a server that failed at startup and refreshes the live tool list", async () => {
    let connected = false;
    const startServer = vi.spyOn(MCPManager.prototype, "startServer").mockImplementation(async name => {
      if (name === "local" && !connected) throw new Error("spawn fixture ENOENT");
      if (name === "secret") throw new Error("spawn fixture --api-key sk-abcdefgh12345 ENOENT");
      return name === "local" ? [{ name: "local__list", serverName: "local", description: "list", inputSchema: {} }] : [];
    });
    const authenticateServer = vi.spyOn(MCPManager.prototype, "authenticateServer");
    vi.spyOn(MCPManager.prototype, "getServerNames").mockImplementation(() => connected ? ["local"] : []);
    vi.spyOn(MCPManager.prototype, "getToolDefinitions").mockImplementation(() => (connected ? ["local"] : []).map(name => ({
      schema: { name: `${name}__list`, description: "list", inputSchema: {} }, mcpServerName: name, execute: async () => ({ output: "ok", isError: false }),
    })));
    const stdout = new EventEmitter() as NodeJS.WriteStream;
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
    let agent!: ReturnType<typeof useAgent>;
    const config = { model: "mock", mcpServers: { local: { command: "fixture" }, remote: { url: "https://mcp.example/mcp" }, secret: { command: "fixture", args: ["--api-key", "sk-abcdefgh12345"] }, description: "not a server" } } as unknown as AgavConfig;
    function App() { agent = useAgent(null, config); return null; }
    const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
    try {
      for (let i = 0; i < 100; i++) { await instance.waitUntilRenderFlush(); if (agent.mcpStartupWarnings.length === 2) break; }
      expect(agent.mcpStartupWarnings).toEqual(expect.arrayContaining(["MCP server local failed to start: spawn fixture ENOENT"]));
      expect(agent.toolRegistry.get("local__list")).toBeUndefined();

      await expect(agent.reconnectMCPServer("local")).rejects.toThrow("spawn fixture ENOENT");
      await expect(agent.reconnectMCPServer("missing")).rejects.toThrow('Unknown MCP server "missing". Configured servers: local, remote, secret');
      const secretFailure = await agent.reconnectMCPServer("secret").catch((error: Error) => error.message);
      expect(secretFailure).toBe("spawn fixture --api-key *** ENOENT");
      await expect(agent.reconnectMCPServer("description")).rejects.toThrow('Unknown MCP server "description"');

      connected = true;
      startServer.mockClear();
      expect(await agent.reconnectMCPServer("local")).toBe(1);
      for (let i = 0; i < 20; i++) await instance.waitUntilRenderFlush();
      expect(startServer).toHaveBeenCalledExactlyOnceWith("local", { command: "fixture" });
      expect(authenticateServer).not.toHaveBeenCalled();
      expect(agent.toolRegistry.get("local__list")).toBeDefined();
      expect(agent.mcpServers).toEqual(["local"]);
      expect(agent.mcpStartupWarnings).toEqual(["MCP server secret failed to start: spawn fixture --api-key *** ENOENT"]);
    } finally { instance.unmount(); }
  });
});
