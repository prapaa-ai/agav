/**
 * CLI handlers for skill management commands (`agav skills <command>`)
 */

import { loadAllSkills } from "../skills/loader.js";
import { installFromUrl, installFromPath, removeSkill, clearSkills } from "../skills/marketplace.js";
import { setSkillEnabled } from "../skills/skill-registry.js";
import { slugify } from "../skills/skill-utils.js";

const SKILL_ORIGINS = ["bundled", "global", "project"] as const;
type SkillOrigin = (typeof SKILL_ORIGINS)[number];

/**
 * List all skills grouped by origin, marking disabled ones. With an origin,
 * list only that group (enabled and disabled entries alike). With `json`,
 * print one array of `{ slug, origin, enabled }` instead (`[]` when empty).
 */
async function listSkills(args: string[] = [], origin?: SkillOrigin, json = false): Promise<number> {
  if (args.length > 0) {
    console.error(`\nError: Unexpected argument '${args[0]}'\n`);
    return 1;
  }
  const skills = await loadAllSkills();

  if (json) {
    const rows = skills
      .filter((s) => origin === undefined || s.origin === origin)
      .map((s) => ({ slug: s.slug, origin: s.origin, enabled: !s.disabled }));
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }

  if (skills.length === 0) {
    console.log("\nNo skills installed.\n");
    return 0;
  }

  const groups: Array<[string, typeof skills]> = [
    ["Bundled", skills.filter((s) => s.origin === "bundled")],
    ["Global", skills.filter((s) => s.origin === "global")],
    ["Project", skills.filter((s) => s.origin === "project")],
  ];

  if (origin !== undefined) {
    const [label, group] = groups.find(([name]) => name.toLowerCase() === origin)!;
    if (group.length === 0) {
      console.log(`\nNo ${origin} skills installed.\n`);
      return 0;
    }
    console.log(`\nInstalled skills (${origin}):\n`);
    groups.splice(0, groups.length, [label, group]);
  } else {
    console.log("\nInstalled skills:\n");
  }

  for (const [label, group] of groups) {
    if (group.length === 0) continue;
    console.log(`${label}:`);
    for (const s of group) {
      const status = s.disabled ? "[disabled]" : "[enabled]";
      console.log(`  • ${s.slug} ${status}`);
      console.log(`    ${s.description}`);
    }
    console.log();
  }

  return 0;
}

/**
 * Install a skill from a URL or local path.
 */
async function installSkillCommand(args: string[]): Promise<number> {
  if (args.length === 0) {
    console.error("\nError: No source URL or path provided.\n");
    console.error("Usage: agav skills add <url|path>\n");
    return 1;
  }

  const source = args.join(" ");
  console.log(`\nInstalling skill from ${source}...\n`);

  const result = source.startsWith("http")
    ? await installFromUrl(source)
    : await installFromPath(source);

  if ("error" in result) {
    console.error(`Error: ${result.error}\n`);
    return 1;
  }

  if ("names" in result) {
    console.log(`✓ Installed ${result.names.length} skills: ${result.names.join(", ")}`);
    if (result.failed.length > 0) {
      console.error(`  ⚠ Failed (${result.failed.length}): ${result.failed.join(", ")}`);
    }
  } else {
    console.log(`✓ Installed skill: ${result.name}`);
  }
  for (const w of result.warnings) console.error(`  ⚠ ${w}`);
  console.log("  Restart Agav to activate.\n");
  return 0;
}

/**
 * Remove an installed global skill.
 */
async function removeSkillCommand(args: string[]): Promise<number> {
  if (args.length === 0) {
    console.error("\nError: No skill name provided.\n");
    console.error("Usage: agav skills remove <name>\n");
    return 1;
  }

  const name = args.join(" ");
  // Bundled skills can't be removed (they live in the binary); project skills
  // belong to the repo. Direct the user to `disable` rather than reporting a
  // false success or a bare "not found".
  const slug = slugify(name);
  const skill = (await loadAllSkills()).find((s) => s.slug === slug || s.name === name);
  if (skill && skill.origin === "bundled") {
    console.error(`\nError: "${skill.name}" is a bundled skill and can't be removed.`);
    console.error(`Use 'agav skills disable ${skill.slug}' to turn it off instead.\n`);
    return 1;
  }
  if (skill && skill.origin === "project") {
    console.error(`\nError: "${skill.name}" is a project skill.`);
    console.error(`Delete it from .agav/skills/ in the repo, or use 'agav skills disable ${skill.slug}'.\n`);
    return 1;
  }

  const removed = await removeSkill(name);
  if (!removed) {
    console.error(`\nError: Skill "${name}" not found (only global skills can be removed).\n`);
    return 1;
  }
  console.log(`\n✓ Removed skill: ${name}. Restart Agav to apply.\n`);
  return 0;
}

