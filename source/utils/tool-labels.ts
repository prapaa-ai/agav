import { projectRelativePath, terminalRelativePaths, toolPathValues } from "./display-path.js";

interface ToolMeta {
  label: string;
  formatSummary: (input: Record<string, unknown>) => string;
  /**
   * The tool records the agent's own progress rather than doing anything to the
   * project. Shown without the emphasis real work gets, so it reads as a note
   * in the margin instead of another action to scan.
   */
  bookkeeping?: boolean;
}

const MAX_SUMMARY_LENGTH = 60;

function shorten(text: string): string {
  return text.length > MAX_SUMMARY_LENGTH ? text.slice(0, MAX_SUMMARY_LENGTH) + "..." : text;
}

/**
 * Drop any `user:password@` part from a URI's authority so a summary never
 * shows credentials. Works for any scheme, since MCP resource URIs are often
 * not http(s) (for example `postgres://user:secret@db/table`).
 */
function withoutCredentials(uri: string): string {
  return uri.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");
}

const TOOL_META: Record<string, ToolMeta> = {
  read_file: {
    label: "Read File",
    formatSummary: (input) => projectRelativePath(String(input.path ?? "")),
  },
  write_file: {
    label: "Write File",
    formatSummary: (input) => projectRelativePath(String(input.path ?? "")),
  },
  edit_file: {
    label: "Edit File",
    formatSummary: (input) => projectRelativePath(String(input.path ?? "")),
  },
  run_command: {
    label: "Shell",
    formatSummary: (input) => {
      const cmd = String(input.command ?? "");
      return cmd.length > 60 ? cmd.slice(0, 60) + "..." : cmd;
    },
  },
  grep_search: {
    label: "Search",
    formatSummary: (input) => {
      const p = String(input.pattern ?? "");
      const inc = input.include ? ` (${input.include})` : "";
      return p + inc;
    },
  },
  find_files: {
    label: "Find Files",
    formatSummary: (input) => String(input.pattern ?? ""),
  },
  list_directory: {
    label: "List Directory",
    formatSummary: (input) => projectRelativePath(String(input.path ?? ".")),
  },
  web_search: {
    label: "Web Search",
    formatSummary: (input) => String(input.query ?? ""),
  },
  lsp_query: {
    label: "LSP Query",
    formatSummary: (input) => `${input.operation} ${projectRelativePath(String(input.path ?? ""))}`,
  },
  read_notebook: {
    label: "Read Notebook",
    formatSummary: (input) => projectRelativePath(String(input.path ?? "")),
  },
  edit_notebook: {
    label: "Edit Notebook",
    formatSummary: (input) => `cell ${input.cell} in ${projectRelativePath(String(input.path ?? ""))}`,
  },
  fetch_url: {
    label: "Fetch URL",
    formatSummary: (input) => String(input.url ?? ""),
  },
  activate_skill: {
    label: "Skill",
    formatSummary: (input) => shorten(String(input.name ?? "")),
  },
  mcp_read_resource: {
    label: "Read resource",
    formatSummary: (input) => shorten(withoutCredentials(String(input.uri ?? ""))),
  },
  update_plan: {
    // "Update Plan step 3 → in_progress" reads as the agent rewriting its plan
    // and going off track. All it does is tick a box in .agav/plans, so both
    // the label and the summary say where it is, not that something changed.
    label: "Plan Progress",
    formatSummary: (input) => {
      const step = `step ${input.step}`;
      if (input.status === "done") return `${step} complete`;
      if (input.status === "failed") return `${step} failed`;
      return `starting ${step}`;
    },
    bookkeeping: true,
  },
  image: {
    label: "Image",
    formatSummary: () => "",
  },
  run_tests: {
    label: "Tests",
    formatSummary: (input) => input.path ? projectRelativePath(String(input.path)) : "all tests",
  },
  overview: {
    label: "Overview",
    formatSummary: (input) => projectRelativePath(String(input.path ?? ".")),
  },
  github: {
    label: "GitHub",
    formatSummary: (input) => String(input.operation ?? ""),
  },
  subagent: {
    label: "Subagent",
    formatSummary: (input) => {
      const title = String(input.title ?? "");
      if (title) return title;
      const task = String(input.task ?? "");
      return task.length > 50 ? task.slice(0, 50) + "..." : task;
    },
  },
  run_background_job: {
    label: "Background job",
    formatSummary: (input) => {
      // Input is either the confirmation popup's { action, spec } or the tool's own flat parameters.
      const action = typeof input.action === "string" ? input.action : "";
      const spec = input.spec as Record<string, unknown> | undefined;
      const invocation = spec?.invocation as Record<string, unknown> | undefined;
      let commandText = "";
      if (invocation?.mode === "shell") {
        commandText = String(invocation.commandText ?? "");
      } else if (invocation?.mode === "direct") {
        const args = Array.isArray(invocation.args) ? invocation.args : [];
        commandText = [invocation.executable, ...args].join(" ");
      } else if (typeof input.command === "string") {
        commandText = input.command;
      }
      const trimmed = commandText.length > 60 ? commandText.slice(0, 60) + "..." : commandText;
      if (action && trimmed) return `${action}: ${trimmed}`;
      if (action) return action;
      if (trimmed) return trimmed;
      return typeof input.jobId === "string" ? `job ${input.jobId}` : "";
    },
  },

  save_memory: {
    label: "Remembered",
    formatSummary: (input) => {
      const name = String(input.name ?? "").trim();
      const type = String(input.type ?? "").trim();
      const description = String(input.description ?? "").trim();
      const head = name && type ? `${name} (${type})` : name || (type ? `(${type})` : "");
      if (head && description) return shorten(`${head}: ${description}`);
      return shorten(head || description);
    },
  },
};

