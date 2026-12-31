/**
 * CLI handlers for agent management commands
 */

import { loadAgents } from "../agents/loader.js";
import { installAgent, uninstallAgent } from "../agents/installer.js";
import { setAgentEnabled, loadRegistry } from "../agents/agent-registry.js";

/**
 * List installed agents grouped by origin. With `--json`, print one array of
 * `{ name, origin, description, enabled, tools }` instead (`[]` when empty).
 */
async function listAgents(args: string[] = []): Promise<number> {
  const separatorIndex = args.indexOf("--");
  const optionArgs = separatorIndex < 0 ? args : args.slice(0, separatorIndex);
  const operands = separatorIndex < 0 ? [] : args.slice(separatorIndex + 1);
  const json = optionArgs.includes("--json");
  args = [...optionArgs.filter((arg) => arg !== "--json"), ...operands];
  if (args.length > 0) {
    console.error(`\nError: Unexpected argument '${args[0]}'\n`);
    return 1;
  }
  const agents = await loadAgents();

  // Group by origin
  const bundled = agents.filter((a) => a.origin === "bundled");
  const global = agents.filter((a) => a.origin === "global");
  const project = agents.filter((a) => a.origin === "project");

  if (json) {
    const rows = [...bundled, ...global, ...project].map((agent) => ({
      name: agent.alias || agent.manifest.name,
      origin: agent.origin,
      description: agent.manifest.description,
      enabled: agent.manifest.enabled !== false,
      tools: agent.tools.length,
    }));
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }

  if (agents.length === 0) {
    console.log("\nNo agents installed.\n");
    return 0;
  }

  console.log("\nInstalled agents:\n");

  if (bundled.length > 0) {
    console.log("Bundled:");
    for (const agent of bundled) {
      const status = agent.manifest.enabled === false ? "[disabled]" : "[enabled]";
      const name = agent.alias || agent.manifest.name;
      console.log(`  • ${name} ${status}`);
      console.log(`    ${agent.manifest.description}`);
      console.log(`    Tools: ${agent.tools.length}`);
    }
    console.log();
  }

  if (global.length > 0) {
    console.log("Global:");
    for (const agent of global) {
      const status = agent.manifest.enabled === false ? "[disabled]" : "[enabled]";
      const name = agent.alias || agent.manifest.name;
      console.log(`  • ${name} ${status}`);
      console.log(`    ${agent.manifest.description}`);
      console.log(`    Tools: ${agent.tools.length}`);
    }
    console.log();
  }

  if (project.length > 0) {
    console.log("Project:");
    for (const agent of project) {
      const status = agent.manifest.enabled === false ? "[disabled]" : "[enabled]";
      const name = agent.alias || agent.manifest.name;
      console.log(`  • ${name} ${status}`);
      console.log(`    ${agent.manifest.description}`);
      console.log(`    Tools: ${agent.tools.length}`);
    }
    console.log();
  }

  return 0;
}

/**
 * Install agent from URL or local path
 */
async function installAgentCommand(args: string[]): Promise<number> {
  let alias: string | undefined;
  let destination: "global" | "project" = "global";
  const positionals: string[] = [];

  // Parse flags
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    } else if (arg === "--alias") {
      if (!args[i + 1] || args[i + 1]!.startsWith("-")) {
        console.error("\nError: --alias requires a name argument\n");
        return 1;
      }
      alias = args[++i]!;
    } else if (arg === "--destination") {
      const dest = args[i + 1];
      if (dest !== "global" && dest !== "project") {
        console.error("\nError: --destination must be 'global' or 'project'\n");
        return 1;
      }
      destination = dest;
      i++;
    } else if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${arg}'\n`);
      return 1;
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length === 0) {
    console.error("\nError: No source URL or path provided.\n");
    console.error("Usage: agav agents install <url|path> [--alias name] [--destination global|project]\n");
    return 1;
  }

  const source = positionals.join(" ");

  console.log(`\nInstalling agent from ${source}...\n`);

  const result = await installAgent(source, { alias, destination });

  if (!result.success) {
    console.error(`Error: ${result.error}\n`);
    return 1;
  }

  const agentName = alias || result.agent?.manifest.name || "agent";
  console.log(`✓ Successfully installed agent: ${agentName}`);
  console.log(`  Description: ${result.agent?.manifest.description}`);
  console.log(`  Tools: ${result.agent?.tools.length}`);
  console.log(`  Origin: ${destination}`);
  if (result.warning) {
    console.error(`  ⚠ ${result.warning}`);
  }
  console.log();

  return 0;
}

