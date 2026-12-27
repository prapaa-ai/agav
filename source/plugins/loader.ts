import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgavDir } from "../config/config.js";
import type { ToolDefinition } from "../tools/types.js";

const PLUGINS_DIR = join(getAgavDir(), "plugins");

/** A plugin file that failed to load, and why. */
export interface PluginFailure {
  file: string;
  error: string;
}

// Loads user-installed plugin tools from ~/.agav/plugins.
export async function loadPlugins(): Promise<{ tools: ToolDefinition[]; failures: PluginFailure[] }> {
  // Collect valid tool exports from every discovered plugin module.
  const tools: ToolDefinition[] = [];
  const failures: PluginFailure[] = [];

  try {
    const files = await readdir(PLUGINS_DIR);
    const jsFiles = files.filter((f) => f.endsWith(".js") || f.endsWith(".mjs")).sort();

    for (const file of jsFiles) {
      const loadedBefore = tools.length;
      try {
        const fullPath = join(PLUGINS_DIR, file);
        // Import via file URL so dynamic loading works reliably across platforms.
        const mod = await import(pathToFileURL(fullPath).href);

        // Support either a single default-exported tool or a `tools` array export.
        if (mod.default && mod.default.schema && mod.default.execute) {
          tools.push(mod.default as ToolDefinition);
        } else if (mod.tools && Array.isArray(mod.tools)) {
          for (const tool of mod.tools) {
            if (tool.schema && tool.execute) {
              tools.push(tool as ToolDefinition);
            }
          }
        }
        if (tools.length === loadedBefore) failures.push({ file, error: "no valid tool export" });
      } catch (err) {
        failures.push({ file, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } catch {
    // No plugins directory — that's fine
  }

  return { tools, failures };
}
