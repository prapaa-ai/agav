import type { SlashCommand, CommandResult, CommandContext } from "../commands/types.js";
import { openResourceManager } from "../commands/resource-manager.js";
import type { SkillDefinition } from "./types.js";
import { loadAllSkills } from "./loader.js";
import { executeSkill } from "./executor.js";
import { installFromUrl, installFromPath, removeSkill, clearSkills } from "./marketplace.js";
import { setSkillEnabled } from "./skill-registry.js";
import { slugify } from "./skill-utils.js";
import { getSkillTraces } from "./improvement.js";
import { agavHomePath } from "../utils/shell-hints.js";

/**
 * The `/skills info` details of the skill whose slug or name matches, disabled
 * skills included, or null when none does. Reads only; it never enables or
 * runs the skill. `agav skills info` prints the same text.
 */
export async function describeSkill(name: string): Promise<string | null> {
  const slug = slugify(name);
  const skill = (await loadAllSkills()).find((s) => s.slug === slug || s.name === name);
  if (!skill) return null;
  const traces = await getSkillTraces(skill.name);
  const totalTokens = traces.reduce((sum, t) => sum + t.tokensUsed, 0);
  const avgTokens = traces.length > 0 ? Math.round(totalTokens / traces.length) : 0;
  const successRate = traces.length > 0
    ? Math.round(traces.filter((t) => t.success !== false).length / traces.length * 100)
    : 0;
  const fm = skill.frontmatter;
  const lines = [
    `Name: ${skill.name}`,
    `Description: ${skill.description}`,
    `Status: ${skill.disabled ? "disabled" : "enabled"}`,
    `Version: ${fm.version ?? "unversioned"}`,
    `Invocation: ${fm.invocation ?? "both"}`,
    `Origin: ${skill.origin}${skill.overriddenOrigin ? ` (overrides ${skill.overriddenOrigin})` : ""}`,
    `Tags: ${fm.tags?.join(", ") ?? "none"}`,
    `Allowed tools: ${fm["allowed-tools"]?.join(", ") ?? "all"}`,
    `Disallowed tools: ${fm["disallowed-tools"]?.join(", ") ?? "none"}`,
  ];
  // Spec fields, shown only when the author set them — most skills do not.
  if (fm.license) lines.push(`License: ${fm.license}`);
  if (fm.compatibility) lines.push(`Compatibility: ${fm.compatibility}`);
  if (fm.metadata) {
    const extra = Object.entries(fm.metadata).map(([k, v]) => `${k}=${v}`);
    if (extra.length > 0) lines.push(`Metadata: ${extra.join(", ")}`);
  }
  lines.push(
    // With no recorded runs there is no success rate: "0% success" would read as runs that all failed.
    traces.length === 0
      ? "Usage: No recorded runs"
      : `Usage: ${traces.length} runs · ${avgTokens} avg tokens · ${successRate}% success`,
    `Path: ${skill.filePath}`,
  );
  return lines.join("\n");
}

export function createSkillSlashCommand(skill: SkillDefinition): SlashCommand {
  return {
    name: skill.slug,
    description: skill.description,
    async execute(args: string, context: CommandContext): Promise<CommandResult> {
      if (skill.frontmatter.invocation === "user") {
        if (!context.provider) {
          return { type: "message", text: "No provider configured." };
        }
        context.setRunningSkill(skill.name);
        try {
          const result = await executeSkill(skill, args.trim(), {
            provider: context.provider,
            parentRegistry: context.toolRegistry,
            model: context.config.model,
            systemPrompt: context.config.systemPrompt ?? "",
            permissionMode: context.config.permissionMode,
            effort: context.config.effort,
            optimizationPolicy: context.optimization?.active,
            iterationsBudget: { remaining: context.config.maxIterations, total: context.config.maxIterations },
            providerIdleTimeout: context.config.providerIdleTimeout,
            policy: {
              provider: context.config.provider,
              orgPermissionFloor: context.config.orgPermissionFloor,
              orgManagedModel: context.config.orgManagedModel,
              orgAllowedModels: context.config.orgAllowedModels,
              orgManagedProvider: context.config.orgManagedProvider,
              orgAllowedProviders: context.config.orgAllowedProviders,
            },
            onTokenUsage: context.addTokenUsage,
            onUsageAttribution: context.addUsageAttribution,
            onEvent: context.createSkillProgressTracker?.(skill.name, args.trim() || skill.description),
          });
          // Usage was already merged live; saveNow must not add the total again.
          return { type: "message", text: result.output, _isSkill: true } as any;
        } catch (err) {
          return {
            type: "message",
            text: `Skill "${skill.name}" failed: ${err instanceof Error ? err.message : String(err)}`,
            _isSkill: true,
          } as any;
        }
      }

      return { type: "skill_invoke", skillName: skill.name, arguments: args.trim() };
    },
  };
}