/**
 * Remove all user-installed (global) skills.
 */
async function clearSkillsCommand(args: string[]): Promise<number> {
  if (args.length > 0) {
    console.error(`\nError: Unexpected argument '${args[0]}'\n`);
    return 1;
  }
  const removed = await clearSkills();
  if (removed.length === 0) {
    console.log("\nNo user-installed skills to remove.\n");
    return 0;
  }
  console.log(`\n✓ Removed ${removed.length} skill${removed.length === 1 ? "" : "s"}: ${removed.join(", ")}.`);
  console.log("  Bundled skills are unaffected. Restart Agav to apply.\n");
  return 0;
}

/**
 * Enable or disable a skill by name. Works on bundled skills, which cannot be
 * removed because they are compiled into the binary.
 */
async function setEnabledCommand(args: string[], enabled: boolean): Promise<number> {
  const verb = enabled ? "enable" : "disable";
  if (args.length === 0) {
    console.error(`\nError: No skill name provided.\n`);
    console.error(`Usage: agav skills ${verb} <name>\n`);
    return 1;
  }

  const name = args.join(" ");
  const slug = slugify(name);
  const skill = (await loadAllSkills()).find((s) => s.slug === slug || s.name === name);
  if (!skill) {
    console.error(`\nError: Skill "${name}" not found.\n`);
    return 1;
  }

  try {
    await setSkillEnabled(skill.slug, enabled);
    console.log(`\n✓ ${enabled ? "Enabled" : "Disabled"} skill: ${skill.name}. Restart Agav to apply.\n`);
    return 0;
  } catch (error) {
    console.error(`\nError: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * Print a skill's details, the same text `/skills info` shows. Disabled skills
 * are included; nothing is enabled or run.
 */
async function skillInfoCommand(args: string[]): Promise<number> {
  if (args.length === 0) {
    console.error(`\nError: No skill name provided.\n`);
    console.error(`Usage: agav skills info <name>\n`);
    return 1;
  }

  const name = args.join(" ");
  // commands.js pulls in the skill executor; only this action needs it.
  const { describeSkill } = await import("../skills/commands.js");
  const text = await describeSkill(name);
  if (!text) {
    console.error(`\nError: Skill "${name}" not found.\n`);
    return 1;
  }
  console.log(`\n${text}\n`);
  return 0;
}

/**
 * Main entry point for skill CLI commands.
 */
export async function runSkillsCommand(command: string | undefined, args: string[]): Promise<number> {
  // Skills commands do not accept flags before the option separator.
  const separatorIndex = args.indexOf("--");
  let optionArgs = separatorIndex < 0 ? args : args.slice(0, separatorIndex);
  const operands = separatorIndex < 0 ? [] : args.slice(separatorIndex + 1);

  // `list` takes --origin <bundled|global|project> and --json.
  let origin: SkillOrigin | undefined;
  let json = false;
  if (!command || command === "list") {
    const remaining: string[] = [];
    let seenOrigin = false;
    for (let i = 0; i < optionArgs.length; i++) {
      const arg = optionArgs[i]!;
      if (arg === "--json") {
        json = true;
        continue;
      }
      const inlineValue = arg.startsWith("--origin=") ? arg.slice("--origin=".length) : undefined;
      if (arg !== "--origin" && inlineValue === undefined) {
        remaining.push(arg);
        continue;
      }
      const value = inlineValue ?? optionArgs[++i];
      if (seenOrigin || value === undefined || !(SKILL_ORIGINS as readonly string[]).includes(value)) {
        console.error(`\nError: --origin requires one of: ${SKILL_ORIGINS.join(", ")}\n`);
        return 1;
      }
      seenOrigin = true;
      origin = value as SkillOrigin;
    }
    optionArgs = remaining;
  }
  if (separatorIndex >= 0 || origin !== undefined || json) {
    args = [...optionArgs, ...operands];
  }
  for (const arg of optionArgs) {
    if (arg.startsWith("-")) {
      console.error(`\nError: Unknown option '${arg}'\n`);
      return 1;
    }
  }

  if (!command || command === "list") {
    return await listSkills(args, origin, json);
  }

  switch (command) {
    case "add":
    case "install":
      return await installSkillCommand(args);
    case "remove":
    case "rm":
    case "uninstall":
      return await removeSkillCommand(args);
    case "clear":
      return await clearSkillsCommand(args);
    case "enable":
      return await setEnabledCommand(args, true);
    case "disable":
      return await setEnabledCommand(args, false);
    case "info":
      return await skillInfoCommand(args);
    default:
      console.error(`\nError: Unknown command '${command}'\n`);
      console.error("Available commands: list, add, remove, clear, enable, disable, info\n");
      return 1;
  }
}