/**
 * Uninstall agent
 */
async function removeAgentCommand(args: string[]): Promise<number> {
  let destination: "global" | "project" = "global";
  const positionals: string[] = [];

  // Parse flags
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    } else if (arg === "--destination") {
      const dest = args[i + 1];
      if (dest !== "global" && dest !== "project") {
        console.error("\nError: --destination must be 'global' or 'project'\n");
        return 1;
      }
      destination = dest;
      i++;
    } else if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${arg}'\n`);
      return 1;
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length === 0) {
    console.error("\nError: No agent name provided.\n");
    console.error("Usage: agav agents remove <name> [--destination global|project]\n");
    return 1;
  }

  const name = positionals.join(" ");

  console.log(`\nRemoving agent: ${name}...\n`);

  const result = await uninstallAgent(name, destination);

  if (!result.success) {
    console.error(`Error: ${result.error}\n`);
    return 1;
  }

  console.log(`✓ Successfully removed agent: ${name}\n`);
  return 0;
}

/**
 * Enable agent
 */
async function enableAgentCommand(args: string[]): Promise<number> {
  const separatorIndex = args.indexOf("--");
  const optionArgs = separatorIndex < 0 ? args : args.slice(0, separatorIndex);
  if (separatorIndex >= 0) {
    args = [...optionArgs, ...args.slice(separatorIndex + 1)];
  }
  for (const arg of optionArgs) {
    if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${arg}'\n`);
      return 1;
    }
  }

  if (args.length === 0) {
    console.error("\nError: No agent name provided.\n");
    console.error("Usage: agav agents enable <name>\n");
    return 1;
  }

  const name = args.join(" ");

  console.log(`\nEnabling agent: ${name}...\n`);

  try {
    await setAgentEnabled(name, true);
    console.log(`✓ Agent '${name}' enabled\n`);
    return 0;
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * Disable agent
 */
async function disableAgentCommand(args: string[]): Promise<number> {
  const separatorIndex = args.indexOf("--");
  const optionArgs = separatorIndex < 0 ? args : args.slice(0, separatorIndex);
  if (separatorIndex >= 0) {
    args = [...optionArgs, ...args.slice(separatorIndex + 1)];
  }
  for (const arg of optionArgs) {
    if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${arg}'\n`);
      return 1;
    }
  }

  if (args.length === 0) {
    console.error("\nError: No agent name provided.\n");
    console.error("Usage: agav agents disable <name>\n");
    return 1;
  }

  const name = args.join(" ");

  console.log(`\nDisabling agent: ${name}...\n`);

  try {
    await setAgentEnabled(name, false);
    console.log(`✓ Agent '${name}' disabled\n`);
    return 0;
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * Main entry point for agent CLI commands
 */
export async function runAgentsCommand(command: string | undefined, args: string[]): Promise<number> {
  if (!command || command === "list") {
    return await listAgents(args);
  }

  switch (command) {
    case "install":
      return await installAgentCommand(args);
    case "remove":
    case "uninstall":
      return await removeAgentCommand(args);
    case "enable":
      return await enableAgentCommand(args);
    case "disable":
      return await disableAgentCommand(args);
    default:
      console.error(`\nError: Unknown command '${command}'\n`);
      console.error("Available commands: list, install, remove, enable, disable\n");
      return 1;
  }
}
