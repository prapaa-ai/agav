import { EventEmitter } from "node:events";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import { useAgent } from "../hooks/use-agent.js";
import { MCPClient } from "../mcp/client.js";
import { MCPManager, describeStartupFailure } from "../mcp/manager.js";
import { MCPAuthenticationRequiredError } from "../mcp/oauth.js";
import { CommandRegistry } from "../commands/registry.js";
import type { AgavConfig } from "../config/config.js";
import type { CommandContext } from "../commands/types.js";
vi.mock("../plugins/loader.js", () => ({ loadPlugins: async () => ({ tools: [], failures: [] }) }));
vi.mock("../skills/loader.js", () => ({ loadSkills: async () => [], getCachedSkills: () => [] }));
vi.mock("../skills/improvement.js", () => ({ maybeRunBackgroundImprovement: async () => {} }));
vi.mock("../agent/planner.js", () => ({ setPlanScope: vi.fn(), ensurePlanFile: async () => {}, clearPlan: async () => {}, loadPlan: async () => null, prunePlans: async () => {}, isPlanActive: () => false }));

afterEach(() => vi.restoreAllMocks());

function tools(count: number) {
  return Array.from({ length: count }, (_, i) => ({ name: `tool-${i}`, serverName: "x", description: "", inputSchema: {} }));
}

describe("MCP server status", () => {
  it("reports connected, sign-in and failed servers from what startup found, without reconnecting", async () => {
    const start = vi.spyOn(MCPClient.prototype, "start").mockImplementation(async function (this: MCPClient) {
      const name = this.serverName;
      if (name === "linear") throw new MCPAuthenticationRequiredError("requires login");
      if (name === "broken") throw new Error("spawn missing-binary ENOENT");
    });
    vi.spyOn(MCPClient.prototype, "getTools").mockReturnValue(tools(3));
    vi.spyOn(MCPClient.prototype, "stop").mockImplementation(() => {});
    const manager = new MCPManager();
    await manager.startServer("github", { command: "fixture" });
    await manager.startServer("linear", { url: "https://mcp.example/mcp" }).catch(() => {});
    await manager.startServer("broken", { command: "missing-binary" }).catch(() => {});
    expect(start).toHaveBeenCalledTimes(3);

    expect(manager.getServerStatus("github")).toEqual({ name: "github", state: "connected", toolCount: 3 });
    expect(manager.getServerStatus("linear")).toEqual({ name: "linear", state: "authentication-required" });
    expect(manager.getServerStatus("broken")).toEqual({ name: "broken", state: "failed", error: "spawn missing-binary ENOENT" });
    expect(start).toHaveBeenCalledTimes(3);
    manager.stopAll();
  });

  it("reports a server whose startup has not finished, and drops a failure once the server connects", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(MCPClient.prototype, "start")
      .mockRejectedValueOnce(new Error("first try failed"))
      .mockImplementationOnce(() => gate);
    vi.spyOn(MCPClient.prototype, "getTools").mockReturnValue([]);
    vi.spyOn(MCPClient.prototype, "stop").mockImplementation(() => {});
    const manager = new MCPManager();
    await manager.startServer("slow", { command: "fixture" }).catch(() => {});
    expect(manager.getServerStatus("slow")).toMatchObject({ state: "failed", error: "first try failed" });
    const retry = manager.startServer("slow", { command: "fixture" });
    expect(manager.getServerStatus("slow")).toEqual({ name: "slow", state: "starting" });
    release();
    await retry;
    expect(manager.getServerStatus("slow")).toEqual({ name: "slow", state: "connected", toolCount: 0 });
    manager.stopAll();
  });

  it("does not report a server that was stopped during startup as failed", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(MCPClient.prototype, "start").mockImplementation(() => gate);
    vi.spyOn(MCPClient.prototype, "stop").mockImplementation(() => {});
    const manager = new MCPManager();
    const starting = manager.startServer("pending", { command: "fixture" });
    manager.stopAll();
    release();
    await starting.catch(() => {});
    expect(manager.getServerStatus("pending")).toEqual({ name: "pending", state: "not-started" });
  });

  it("reports a configured server that startup has not reached as not started, not failed", () => {
    expect(new MCPManager().getServerStatus("later")).toEqual({ name: "later", state: "not-started" });
  });
});

