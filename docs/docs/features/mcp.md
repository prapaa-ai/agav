---
title: Model Context Protocol
description: Connect Agav to MCP tools, resources, and prompt templates
order: 4
---

# Model Context Protocol

Agav connects to MCP servers over two transport families: **stdio** (local subprocesses communicating through newline-delimited JSON-RPC over stdin/stdout) and **remote** (HTTP or SSE endpoints).

## Stdio servers

Add `mcpServers` to `~/.agav/config.json` or `./.agav/config.json`:

```json
{
  "mcpServers": {
    "everything": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-everything"],
      "env": {
        "LOG_LEVEL": "warn"
      }
    }
  }
}
```

Each server supports a command, optional argument list, and optional environment overrides. Install the runner (such as Node.js/npm for `npx`) and put it on the `PATH` used to launch Agav. Stdio servers run outside the shell sandbox and inherit Agav’s launch environment, with configured `env` values applied on top. Review project configs before starting Agav in unfamiliar checkouts. Restart Agav after changing server configuration.

> **Windows:** `~/.agav/` resolves to `%USERPROFILE%\.agav\`. Agav uses `cmd.exe` for `.cmd` shim compatibility, regardless of your interactive shell. Keep `command` and `args` simple and separate; shell metacharacters and literal double quotes in either are rejected. On macOS and Linux arguments are passed directly, without a shell. See [MCP command validation](/reference/security#mcp-command-validation).

## Remote servers (HTTP / SSE)

Remote servers connect to an MCP endpoint over the network instead of spawning a local process. Two transport modes are supported:

- **Streamable HTTP** – the current MCP spec transport. Uses a single HTTP endpoint for both requests and server-initiated messages.
- **Legacy SSE** – the older Server-Sent Events transport. Uses one SSE connection for server-to-client messages and a separate HTTP POST endpoint for client-to-server messages.

When `transport` is omitted, Agav auto-detects: it tries Streamable HTTP first and falls back to Legacy SSE if the server does not support it.

### Basic configuration

```json
{
  "mcpServers": {
    "my-remote-server": {
      "type": "remote",
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer sk-xxx"
      }
    }
  }
}
```

`type: "remote"` is optional when `url` is present — Agav infers the server type automatically.

### Explicit transport selection

If you know which transport the server speaks, pin it with `transport`:

```json
{
  "mcpServers": {
    "legacy-server": {
      "url": "https://mcp.example.com/sse",
      "transport": "sse",
      "headers": {
        "Authorization": "Bearer sk-xxx"
      }
    }
  }
}
```

### Remote server config fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `url` | string | yes | HTTP/SSE endpoint URL |
| `type` | `"remote"` | no | Explicitly marks the server as remote; inferred when `url` is present |
| `transport` | `"http"` or `"sse"` | no | Force a specific transport; omit to auto-detect |
| `headers` | Record\<string, string\> | no | Extra headers sent with every request |

`headers` are sent with every request and can pass static authentication tokens. Put real tokens in global config, not in a committed project file. Explicit `Authorization` headers take precedence over OAuth. The `command`, `args`, and `env` fields are not used for remote servers.

## Limiting which tools are exposed

Some MCP servers expose large tool catalogs, but a project may only need a few of them. Every exposed tool's schema is sent to the model on each request, so trimming an oversized catalog reduces the per-request tool overhead.

Add an optional `tools` array to any server — stdio or remote — to expose only the listed tools. Names are written exactly as the server reports them (unprefixed, without the `servername__` prefix Agav adds internally):

```json
{
  "mcpServers": {
    "github": {
      "type": "remote",
      "url": "https://api.githubcopilot.com/mcp/",
      "tools": ["search_issues", "get_issue", "list_pull_requests"]
    }
  }
}
```

Omit `tools` (or set it to an empty array) to expose every tool the server provides — the default. Selection is applied per server and preserves the server's own tool ordering, including after a live `list_changed` refresh.

A configured name the server does not expose is reported on stderr and ignored, so a typo stays visible. If none of the configured names match, Agav warns and falls back to exposing all of that server's tools rather than silently disabling it. Restart Agav after changing the selection.

Narrowing the exposed set is a context-size optimization, not a security boundary: MCP tools still require user confirmation under Agav's normal permission rules.

## OAuth authentication

Agav discovers OAuth requirements when a remote MCP server returns a Bearer authentication challenge. Startup and tool requests never launch browser sign-in automatically. Cached tokens are reused or refreshed silently; servers needing sign-in are summarized in one startup warning. Run `/mcp` to view connected servers and those requiring authentication, then explicitly run `/mcp auth <name>` to open your browser, complete the PKCE authorization flow, and connect that server without restarting. Other configured servers connect independently.

For example, add Figma's remote server to `./.agav/config.json`:

```json
{
  "mcpServers": {
    "figma": {
      "url": "https://mcp.figma.com/mcp",
      "transport": "http"
    }
  }
}
```

**Figma remote access limitation:** Figma currently rejects Agav's dynamic client registration with `403 Forbidden` before browser sign-in. OAuth support alone does not bypass provider client restrictions. Remote access may require Figma to approve Agav; using another product's client identity is not a supported workaround. The remote configuration above shows the endpoint, but is not a verified working Agav/Figma integration.

If your account supports Figma's [desktop MCP server](https://developers.figma.com/docs/figma-mcp-server/local-server-installation/), enable it in the Figma desktop app and use its local endpoint instead:

```json
{
  "mcpServers": {
    "figma": {
      "url": "http://127.0.0.1:3845/mcp",
      "transport": "http"
    }
  }
}
```

The desktop server has different availability and capabilities from the remote server. Keep Figma running and restart Agav after changing configuration.

For servers that accept Agav's client registration, you can also sign in explicitly before starting Agav:

```bash
agav mcp auth my-remote-server
```

Standalone CLI sign-in does not require an LLM provider. Restart Agav after using `agav mcp auth <name>`. In an existing Agav session, `/mcp auth <name>` reconnects immediately; success feedback names the connected server and reports how many still require authentication. The startup warning updates as servers connect and disappears when none remain. Failed, denied, or canceled sign-in never reports success. If OAuth succeeds but MCP discovery fails, the error distinguishes those outcomes.

`/mcp` lists every server in your configuration with its state: connected (with its tool count), needs sign-in, still starting, not started (startup has not reached it yet, or it was stopped while starting), or failed to start, with the startup error shortened to one line. It reads what startup already found out and does not reconnect. Neither `/mcp` nor the startup warning shows a header, environment or URL credential value from your configuration, or a credential passed in `args` (a URL's user name, password or query values, or the value of an argument named like a token, key, secret or password).

Startup never launches a new browser login, whether interactive or not; it reuses cached credentials, refreshes tokens when possible, or reports the command needed to sign in. The sign-in timeout defaults to five minutes, separate from normal MCP request timeouts. Ctrl+C cancels standalone CLI sign-in; the normal interrupt/cancel shortcut cancels in-session sign-in. Duplicate sign-in requests for the same server are rejected while one is pending.

OAuth tokens and registered client credentials are encrypted using Agav's existing local encryption utility and stored in private, atomically replaced files under `~/.agav/mcp-auth/`, not in project configuration. This is local encryption, not an operating-system keychain. Cache entries are isolated by server name, URL, authentication settings, and configured headers. Treat this directory as sensitive. Expired tokens are refreshed automatically; revoked credentials may require sign-in again.

To remove a server's cached credentials:

```bash
agav mcp logout my-remote-server
```

Restart running Agav sessions after standalone CLI logout. In an existing session, run `/mcp logout <name>` instead: it immediately disconnects that server, removes its tools/resources/prompt commands, cancels any pending sign-in, and deletes its cached OAuth credentials without restarting. Other servers stay connected. Run `/mcp auth <name>` to sign in again.

Logout removes local credentials; it does not revoke grants at the provider. Servers with an explicit `Authorization` header or `oauth: false` cannot use in-session OAuth logout: remove their configured credentials instead. Stdio servers do not support OAuth logout.

If a server failed at startup, crashed, or became available after Agav started (for example, a missing binary was installed or a local server was started), run `/mcp reconnect <name>`. `/mcp` lists servers that failed to start. It stops the server if it is running, starts it again from the configuration Agav started with, and reports how many tools it provides or the error. Restart Agav after editing `mcpServers`. Later turns use the updated tool list. Unknown names are rejected with the list of configured servers. If a turn is running, the command is queued and runs when the turn finishes. Reconnecting is not available while attached to a background session. Reconnecting never opens a browser: servers that need sign-in still require `/mcp auth <name>`.

Optional remote-server configuration:

| Field | Description |
| --- | --- |
| `oauth: false` | Disable automatic OAuth for this server. |
| `oauth.clientId` | Use a pre-registered public client ID instead of dynamic registration. |
| `oauth.issuer` | Use and validate a specific authorization-server issuer. |
| `oauth.scopes` | Array of requested scopes. |
| `oauth.callbackPort` | Fixed loopback callback port; omitted or zero allocates and remembers a port. |
| `oauth.timeoutSeconds` | Positive sign-in timeout; defaults to 300. |

OAuth endpoints must use HTTPS, except for loopback development servers. Redirects and cross-origin MCP POST endpoints are rejected to avoid leaking credentials. Servers must support dynamic registration or a configured public client ID. Agav supports the authorization-code flow, not device-code or client-credentials grants.

See [Figma's remote MCP setup](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/) for Figma account and access requirements.

## Exposed capabilities

- **Tools** are registered in the main tool pool with their server name prefixed to the tool name and shown in the description. Agav follows the server's tool-list pages (up to 100), so tools on later pages are discovered too; if a later page fails, that server fails to start rather than exposing a partial catalog. MCP tools are not in the built-in safe list, so they **require user confirmation** before each call unless you are in `auto-accept` mode or the tool is explicitly allowed via `--permission`.
- **Resources** are summarized in model context and read on demand through `mcp_read_resource`.
- **Prompts** become slash commands. Agav requests the rendered prompt from the owning server and submits its messages to the conversation. Arguments are whitespace-separated values, assigned in the order the server declares them. The command's argument hint shows required arguments as `<name>` and optional ones as `[name]`; if a required argument is missing, Agav prints `Missing required argument: <name>` with the usage and does not call the server.

If one server fails to start, Agav continues without it. Run `/mcp` to see every configured server and its state, or `/debug` for discovered resource and prompt counts. Completed MCP tool results in the interactive UI identify the server.

To see which servers are configured without connecting to any of them, run `agav mcp list`. It prints each server name in name order with `local` or `remote`, or `No MCP servers configured.`, and never starts a subprocess, opens a connection or begins OAuth. It does not print URLs, commands, environment values or headers.

For scripts, `agav mcp list --json` prints the same servers in the same order as one JSON array of `{"name": ..., "kind": "local" | "remote"}` objects, or `[]` when none are configured.

## Live refresh

When a connected server sends `notifications/tools/list_changed`, `notifications/resources/list_changed`, or `notifications/prompts/list_changed`, Agav re-fetches the corresponding catalog from that server and updates the session immediately — no restart needed. This only applies to changes the server advertises at runtime; edits to `config.json` itself still require a restart.

## Related

- [Research GitHub with an MCP Server](/guides/mcp) — practical walkthrough using the GitHub MCP server