export const skillsCommand: SlashCommand = {
  name: "skills",
  description: "Manage skills",
  // agavHomePath rather than a literal "~/.agav/skills": on PowerShell and cmd
  // that spelling is neither typeable nor recognisable.
  usage: `Usage: /skills [action]\n\n  /skills                 Open manager (list in headless mode)\n  /skills list            Print installed skills\n  /skills add <url|path>  Install from a URL or a local skill directory\n  /skills remove <name>   Uninstall a skill\n  /skills enable <name>   Turn a skill on (bundled skills are off by default)\n  /skills disable <name>  Turn a skill off (works for bundled skills too)\n  /skills clear           Remove all user-installed skills\n  /skills info <name>     Show details about a skill\n  /skills marketplace     Browse available skills\n\nA skill is a directory holding a SKILL.md with YAML frontmatter, plus\noptional scripts/, references/ and assets/. The agent can activate one\nautomatically or you can invoke it as a slash command.\n\nBundled skills ship disabled by default; enable the ones you want with\n/skills enable <name>. Global and project skills are enabled by default.\n\nInstalls are written to ${agavHomePath("skills")} and take effect after a\nrestart. Point a path at the skill directory to install all of it, or at a\nlone SKILL.md to take just that file and any scripts/, references/ or\nassets/ beside it. GitHub URLs install the whole directory; other hosts\noffer no listing, so only the SKILL.md itself is fetched.`,
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    if (!args.trim() || args.trim().toLowerCase() === "marketplace") {
      const interactive = openResourceManager("skills", context, Boolean(args.trim()));
      if (interactive) return interactive;
      if (args.trim()) return { type: "message", text: "Marketplace browsing requires an interactive terminal. Use /skills add <url|path>." };
    }
    const parts = args.trim().split(/\s+/);
    const action = parts[0]?.toLowerCase() || "list";

    if (action === "list" || !args.trim()) {
      const skills = await loadAllSkills();
      if (skills.length === 0) {
        return { type: "message", text: "No skills installed. Use /skills add <url|path> or /skills marketplace." };
      }
      const lines = skills.map((s) => {
        const inv = s.frontmatter.invocation ?? "both";
        const label = inv === "both" ? "auto+manual" : inv === "agav" ? "auto" : "manual";
        let origin = s.origin === "bundled" ? " (bundled)" : s.origin === "project" ? " (project)" : "";
        if (s.overriddenOrigin) origin = ` (project, overrides ${s.overriddenOrigin})`;
        const state = s.disabled ? " [disabled]" : "";
        return `  /${s.slug.padEnd(18)} ${s.description.slice(0, 50).padEnd(50)} [${label}]${origin}${state}`;
      });
      return { type: "message", text: "Installed skills:\n" + lines.join("\n") };
    }

    if (action === "disable" || action === "enable") {
      const name = parts.slice(1).join(" ").trim();
      if (!name) return { type: "message", text: `Usage: /skills ${action} <name>` };
      const slug = slugify(name);
      const skill = (await loadAllSkills()).find((s) => s.slug === slug || s.name === name);
      if (!skill) return { type: "message", text: `Skill "${name}" not found.` };
      await setSkillEnabled(skill.slug, action === "enable");
      const verb = action === "enable" ? "Enabled" : "Disabled";
      return { type: "message", text: `${verb} skill: ${skill.name}. Restart to take effect.` };
    }

    if (action === "add") {
      const source = parts.slice(1).join(" ").trim();
      if (!source) {
        return { type: "message", text: "Usage: /skills add <url|path>" };
      }
      context.showStatus(`Installing skill from ${source.startsWith("http") ? "URL" : "path"}…`);
      const result = source.startsWith("http")
        ? await installFromUrl(source)
        : await installFromPath(source);

      if ("error" in result) {
        return { type: "message", text: result.error };
      }
      const warns = result.warnings.length > 0 ? `\nWarnings:\n${result.warnings.join("\n")}` : "";
      if ("names" in result) {
        const failedNote = result.failed.length > 0
          ? `\nFailed (${result.failed.length}): ${result.failed.join(", ")}`
          : "";
        return { type: "message", text: `Installed ${result.names.length} skills: ${result.names.join(", ")}${failedNote}${warns}\nRestart to activate.` };
      }
      return { type: "message", text: `Installed skill: ${result.name}${warns}\nRestart to activate.` };
    }

    if (action === "remove" || action === "rm") {
      const name = parts.slice(1).join(" ").trim();
      if (!name) return { type: "message", text: "Usage: /skills remove <name>" };
      // Only global (user-installed) skills live on disk under the config dir and
      // can be removed. Bundled skills are compiled into the binary; project
      // skills belong to the repo. Steer the user to /skills disable instead of
      // reporting a false "removed".
      const slug = slugify(name);
      const skill = (await loadAllSkills()).find((s) => s.slug === slug || s.name === name);
      if (skill && skill.origin === "bundled") {
        return { type: "message", text: `"${skill.name}" is a bundled skill and can't be removed. Use /skills disable ${skill.slug} to turn it off instead.` };
      }
      if (skill && skill.origin === "project") {
        return { type: "message", text: `"${skill.name}" is a project skill. Delete it from .agav/skills/ in the repo, or use /skills disable ${skill.slug} to turn it off.` };
      }
      const removed = await removeSkill(name);
      return { type: "message", text: removed ? `Removed skill: ${name}. Restart to take effect.` : `Skill "${name}" not found.` };
    }

    if (action === "clear") {
      const removed = await clearSkills();
      if (removed.length === 0) {
        return { type: "message", text: "No user-installed skills to remove." };
      }
      return { type: "message", text: `Removed ${removed.length} skill${removed.length === 1 ? "" : "s"}: ${removed.join(", ")}.\nBundled skills are unaffected. Restart to take effect.` };
    }

    if (action === "info") {
      const name = parts.slice(1).join(" ").trim();
      if (!name) return { type: "message", text: "Usage: /skills info <name>" };
      const text = await describeSkill(name);
      return { type: "message", text: text ?? `Skill "${name}" not found.` };
    }

    return { type: "message", text: "Unknown action. Usage: /skills [list|add|remove|disable|enable|clear|info|marketplace]" };
  },
};