describe("describeStartupFailure", () => {
  it("never shows a header, environment or URL credential value from the configuration", () => {
    const error = new Error("POST https://user:hunter22@mcp.example/mcp?token=abc12345 failed: 401 Bearer sk-live-9999 with API_KEY=envsecret1");
    const text = describeStartupFailure(error, {
      url: "https://user:hunter22@mcp.example/mcp?token=abc12345",
      headers: { Authorization: "Bearer sk-live-9999" },
      env: { API_KEY: "envsecret1" },
    });
    for (const secret of ["hunter22", "abc12345", "sk-live-9999", "envsecret1"]) expect(text).not.toContain(secret);
    expect(text).toContain("failed: 401");
  });

  it("never shows a credential passed in args", () => {
    const cases: Array<{ args: string[]; secrets: string[] }> = [
      // A connection string with a URL-encoded password, in both the encoded and decoded form.
      { args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://admin:s3cr%40t@db.internal/app"], secrets: ["s3cr%40t", "s3cr@t"] },
      { args: ["--api-key", "sk-live-abc!def123"], secrets: ["sk-live-abc!def123"] },
      { args: ["--access-token=sk-abcdefgh12345"], secrets: ["sk-abcdefgh12345"] },
      { args: ["run", "-e", "GITHUB_TOKEN=ghp_examplevalue", "image"], secrets: ["ghp_examplevalue"] },
      { args: ["serve", "https://mcp.example/sse?apikey=querysecret9"], secrets: ["querysecret9"] },
    ];
    for (const { args, secrets } of cases) {
      const text = describeStartupFailure(new Error(`MCP server argument contains unsafe characters: ${args.join(" ")} (${secrets.join(", ")})`), { command: "server", args });
      for (const secret of secrets) expect(text, args.join(" ")).not.toContain(secret);
      expect(text).toContain("***");
    }
  });

  it("leaves ordinary arguments alone", () => {
    const args = ["-y", "@modelcontextprotocol/server-filesystem", "/home/dev/project"];
    expect(describeStartupFailure(new Error("server-filesystem cannot read /home/dev/project"), { command: "npx", args }))
      .toBe("server-filesystem cannot read /home/dev/project");
  });

  it("keeps a multi-line, long error to one short line", () => {
    const text = describeStartupFailure(new Error(`first line\n  second line\n${"x".repeat(500)}`), { command: "fixture" });
    expect(text).not.toContain("\n");
    expect(text.startsWith("first line second line")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(160);
  });

  it("does not hide short values that would mangle ordinary words", () => {
    expect(describeStartupFailure(new Error("spawn fixture ENOENT"), { command: "fixture", env: { A: "n", B: "" } })).toBe("spawn fixture ENOENT");
  });
});

describe("/mcp listing", () => {
  const registry = new CommandRegistry();
  const hint = "Run /mcp auth <name> to sign in. Only this explicit action opens your browser.";

  it("lists every configured server with its state", async () => {
    const context = {
      getDebugState: () => ({ mcpServers: ["github"] }),
      getMCPAuthenticationRequired: () => ["linear"],
      getMCPServerStatuses: () => [
        { name: "github", state: "connected", toolCount: 12 },
        { name: "one", state: "connected", toolCount: 1 },
        { name: "linear", state: "authentication-required" },
        { name: "broken", state: "failed", error: "spawn missing-binary ENOENT" },
        { name: "slow", state: "starting" },
        { name: "later", state: "not-started" },
      ],
    } as unknown as CommandContext;
    expect(await registry.execute("/mcp", context)).toEqual({ type: "message", text: [
      "MCP servers (6):",
      "  github: connected, 12 tools",
      "  one: connected, 1 tool",
      "  linear: needs sign-in (/mcp auth linear)",
      "  broken: failed to start: spawn missing-binary ENOENT",
      "  slow: starting",
      "  later: not started",
      "Run /mcp reconnect <name> to retry.",
      hint,
    ].join("\n") });
    expect(await registry.execute("/mcp list", context)).toEqual(await registry.execute("/mcp", context));
  });

  it("lists only the selected server's allowlist names and first description lines", async () => {
    const context = {
      getMCPServerStatuses: () => [{ name: "a__b", state: "connected", toolCount: 2 }],
      getMCPTools: () => [
        { serverName: "a", name: "a__b__other", description: "wrong server" },
        { serverName: "a__b", name: "a__b__find__id", description: "Look up an id\r\nlong detail" },
        { serverName: "a__b", name: "a__b__list", description: "" },
      ],
    } as unknown as CommandContext;
    expect(await registry.execute("/mcp tools a__b", context)).toEqual({
      type: "message", text: "Tools for a__b (2):\n  find__id — Look up an id\n  list",
    });
  });

  it("explains unavailable catalogs without starting a server", async () => {
    const getMCPTools = vi.fn(() => []);
    const context = {
      getMCPServerStatuses: () => [
        { name: "empty", state: "connected", toolCount: 0 },
        { name: "linear", state: "authentication-required" },
        { name: "offline", state: "not-started" },
      ],
      getMCPTools,
    } as unknown as CommandContext;
    const message = async (name: string) => (await registry.execute(`/mcp tools ${name}`, context) as { text: string }).text;
    expect(await message("unknown")).toContain("Unknown MCP server");
    expect(await message("linear")).toContain("/mcp auth linear");
    expect(await message("offline")).toContain("not connected");
    expect(getMCPTools).not.toHaveBeenCalled();
    expect(await message("empty")).toContain("no tools");
  });

  it("says when no server is configured", async () => {
    const context = { getDebugState: () => ({ mcpServers: [] }), getMCPServerStatuses: () => [] } as unknown as CommandContext;
    expect(await registry.execute("/mcp", context)).toEqual({ type: "message", text: "No MCP servers are configured." });
  });
});

describe("MCP status in the live hook", () => {
  it("lists the configured servers by state, and leaves out the entries that are not servers", async () => {
    vi.spyOn(MCPClient.prototype, "start").mockImplementation(async function (this: MCPClient) {
      if (this.serverName === "linear") throw new MCPAuthenticationRequiredError("requires login");
      if (this.serverName === "broken") throw new Error("spawn missing-binary ENOENT");
      if (this.serverName === "leaky") throw new Error("rejected API_KEY=envsecret1 and --token tok_secret_42");
    });
    vi.spyOn(MCPClient.prototype, "getTools").mockReturnValue(tools(2));
    vi.spyOn(MCPClient.prototype, "stop").mockImplementation(() => {});
    const stdout = new EventEmitter() as NodeJS.WriteStream;
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 24, write: () => true });
    const stdin = new EventEmitter() as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, resume: () => stdin, pause: () => stdin, read: () => null });
    const config = { model: "mock", mcpServers: {
      description: "not a server",
      github: { command: "fixture" },
      linear: { url: "https://mcp.example/mcp" },
      broken: { command: "missing-binary" },
      leaky: { command: "fixture", args: ["--token", "tok_secret_42"], env: { API_KEY: "envsecret1" } },
    } } as unknown as AgavConfig;
    let agent!: ReturnType<typeof useAgent>;
    function App() { agent = useAgent(null, config); return null; }
    const instance = render(createElement(App), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
    try {
      for (let i = 0; i < 100; i++) {
        await instance.waitUntilRenderFlush();
        if (agent.mcpStartupWarnings.length === 2 && agent.mcpAuthWarning) break;
      }
      expect(agent.getMCPServerStatuses()).toEqual([
        { name: "github", state: "connected", toolCount: 2 },
        { name: "linear", state: "authentication-required" },
        { name: "broken", state: "failed", error: "spawn missing-binary ENOENT" },
        { name: "leaky", state: "failed", error: "rejected API_KEY=*** and --token ***" },
      ]);
      // The startup warning hides the same configured secrets as /mcp.
      expect(agent.mcpStartupWarnings).toEqual(expect.arrayContaining([
        "MCP server broken failed to start: spawn missing-binary ENOENT",
        "MCP server leaky failed to start: rejected API_KEY=*** and --token ***",
      ]));
      expect(agent.mcpStartupWarnings.join("\n")).not.toMatch(/envsecret1|tok_secret_42/);
    } finally { instance.unmount(); }
  });
});
