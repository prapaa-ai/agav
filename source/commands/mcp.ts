import { stripVTControlCharacters } from "node:util";
import type { MCPServerStatus } from "../mcp/manager.js";
import { MCPAuthenticationRequiredError } from "../mcp/oauth.js";
import type { SlashCommand } from "./types.js";

function describeStatus(status: MCPServerStatus): string {
  switch (status.state) {
    case "connected":
      return `  ${status.name}: connected, ${status.toolCount} tool${status.toolCount === 1 ? "" : "s"}`;
    case "starting":
      return `  ${status.name}: starting`;
    case "authentication-required":
      return `  ${status.name}: needs sign-in (/mcp auth ${status.name})`;
    case "failed":
      return `  ${status.name}: failed to start: ${status.error}`;
    case "not-started":
      return `  ${status.name}: not started`;
  }
}

export const mcpCommand: SlashCommand = {
  name: "mcp",
  description: "View MCP connections, reconnect a server, or sign in or out of a server",
  argumentHint: "[list|tools|reconnect|auth|logout] [name]",
  argumentChoices: ["list", "tools", "reconnect", "auth", "logout"],
  usage: "Usage: /mcp [action]\n\n"
    + "  /mcp                   List configured MCP servers and their state\n"
    + "  /mcp list              Same as /mcp\n"
    + "  /mcp tools <name>      Show tool names and descriptions for a connected server\n"
    + "  /mcp reconnect <name>  Restart a server from the configuration Agav started with\n"
    + "  /mcp auth <name>       Sign in to a remote server in your browser\n"
    + "  /mcp logout <name>     Sign out of a remote server\n\n"
    + "Browser sign-in only starts when you run /mcp auth <name>.",
  async execute(args, context) {
    const input = args.trim();
    if (!input || input === "list") {
      const hint = "Run /mcp auth <name> to sign in. Only this explicit action opens your browser.";
      const statuses = context.getMCPServerStatuses?.();
      if (statuses) {
        if (!statuses.length) return { type: "message", text: "No MCP servers are configured." };
        return { type: "message", text: [
          `MCP servers (${statuses.length}):`,
          ...statuses.map(describeStatus),
          ...(statuses.some(status => status.state === "failed") ? ["Run /mcp reconnect <name> to retry."] : []),
          hint,
        ].join("\n") };
      }
      const connected = context.getDebugState().mcpServers;
      const pending = context.getMCPAuthenticationRequired?.() ?? [];
      return { type: "message", text: [
        `Connected MCP servers: ${connected.length ? connected.join(", ") : "none"}`,
        `Authentication required: ${pending.length ? pending.join(", ") : "none"}`,
        hint,
      ].join("\n") };
    }
    const tools = /^tools(?:\s+(.+))?$/.exec(input);
    if (tools) {
      const name = tools[1];
      if (!name) return { type: "message", text: "Usage: /mcp tools <name>" };
      const server = context.getMCPServerStatuses?.().find((status) => status.name === name);
      if (!server) return { type: "message", text: `Unknown MCP server "${name}". Run /mcp to list servers.` };
      if (server.state === "authentication-required") return { type: "message", text: describeStatus(server).trim() };
      if (server.state !== "connected") return { type: "message", text: `MCP server "${name}" is not connected.` };
      const catalog = (context.getMCPTools?.() ?? []).filter((tool) => tool.serverName === name);
      if (!catalog.length) return { type: "message", text: `MCP server "${name}" has no tools.` };
      const lines = catalog.map((tool) => {
        const localName = stripVTControlCharacters(tool.name.slice(name.length + 2)).replace(/[\r\n]/g, " ");
        const description = stripVTControlCharacters(tool.description).split(/\r?\n|\r/, 1)[0]!.trim();
        return description ? `  ${localName} — ${description}` : `  ${localName}`;
      });
      return { type: "message", text: [`Tools for ${name} (${lines.length}):`, ...lines].join("\n") };
    }
    const reconnect = /^reconnect\s+(.+)$/.exec(input);
    if (reconnect && context.reconnectMCPServer) {
      const name = reconnect[1]!;
      if (context.isLoading) return { type: "message", text: "Cannot reconnect an MCP server while a turn is running. Try again when the turn finishes." };
      if (context.isWorkerAttached?.()) return { type: "message", text: "Cannot reconnect an MCP server while attached to a background session: its MCP servers run in the background worker." };
      context.showStatus(`Reconnecting MCP server "${name}"...`);
      try {
        const count = await context.reconnectMCPServer(name);
        return { type: "message", text: `Reconnected MCP server "${name}" with ${count} tool${count === 1 ? "" : "s"}.` };
      } catch (error) {
        if (error instanceof MCPAuthenticationRequiredError) return { type: "message", text: `MCP server "${name}" requires sign-in. Run /mcp auth ${name} to sign in.` };
        return { type: "message", text: `MCP reconnect failed for "${name}": ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const logout = /^logout\s+(.+)$/.exec(input);
    if (logout && context.logoutMCPServer) {
      const name = logout[1]!;
      try {
        await context.logoutMCPServer(name);
        const remaining = context.getMCPAuthenticationRequired?.().length ?? 0;
        return { type: "message", text: `Logged out of MCP server "${name}" and removed cached OAuth credentials. ${remaining} MCP server${remaining === 1 ? " requires" : "s require"} authentication. Provider authorization grants are not revoked.` };
      } catch (error) {
        return { type: "message", text: `MCP logout failed for "${name}": ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    const match = /^auth\s+(.+)$/.exec(input);
    if (!match || !context.authenticateMCPServer) return { type: "message", text: "Usage: /mcp [list | tools <name> | reconnect <name> | auth <name> | logout <name>]" };
    const name = match[1]!;
    context.showStatus(`Signing in to MCP server "${name}"...`);
    try {
      await context.authenticateMCPServer(name);
      const remaining = context.getMCPAuthenticationRequired?.().length ?? 0;
      const pending = remaining > 0 ? ` ${remaining} MCP server${remaining === 1 ? " still requires" : "s still require"} authentication.` : "";
      return { type: "message", text: `Authenticated and connected MCP server "${name}".${pending}` };
    } catch (error) {
      return { type: "message", text: `MCP sign-in failed for "${name}": ${error instanceof Error ? error.message : String(error)}` };
    }
  },
};
