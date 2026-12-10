import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ auth: vi.fn(), disconnect: vi.fn(), config: vi.fn() }));
vi.mock("../mcp/oauth.js", () => ({ MCPOAuth: class { auth = mocks.auth; disconnect = mocks.disconnect; } }));
vi.mock("../config/config.js", async original => ({ ...await original<typeof import("../config/config.js")>(), loadConfig: mocks.config }));
import { runMCPCommand } from "../cli/mcp-cli.js";
import { parseArgs, main } from "../main.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config.mockResolvedValue({ mcpServers: { figma: { url: "https://mcp.figma.com/mcp" }, local: { command: "node" } } });
  mocks.auth.mockResolvedValue(undefined); mocks.disconnect.mockResolvedValue(undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("MCP authentication CLI", () => {
  it("parses commands without treating MCP as a prompt", () => {
    expect(parseArgs(["mcp", "auth", "figma"])).toMatchObject({ mcp: true, mcpCommand: "auth", _: ["auth", "figma"] });
  });
  it.each(["auth", "logout"])("dispatches %s without an LLM provider", async command => {
    const argv = process.argv;
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    process.argv = [process.execPath, "agav", "mcp", command, "figma"];
    try { await main(); } finally { process.argv = argv; }
    expect(process.exit).toHaveBeenCalledWith(0);
    expect(command === "auth" ? mocks.auth : mocks.disconnect).toHaveBeenCalledOnce();
  });
  it("authenticates and removes its signal handlers", async () => {
    const count = process.listenerCount("SIGINT");
    expect(await runMCPCommand("auth", ["figma"])).toBe(0);
    expect(mocks.auth).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(process.listenerCount("SIGINT")).toBe(count);
    expect(console.log).toHaveBeenCalledWith('Authenticated MCP server "figma". Restart Agav to connect.');
  });
  it("cancels sign-in on Ctrl+C", async () => {
    mocks.auth.mockImplementation(async (signal: AbortSignal) => {
      process.emit("SIGINT"); signal.throwIfAborted();
    });
    expect(await runMCPCommand("auth", ["figma"])).toBe(1);
    expect(console.error).toHaveBeenCalledWith("MCP OAuth login cancelled.");
    expect(console.log).not.toHaveBeenCalled();
  });
  it.each([["auth", []], ["logout", ["figma", "extra"]], ["bad", ["figma"]], ["auth", ["unknown"]], ["auth", ["local"]]])("rejects invalid command %s %j", async (command, args) => {
    expect(await runMCPCommand(command as string, args as string[])).toBe(1);
    expect(mocks.auth).not.toHaveBeenCalled(); expect(mocks.disconnect).not.toHaveBeenCalled();
  });
  it.each(["denied", "timed out", "registration denied"])("does not print success on %s", async reason => {
    mocks.auth.mockRejectedValueOnce(new Error(reason));
    expect(await runMCPCommand("auth", ["figma"])).toBe(1);
    expect(console.error).toHaveBeenCalledWith(reason);
    expect(console.log).not.toHaveBeenCalled();
  });
  it("supports an explicit argument boundary", async () => {
    expect(await runMCPCommand("auth", ["--", "figma"])).toBe(0);
  });
});

describe("MCP list CLI", () => {
  it("lists configured servers by name with their kind and nothing else", async () => {
    mocks.config.mockResolvedValue({ mcpServers: {
      zeta: { command: "node", args: ["srv.js"], env: { TOKEN: "secret-value" } },
      figma: { url: "https://mcp.figma.com/mcp" },
      alpha: { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "Bearer xyz" } },
    } });
    expect(await runMCPCommand("list", [])).toBe(0);
    const lines = vi.mocked(console.log).mock.calls.map(call => String(call[0]));
    expect(lines).toEqual(["alpha  remote", "figma  remote", "zeta   local"]);
    expect(lines.join("\n")).not.toMatch(/example\.test|figma\.com|srv\.js|secret-value|Bearer/);
    expect(mocks.auth).not.toHaveBeenCalled(); expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(mocks.config).toHaveBeenCalledWith({ writeTemplate: false });
  });
  it.each([{}, { mcpServers: {} }])("says so when no server is configured (%j)", async config => {
    mocks.config.mockResolvedValue(config);
    expect(await runMCPCommand("list", ["--"])).toBe(0);
    expect(console.log).toHaveBeenCalledWith("No MCP servers configured.");
  });
  it("escapes control characters in server names", async () => {
    mocks.config.mockResolvedValue({ mcpServers: { "a\u001b[2Jb\nc": { command: "node" } } });
    expect(await runMCPCommand("list", [])).toBe(0);
    expect(console.log).toHaveBeenCalledWith("a\\x1b[2Jb\\x0ac  local");
  });
  it("rejects arguments", async () => {
    expect(await runMCPCommand("list", ["figma"])).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
  });
  it("prints names and kinds as a JSON array with --json, in the text listing's order", async () => {
    mocks.config.mockResolvedValue({ mcpServers: {
      zeta: { command: "node", args: ["srv.js"], env: { TOKEN: "secret-value" } },
      figma: { url: "https://mcp.figma.com/mcp" },
      alpha: { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "Bearer xyz" } },
    } });
    expect(await runMCPCommand("list", ["--json"])).toBe(0);
    expect(console.log).toHaveBeenCalledOnce();
    const output = String(vi.mocked(console.log).mock.calls[0]![0]);
    expect(JSON.parse(output)).toEqual([
      { name: "alpha", kind: "remote" },
      { name: "figma", kind: "remote" },
      { name: "zeta", kind: "local" },
    ]);
    expect(output).not.toMatch(/example\.test|figma\.com|srv\.js|secret-value|Bearer/);
    expect(mocks.auth).not.toHaveBeenCalled(); expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(mocks.config).toHaveBeenCalledWith({ writeTemplate: false });
  });
  it.each([{}, { mcpServers: {} }])("prints [] with --json when no server is configured (%j)", async config => {
    mocks.config.mockResolvedValue(config);
    expect(await runMCPCommand("list", ["--json"])).toBe(0);
    expect(vi.mocked(console.log).mock.calls).toEqual([["[]"]]);
  });
  it("keeps control characters in --json names escaped", async () => {
    mocks.config.mockResolvedValue({ mcpServers: { "a\u001b[2Jb\u009bc": { command: "node" } } });
    expect(await runMCPCommand("list", ["--json"])).toBe(0);
    const output = String(vi.mocked(console.log).mock.calls[0]![0]);
    expect(output).toContain('"name": "a\\u001b[2Jb\\u009bc"');
    expect(JSON.parse(output)).toEqual([{ name: "a\u001b[2Jb\u009bc", kind: "local" }]);
  });
  it.each([["--json", "figma"], ["--jsn"], ["figma", "--json"]])("rejects other arguments with or without --json %j", async (...args) => {
    expect(await runMCPCommand("list", args)).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
  });
  it("dispatches without an LLM provider", async () => {
    const argv = process.argv;
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    process.argv = [process.execPath, "agav", "mcp", "list"];
    try { await main(); } finally { process.argv = argv; }
    expect(process.exit).toHaveBeenCalledWith(0);
    expect(console.log).toHaveBeenCalledWith("figma  remote");
  });
  it("passes --json through from the command line", async () => {
    const argv = process.argv;
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    process.argv = [process.execPath, "agav", "mcp", "list", "--json"];
    try { await main(); } finally { process.argv = argv; }
    expect(process.exit).toHaveBeenCalledWith(0);
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0]))).toEqual([
      { name: "figma", kind: "remote" },
      { name: "local", kind: "local" },
    ]);
  });
});