const DEFAULT_META: ToolMeta = {
  label: "Tool",
  formatSummary: (input) => {
    const keys = Object.keys(input);
    return keys.length > 0 ? keys.join(", ") : "";
  },
};

/**
 * Extract the MCP server name from a tool name.
 * MCP tools are named `serverName__toolName` (double underscore separator).
 * Returns the server name or `undefined` if the tool is not an MCP tool.
 */
export function getMcpServerName(name: string): string | undefined {
  const idx = name.indexOf("__");
  if (idx > 0) return name.slice(0, idx);
  return undefined;
}

export function getToolLabel(name: string): string {
  if (TOOL_META[name]) return TOOL_META[name].label;
  // MCP tools (e.g. "paper__get_guide" → "get guide")
  const mcpIdx = name.indexOf("__");
  if (mcpIdx > 0) {
    const toolPart = name.slice(mcpIdx + 2).replace(/_/g, " ");
    return toolPart.charAt(0).toUpperCase() + toolPart.slice(1);
  }
  // Named agent tools (e.g. "win_cua_agent" → "win-cua agent")
  if (name.endsWith("_agent")) {
    const agentName = name.slice(0, -6).replace(/_/g, "-");
    return `${agentName} agent`;
  }
  // Agent sub-tools with namespace prefix (e.g. "wincua_run_powershell" → "Run PowerShell")
  // Strip the prefix (everything up to and including the first underscore after a namespace)
  const prefixMatch = name.match(/^[a-z]+_(.+)$/);
  if (prefixMatch) {
    const rest = prefixMatch[1].replace(/_/g, " ");
    return rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  return DEFAULT_META.label;
}

/** See `ToolMeta.bookkeeping`. Unknown tools are treated as real work. */
export function isBookkeepingTool(name: string): boolean {
  return TOOL_META[name]?.bookkeeping === true;
}

export function getToolSummary(
  name: string,
  input: Record<string, unknown>,
): string {
  if (name.endsWith("_agent") && typeof input.task === "string") {
    const task = input.task as string;
    return task.length > 60 ? task.slice(0, 60) + "..." : task;
  }
  const summary = (TOOL_META[name] ?? DEFAULT_META).formatSummary(input);
  return terminalRelativePaths(summary, toolPathValues(input));
}
