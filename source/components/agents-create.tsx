import React, { useState, useEffect, useCallback, useRef } from "react";
import { Box, Text, useInput, usePaste } from "../ink/index.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { stringify as yamlStringify } from "yaml";
import type { LLMProvider } from "../providers/types.js";
import type { AgavConfig } from "../config/config.js";
import type { AgentDefinition, AgentRegistryEntry } from "../agents/types.js";
import type { MCPServerConfig } from "../mcp/types.js";
import { loadAgent } from "../agents/loader.js";
import { registerAgent } from "../agents/agent-registry.js";
import { assertPathContained } from "../agents/installer.js";
import { loadTemplates, saveTemplate, removeTemplate, type AgentTemplate } from "../agents/templates.js";
import { deleteAgentWithTemplate } from "../agents/agent-lifecycle.js";
import { createBuiltinToolRegistry, KNOWN_TOOL_NAMES } from "../tools/registry-factory.js";
import { formatKeys, joinHints, keyHint } from "../utils/key-labels.js";

const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const STEP_LABELS = ["Name & Description", "System Prompt", "Native Tools", "MCP Servers", "Review & Save"];
const NATIVE_TOOLS = createBuiltinToolRegistry(KNOWN_TOOL_NAMES).list().map((tool) => tool.schema);

type WizardStep = 1 | 2 | 3 | 4 | 5;

interface CreateTabProps {
  onReloadAgents: () => Promise<void>;
  onExit: () => void;
  onBusyChange?: (busy: boolean) => void;
  onCreateComplete?: () => void;
  provider?: LLMProvider | null;
  config?: AgavConfig;
  agents: AgentDefinition[];
  registryEntries: Record<string, AgentRegistryEntry>;
  installedAgents: Map<string, { origin: string; version: string }>;
}

type ListEntry =
  | { type: "agent"; agent: AgentDefinition }
  | { type: "template"; template: AgentTemplate }
  | { type: "new" };

export function CreateTab({
  onReloadAgents,
  onExit,
  onBusyChange,
  onCreateComplete,
  provider,
  config,
  agents,
  registryEntries,
  installedAgents,
}: CreateTabProps) {
  // --- Mode ---
  const [mode, setMode] = useState<"list" | "wizard">("list");

  // --- List mode state ---
  const [listIndex, setListIndex] = useState(0);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removeStatus, setRemoveStatus] = useState<string | null>(null);

  // --- Wizard state ---
  const [wizardStep, setWizardStep] = useState<WizardStep>(1);
  const [editingAgent, setEditingAgent] = useState<AgentDefinition | null>(null);
  const [agentName, setAgentName] = useState("");
  const [agentDescription, setAgentDescription] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [activeField, setActiveField] = useState<"name" | "description">("name");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [promptGenerating, setPromptGenerating] = useState(false);
  const [promptGenerated, setPromptGenerated] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [nativeToolNames, setNativeToolNames] = useState<Set<string>>(new Set());
  const [nativeToolsScrollIndex, setNativeToolsScrollIndex] = useState(0);
  const [mcpSelectedKeys, setMcpSelectedKeys] = useState<Set<string>>(new Set());
  // Saved per-server settings (tool selection, env, args) from the agent or
  // template being edited, keyed by server key. Retained servers reuse these on
  // save so editing an unrelated field never discards a server's own `tools`;
  // newly selected servers fall back to the workspace defaults.
  const [sourceMcpServers, setSourceMcpServers] = useState<
    Record<string, { command?: string; args?: string[]; env?: Record<string, string>; tools?: string[] }>
  >({});
  const [mcpScrollIndex, setMcpScrollIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);

  const workspaceMcpEntries = Object.entries(config?.mcpServers ?? {}) as [string, MCPServerConfig][];

  // The selectable MCP list: workspace servers first, then any server retained
  // from the agent/template being edited that the workspace no longer defines.
  // Including the latter keeps a retained server visible, deselectable, and shown
  // in review — otherwise it would be saved and launched without ever appearing.
  const mcpListEntries = mergeMcpListEntries(config?.mcpServers, sourceMcpServers);

  const abortRef = useRef<AbortController | null>(null);

  // Build list entries: my agents + templates + [New Agent]
  const myAgents = agents.filter((a) => {
    if (a.origin !== "global") return false;
    const entry = registryEntries[a.alias || a.manifest.name];
    return !entry?.sourceUrl;
  });

  const listEntries: ListEntry[] = [
    ...myAgents.map((agent): ListEntry => ({ type: "agent", agent })),
    ...templates
      .filter((t) => !myAgents.some((a) => a.manifest.name === t.name))
      .map((template): ListEntry => ({ type: "template", template })),
    { type: "new" },
  ];

  // Load templates on mount
  useEffect(() => {
    loadTemplates().then(setTemplates).catch(() => {});
  }, []);

  // Notify parent about busy state
  useEffect(() => {
    onBusyChange?.(mode === "wizard");
  }, [mode, agentName, agentDescription, wizardStep]);

  useEffect(() => {
    return () => onBusyChange?.(false);
  }, []);

  // --- System prompt generation ---
  const generateSystemPrompt = useCallback(async () => {
    if (!provider || !config) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPromptGenerating(true);
    setSystemPrompt("");
    setPromptError(null);

    const metaPrompt = `Generate a system prompt for an AI agent with the following details:
Name: ${agentName}
Description: ${agentDescription}

The system prompt should:
1. Define the agent's role and expertise
2. Specify behavioral guidelines
3. Describe how the agent should use its tools
4. Include any safety or operational constraints

Return ONLY the system prompt text, no explanation or markdown fencing.`;

    try {
      for await (const event of provider.stream({
        model: config.model,
        effort: "medium" as any,
        messages: [{ role: "user", content: [{ type: "text", text: metaPrompt }] }],
        systemPrompt:
          "You are an expert at designing AI agent system prompts. Generate clear, focused system prompts.",
        tools: [],
        signal: controller.signal,
      })) {
        if (controller.signal.aborted) break;
        if (event.type === "text_delta") {
          setSystemPrompt((prev) => prev + event.text);
        }
      }
      if (!controller.signal.aborted) {
        setPromptGenerated(true);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setPromptError(err instanceof Error ? err.message : String(err));
      }
    }
    if (!controller.signal.aborted) {
      setPromptGenerating(false);
    }
  }, [provider, config, agentName, agentDescription]);

  // Trigger generation when entering step 2 for the first time
  useEffect(() => {
    if (mode === "wizard" && wizardStep === 2 && !promptGenerated && !promptGenerating && !promptError) {
      generateSystemPrompt();
    }
  }, [mode, wizardStep, promptGenerated, promptGenerating, promptError, generateSystemPrompt]);

  // --- Wizard helpers ---
  function enterWizard(agent?: AgentDefinition, template?: AgentTemplate) {
    if (agent) {
      setEditingAgent(agent);
      setAgentName(agent.manifest.name);
      setAgentDescription(agent.manifest.description);
      setSystemPrompt(agent.systemPrompt);
      setPromptGenerated(true);
      setNativeToolNames(new Set(agent.manifest["native-tools"] ?? []));
      const agentServers = agent.manifest["mcp-servers"] ?? [];
      setMcpSelectedKeys(new Set(agentServers.map((s) => s.key)));
      setSourceMcpServers(Object.fromEntries(agentServers.map((s) => [s.key, s])));
    } else if (template) {
      setEditingAgent(null);
      setAgentName(template.name);
      setAgentDescription(template.description);
      setSystemPrompt(template.systemPrompt);
      setPromptGenerated(true);
      setNativeToolNames(new Set(template.nativeTools ?? []));
      const templateServers = template.mcpServers ?? [];
      setMcpSelectedKeys(new Set(templateServers.map((s) => s.key)));
      setSourceMcpServers(Object.fromEntries(templateServers.map((s) => [s.key, s])));
    } else {
      setEditingAgent(null);
      setAgentName("");
      setAgentDescription("");
      setSystemPrompt("");
      setPromptGenerated(false);
      setNativeToolNames(new Set());
      setMcpSelectedKeys(new Set());
      setSourceMcpServers({});
    }
    setNameError(null);
    setActiveField("name");
    setPromptError(null);
    setPromptGenerating(false);
    setNativeToolsScrollIndex(0);
    setMcpScrollIndex(0);
    setSaving(false);
    setSaveStatus("");
    setSaveError(null);
    setWizardStep(1);
    setMode("wizard");
  }

  function exitWizard() {
    setMode("list");
    setEditingAgent(null);
    loadTemplates().then(setTemplates).catch(() => {});
  }

  // --- Save agent ---
  const saveAgent = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    const agentDir = join(homedir(), ".agav", "agents", agentName);
    const toolsDir = join(agentDir, "tools");

    try {
      setSaveStatus("Creating agent directory...");
      const agentsRoot = join(homedir(), ".agav", "agents");
      await assertPathContained(agentDir, agentsRoot);
      await mkdir(agentDir, { recursive: true });
      await mkdir(toolsDir, { recursive: true });

      // A server already on the agent/template being edited keeps its own saved
      // settings (notably its tool selection); a newly selected server uses the
      // workspace config. This prevents an unrelated edit (e.g. the description)
      // from discarding a retained server's narrowed catalog.
      const mcpServerEntries = resolveMcpServerEntries(mcpSelectedKeys, sourceMcpServers, config?.mcpServers);

      const manifest: Record<string, unknown> = {
        name: agentName,
        description: agentDescription,
        version: "1.0.0",
        type: "native",
        "tools-dir": "./tools",
        tags: generateTags(agentName, agentDescription),
        enabled: true,
      };

      if (nativeToolNames.size > 0) {
        manifest["native-tools"] = [...nativeToolNames];
      }
      if (mcpServerEntries.length > 0) {
        manifest["mcp-servers"] = mcpServerEntries;
      }

      setSaveStatus("Writing AGENT.md...");
      const yaml = yamlStringify(manifest);
      const agentMd = `---\n${yaml}---\n\n${systemPrompt}\n`;
      await writeFile(join(agentDir, "AGENT.md"), agentMd, "utf-8");

      setSaveStatus("Registering agent...");
      const registryOpts: Record<string, unknown> = {
        name: agentName,
        enabled: true,
        installedAt: new Date().toISOString(),
        version: "1.0.0",
      };
      if (editingAgent?.alias) {
        registryOpts.alias = editingAgent.alias;
      }
      await registerAgent(registryOpts as any);

      setSaveStatus("Validating...");
      const loaded = await loadAgent(agentDir, "global");
      if (!loaded) {
        throw new Error("Agent validation failed after writing to disk");
      }

      setSaveStatus("Reloading agents...");
      await onReloadAgents();

      setSaveStatus("Agent created successfully!");
      setSaving(false);

      setTimeout(() => {
        exitWizard();
        onCreateComplete?.();
      }, 1500);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }, [agentName, agentDescription, systemPrompt, nativeToolNames, mcpSelectedKeys, sourceMcpServers, config, onReloadAgents, onCreateComplete, editingAgent]);

  // --- Delete agent ---
  const doRemove = useCallback(async () => {
    const entry = listEntries[listIndex];
    if (!entry) return;

    if (entry.type === "agent") {
      const agent = entry.agent;
      const name = agent.alias || agent.manifest.name;
      const regEntry = registryEntries[name];
      const result = await deleteAgentWithTemplate(agent, { sourceUrl: regEntry?.sourceUrl });
      if (result.success) {
        setRemoveStatus(`Removed "${name}"${result.savedTemplate ? " (saved as template)" : ""}`);
        await onReloadAgents();
        await loadTemplates().then(setTemplates);
      } else {
        setRemoveStatus(`Error: ${result.error}`);
      }
    } else if (entry.type === "template") {
      await removeTemplate(entry.template.name);
      setRemoveStatus(`Template "${entry.template.name}" removed`);
      await loadTemplates().then(setTemplates);
    }

    setConfirmingRemove(false);
    if (listIndex >= listEntries.length - 1) setListIndex(Math.max(0, listEntries.length - 2));
  }, [listIndex, listEntries, onReloadAgents]);

  function validateAndAdvanceFromStep1(): boolean {
    if (!agentName.trim()) { setNameError("Agent name is required"); return false; }
    if (!SAFE_NAME.test(agentName)) {
      setNameError("Must start with alphanumeric, only a-z 0-9 . _ - allowed (max 64 chars)");
      return false;
    }
    if (!editingAgent && installedAgents.has(agentName)) {
      setNameError(`Agent "${agentName}" already exists`);
      return false;
    }
    if (!agentDescription.trim()) { setNameError("Description is required"); return false; }
    setNameError(null);
    return true;
  }

  // --- Input handling ---
  useInput((input, key) => {
    // === LIST MODE ===
    if (mode === "list") {
      if (confirmingRemove) {
        if (input === "y" || input === "Y") { doRemove(); return; }
        if (input === "n" || input === "N" || key.escape) { setConfirmingRemove(false); return; }
        return;
      }

      if (key.escape) { onExit(); return; }

      if (key.return) {
        setRemoveStatus(null);
        const entry = listEntries[listIndex];
        if (!entry) return;
        if (entry.type === "agent") enterWizard(entry.agent);
        else if (entry.type === "template") enterWizard(undefined, entry.template);
        else enterWizard();
        return;
      }

      if (input === "d") {
        const entry = listEntries[listIndex];
        if (entry && (entry.type === "agent" || entry.type === "template")) {
          setConfirmingRemove(true);
          return;
        }
      }

      if (key.upArrow) { setListIndex((i) => Math.max(0, i - 1)); setRemoveStatus(null); return; }
      if (key.downArrow) { setListIndex((i) => Math.min(listEntries.length - 1, i + 1)); setRemoveStatus(null); return; }
      return;
    }

    // === WIZARD MODE ===
    if (wizardStep === 5 && saving) return;

    // Step 1: Name & Description
    if (wizardStep === 1) {
      if (key.escape) { exitWizard(); return; }
      if (key.upArrow || key.downArrow) { setActiveField((f) => f === "name" ? "description" : "name"); return; }
      if (key.tab) { setActiveField((f) => f === "name" ? "description" : "name"); return; }
      if (key.return) {
        if (activeField === "name") { setActiveField("description"); }
        else { if (validateAndAdvanceFromStep1()) setWizardStep(2); }
        return;
      }
      if (key.backspace || key.delete) {
        if (activeField === "name" && !editingAgent) setAgentName((v) => v.slice(0, -1));
        else if (activeField === "description") setAgentDescription((v) => v.slice(0, -1));
        setNameError(null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        if (activeField === "name" && !editingAgent) setAgentName((v) => v + input);
        else if (activeField === "description") setAgentDescription((v) => v + input);
        setNameError(null);
        return;
      }
      return;
    }

    // Step 2: System Prompt
    if (wizardStep === 2) {
      if (promptGenerating) { if (key.escape) { abortRef.current?.abort(); setWizardStep(1); setPromptGenerating(false); } return; }
      if (key.escape || input === "b") { setWizardStep(1); return; }
      if (key.return && promptGenerated) { setWizardStep(3); return; }
      if (input === "r") {
        setPromptGenerated(false);
        setSystemPrompt("");
        generateSystemPrompt();
        return;
      }
      return;
    }

    // Step 3: Native Tool Selection
    if (wizardStep === 3) {
      if (key.escape || input === "b") { setWizardStep(2); return; }
      if (key.return) { setWizardStep(4); return; }
      if (input === " " && NATIVE_TOOLS.length > 0) {
        const tool = NATIVE_TOOLS[nativeToolsScrollIndex];
        if (tool) {
          setNativeToolNames((prev) => {
            const next = new Set(prev);
            if (next.has(tool.name)) next.delete(tool.name);
            else next.add(tool.name);
            return next;
          });
        }
        return;
      }
      if (key.upArrow && NATIVE_TOOLS.length > 0) {
        setNativeToolsScrollIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (key.downArrow && NATIVE_TOOLS.length > 0) {
        setNativeToolsScrollIndex((i) => Math.min(NATIVE_TOOLS.length - 1, i + 1));
        return;
      }
      return;
    }

    // Step 4: MCP Server Selection
    if (wizardStep === 4) {
      if (key.escape || input === "b") { setWizardStep(3); return; }
      if (key.return) { setWizardStep(5); return; }
      if (input === " " && mcpListEntries.length > 0) {
        const [serverKey] = mcpListEntries[mcpScrollIndex] ?? [];
        if (serverKey) {
          setMcpSelectedKeys((prev) => {
            const next = new Set(prev);
            if (next.has(serverKey)) next.delete(serverKey);
            else next.add(serverKey);
            return next;
          });
        }
        return;
      }
      if (key.upArrow && mcpListEntries.length > 0) {
        setMcpScrollIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (key.downArrow && mcpListEntries.length > 0) {
        setMcpScrollIndex((i) => Math.min(mcpListEntries.length - 1, i + 1));
        return;
      }
      return;
    }

    // Step 5: Review & Save
    if (wizardStep === 5) {
      if (key.escape || input === "b") { setWizardStep(4); return; }
      if (key.return && !saving && !saveError) { saveAgent(); return; }
      return;
    }
  });

  usePaste((text) => {
    if (mode !== "wizard" || wizardStep !== 1) return;
    const cleaned = text.replace(/\n/g, "").trim();
    if (activeField === "name" && !editingAgent) setAgentName((v) => v + cleaned);
    else if (activeField === "description") setAgentDescription((v) => v + cleaned);
  });

  // --- Render ---
  if (mode === "list") {
    return (
      <Box flexDirection="column">
        <Text bold>My Agents</Text>
        <Box flexDirection="column" marginY={1}>
          {listEntries.length === 1 && (
            <Text dimColor>No agents created yet. Press {formatKeys("enter")} to create one.</Text>
          )}
          {listEntries.map((entry, i) => {
            const isCursor = i === listIndex;
            if (entry.type === "agent") {
              const name = entry.agent.alias || entry.agent.manifest.name;
              const enabled = entry.agent.manifest.enabled !== false;
              return (
                <Box key={`agent-${name}`}>
                  <Text color={isCursor ? "cyan" : undefined} bold={isCursor}>
                    {isCursor ? "› " : "  "}{name}
                  </Text>
                  <Text dimColor> — {entry.agent.manifest.description?.slice(0, 50)}</Text>
                  <Text> </Text>
                  <Text color={enabled ? "green" : "gray"}>[{enabled ? "enabled" : "disabled"}]</Text>
                </Box>
              );
            }
            if (entry.type === "template") {
              return (
                <Box key={`tpl-${entry.template.name}`}>
                  <Text color={isCursor ? "cyan" : "gray"} bold={isCursor}>
                    {isCursor ? "› " : "  "}{entry.template.name}
                  </Text>
                  <Text dimColor> — {entry.template.description?.slice(0, 50)}</Text>
                  <Text> </Text>
                  <Text color="gray">[template]</Text>
                </Box>
              );
            }
            return (
              <Box key="new">
                <Text color={isCursor ? "cyan" : "green"} bold={isCursor}>
                  {isCursor ? "› " : "  "}[+ New Agent]
                </Text>
              </Box>
            );
          })}
        </Box>
        {confirmingRemove && (
          <Text color="yellow">Remove this {listEntries[listIndex]?.type === "template" ? "template" : "agent"}? (y/n)</Text>
        )}
        {removeStatus && <Text color={removeStatus.startsWith("Error") ? "red" : "green"}>{removeStatus}</Text>}
        <Text dimColor>{joinHints([keyHint(["up", "down"], "Navigate"), keyHint("enter", "Edit/Create"), keyHint("d", "Remove"), keyHint("escape", "Exit")])}</Text>
      </Box>
    );
  }

  // --- WIZARD MODE ---
  return (
    <Box flexDirection="column">
      <WizardProgress step={wizardStep} />

      {wizardStep === 1 && (
        <NameDescriptionStep
          agentName={agentName}
          agentDescription={agentDescription}
          activeField={activeField}
          nameError={nameError}
          readOnlyName={!!editingAgent}
        />
      )}

      {wizardStep === 2 && (
        <SystemPromptStep
          systemPrompt={systemPrompt}
          generating={promptGenerating}
          generated={promptGenerated}
          error={promptError}
          hasProvider={!!provider}
        />
      )}

      {wizardStep === 3 && (
        <NativeToolsStep
          tools={NATIVE_TOOLS}
          selectedNames={nativeToolNames}
          scrollIndex={nativeToolsScrollIndex}
        />
      )}

      {wizardStep === 4 && (
        <MCPServerStep
          entries={mcpListEntries}
          selectedKeys={mcpSelectedKeys}
          scrollIndex={mcpScrollIndex}
        />
      )}

      {wizardStep === 5 && (
        <ReviewSaveStep
          agentName={agentName}
          agentDescription={agentDescription}
          systemPrompt={systemPrompt}
          nativeTools={NATIVE_TOOLS.filter((tool) => nativeToolNames.has(tool.name))}
          mcpEntries={mcpListEntries.filter(([k]) => mcpSelectedKeys.has(k))}
          saving={saving}
          saveStatus={saveStatus}
          saveError={saveError}
          isEdit={!!editingAgent}
        />
      )}
    </Box>
  );
}

// --- Sub-components ---

function WizardProgress({ step }: { step: WizardStep }) {
  return (
    <Box marginBottom={1}>
      {STEP_LABELS.map((label, i) => {
        const stepNum = (i + 1) as WizardStep;
        const isCurrent = stepNum === step;
        const isDone = stepNum < step;
        return (
          <React.Fragment key={i}>
            <Text color={isCurrent ? "cyan" : isDone ? "green" : "gray"} bold={isCurrent}>
              {isDone ? "✓" : stepNum}. {label}
            </Text>
            {i < STEP_LABELS.length - 1 && <Text color="gray"> → </Text>}
          </React.Fragment>
        );
      })}
    </Box>
  );
}

function NameDescriptionStep({
  agentName, agentDescription, activeField, nameError, readOnlyName,
}: {
  agentName: string; agentDescription: string;
  activeField: "name" | "description"; nameError: string | null;
  readOnlyName: boolean;
}) {
  return (
    <Box flexDirection="column">
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Agent Name:{readOnlyName && <Text dimColor> (editing)</Text>}</Text>
        <Box>
          <Text color={activeField === "name" ? "cyan" : undefined}>
            {activeField === "name" ? "› " : "  "}
          </Text>
          <Text>{agentName}</Text>
          {activeField === "name" && !readOnlyName && <Text color="cyan">█</Text>}
        </Box>
        {nameError && <Text color="red">  {nameError}</Text>}
      </Box>
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Description:</Text>
        <Box>
          <Text color={activeField === "description" ? "cyan" : undefined}>
            {activeField === "description" ? "› " : "  "}
          </Text>
          <Text>{agentDescription}</Text>
          {activeField === "description" && <Text color="cyan">█</Text>}
        </Box>
      </Box>
      <Text dimColor>
        {joinHints([
          keyHint(["up", "down", "tab"], "Switch field"),
          keyHint("enter", `Next ${activeField === "name" ? "(moves to description)" : "(advances)"}`),
          keyHint("escape", "Back to list"),
        ])}
      </Text>
    </Box>
  );
}

function SystemPromptStep({
  systemPrompt, generating, generated, error, hasProvider,
}: {
  systemPrompt: string; generating: boolean; generated: boolean;
  error: string | null; hasProvider: boolean;
}) {
  if (!hasProvider) {
    return (
      <Box flexDirection="column">
        <Text color="red">LLM provider required for system prompt generation.</Text>
        <Text dimColor>Configure a provider in ~/.agav/config.json</Text>
        <Text dimColor>{keyHint(["b", "escape"], "Back")}</Text>
      </Box>
    );
  }

  const lines = systemPrompt.split("\n");
  const VISIBLE = 15;
  const displayLines = lines.length > VISIBLE ? lines.slice(0, VISIBLE) : lines;
  const remaining = lines.length > VISIBLE ? lines.length - VISIBLE : 0;

  return (
    <Box flexDirection="column">
      <Text bold>System Prompt:</Text>
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={generating ? "yellow" : "green"}
        paddingX={1}
        marginY={1}
      >
        {displayLines.map((line, i) => (
          <Text key={i}>{line}</Text>
        ))}
        {remaining > 0 && <Text dimColor>... {remaining} more line(s)</Text>}
        {generating && <Text color="yellow">▍ generating...</Text>}
        {!systemPrompt && !generating && !error && <Text dimColor>Waiting...</Text>}
      </Box>
      {error && <Text color="red">Error: {error}</Text>}
      {generated && !generating && (
        <Text dimColor>{joinHints([keyHint("enter", "Accept & continue"), keyHint("r", "Regenerate"), keyHint(["b", "escape"], "Back")])}</Text>
      )}
      {generating && <Text dimColor>{keyHint("escape", "Cancel & go back")}</Text>}
    </Box>
  );
}

function NativeToolsStep({
  tools, selectedNames, scrollIndex,
}: {
  tools: Array<{ name: string; description: string }>;
  selectedNames: Set<string>;
  scrollIndex: number;
}) {
  const maxVisible = 8;
  const scrollStart = Math.max(0, Math.min(
    scrollIndex - Math.floor(maxVisible / 2),
    tools.length - maxVisible,
  ));
  const visibleTools = tools.slice(scrollStart, scrollStart + maxVisible);

  return (
    <Box flexDirection="column">
      <Text bold>Select Native Tools:</Text>
      <Text dimColor>Choose the built-in Agav tools this agent can use</Text>
      <Box flexDirection="column" marginY={1}>
        <Text dimColor>{tools.length} tool(s) available — {selectedNames.size} selected</Text>
        {visibleTools.map((tool, visibleIndex) => {
          const index = scrollStart + visibleIndex;
          const selected = selectedNames.has(tool.name);
          const isCursor = index === scrollIndex;
          return (
            <Box key={tool.name}>
              <Text color={isCursor ? "cyan" : undefined} bold={isCursor}>
                {isCursor ? "› " : "  "}{selected ? "[x]" : "[ ]"} {tool.name}
              </Text>
              <Text dimColor> — {tool.description}</Text>
            </Box>
          );
        })}
        {tools.length > maxVisible && (
          <Text dimColor>{scrollStart + 1}-{Math.min(scrollStart + maxVisible, tools.length)} of {tools.length}</Text>
        )}
      </Box>
      <Text dimColor>{joinHints([keyHint("space", "Toggle"), keyHint("enter", "Next"), keyHint(["b", "escape"], "Back")])}</Text>
    </Box>
  );
}

function MCPServerStep({
  entries, selectedKeys, scrollIndex,
}: {
  entries: [string, MCPServerConfig][];
  selectedKeys: Set<string>;
  scrollIndex: number;
}) {
  return (
    <Box flexDirection="column">
      <Text bold>Select MCP Servers:</Text>
      <Text dimColor>Choose which workspace MCP servers this agent can use</Text>
      {entries.length === 0 && (
        <Box flexDirection="column" marginY={1}>
          <Text dimColor>No MCP servers configured in your workspace.</Text>
          <Text dimColor>Add servers to ~/.agav/config.json under "mcpServers".</Text>
          <Text dimColor>You can skip this step and add them later.</Text>
        </Box>
      )}
      {entries.length > 0 && (
        <Box flexDirection="column" marginY={1}>
          <Text dimColor>{entries.length} server(s) available — {selectedKeys.size} selected</Text>
          {entries.map(([key, serverConfig], i) => {
            const selected = selectedKeys.has(key);
            const isCursor = i === scrollIndex;
            const cmdStr = [serverConfig.command, ...(serverConfig.args ?? [])].join(" ");
            return (
              <Box key={key}>
                <Text color={isCursor ? "cyan" : undefined} bold={isCursor}>
                  {isCursor ? "› " : "  "}
                  {selected ? "[x]" : "[ ]"}{" "}
                  {key}
                </Text>
                <Text dimColor> — {cmdStr.length > 60 ? cmdStr.slice(0, 57) + "..." : cmdStr}</Text>
              </Box>
            );
          })}
        </Box>
      )}
      <Text dimColor>
        {joinHints([entries.length > 0 && keyHint("space", "Toggle"), keyHint("enter", selectedKeys.size > 0 ? "Next" : "Skip"), keyHint(["b", "escape"], "Back")])}
      </Text>
    </Box>
  );
}

function ReviewSaveStep({
  agentName, agentDescription, systemPrompt, nativeTools, mcpEntries,
  saving, saveStatus, saveError, isEdit,
}: {
  agentName: string; agentDescription: string; systemPrompt: string;
  nativeTools: Array<{ name: string; description: string }>;
  mcpEntries: [string, MCPServerConfig][];
  saving: boolean; saveStatus: string; saveError: string | null;
  isEdit: boolean;
}) {
  const promptPreview = systemPrompt.split("\n").slice(0, 3).join("\n");
  const hasMore = systemPrompt.split("\n").length > 3;

  return (
    <Box flexDirection="column">
      <Text bold>{isEdit ? "Review & Update Agent" : "Review & Create Agent"}</Text>
      <Box flexDirection="column" borderStyle="single" paddingX={1} marginY={1}>
        <Box>
          <Text bold>Name: </Text>
          <Text color="cyan">{agentName}</Text>
        </Box>
        <Box>
          <Text bold>Description: </Text>
          <Text>{agentDescription}</Text>
        </Box>
        <Box>
          <Text bold>Destination: </Text>
          <Text dimColor>~/.agav/agents/{agentName}/</Text>
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text bold>System Prompt:</Text>
          <Text dimColor>{promptPreview}{hasMore ? "\n..." : ""}</Text>
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text bold>Native Tools ({nativeTools.length}):</Text>
          {nativeTools.length > 0
            ? nativeTools.map((tool) => <Text key={tool.name}>  {tool.name}</Text>)
            : <Text dimColor>None</Text>}
        </Box>
        {mcpEntries.length > 0 && (
          <Box marginTop={1} flexDirection="column">
            <Text bold>MCP Servers ({mcpEntries.length}):</Text>
            {mcpEntries.map(([key, cfg]) => (
              <Box key={key}>
                <Text>  {key} </Text>
                <Text dimColor>({cfg.command} {(cfg.args ?? []).join(" ")})</Text>
              </Box>
            ))}
          </Box>
        )}
        {mcpEntries.length === 0 && (
          <Box marginTop={1}>
            <Text bold>MCP Servers: </Text>
            <Text dimColor>None (can be added later)</Text>
          </Box>
        )}
        <Box marginTop={1}>
          <Text bold>Tags: </Text>
          <Text dimColor>{generateTags(agentName, agentDescription).join(", ") || "none"}</Text>
        </Box>
      </Box>

      {saving && <Text color="cyan">{saveStatus}</Text>}
      {saveError && <Text color="red">Error: {saveError}</Text>}
      {!saving && !saveError && saveStatus.includes("successfully") && (
        <Text color="green">{saveStatus}</Text>
      )}
      {!saving && !saveError && !saveStatus.includes("successfully") && (
        <Text dimColor>{joinHints([keyHint("enter", `${isEdit ? "Update" : "Create"} agent`), keyHint(["b", "escape"], "Back")])}</Text>
      )}
    </Box>
  );
}

// --- Utilities ---

const TAG_STOP = new Set([
  "a", "an", "the", "and", "or", "for", "with", "via", "of", "to",
  "in", "on", "is", "it", "by", "at", "from", "as", "be", "my",
  "that", "this", "can", "will", "agent", "tool", "tools",
]);

function generateTags(name: string, description: string): string[] {
  const words = `${name} ${description}`
    .toLowerCase()
    .split(/[\s\-_.,;:!?()]+/)
    .filter((w) => w.length > 1 && !TAG_STOP.has(w));
  const unique = [...new Set(words)];
  return unique.slice(0, 5);
}

export interface WizardMcpServerSettings {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  tools?: string[];
}

export interface WizardMcpServerEntry {
  key: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  tools?: string[];
}

/**
 * The MCP servers to show in the wizard's selectable list: every workspace
 * server first (in config order), then any server retained from the agent or
 * template being edited that the workspace no longer defines. Each entry shows
 * the config that will actually be saved — a retained server (present in
 * `source`) shows its own saved config, so the list and review match what
 * `resolveMcpServerEntries` persists, and a retained-but-removed server stays
 * visible, deselectable and reviewable rather than being saved invisibly.
 */
export function mergeMcpListEntries(
  workspace: Record<string, WizardMcpServerSettings> | undefined,
  source: Record<string, WizardMcpServerSettings>,
): [string, WizardMcpServerSettings][] {
  const ws = workspace ?? {};
  return [
    // Retained servers display their saved config (what save will use); new ones
    // display the live workspace config.
    ...Object.entries(ws).map(([key, cfg]) => [key, key in source ? source[key]! : cfg] as [string, WizardMcpServerSettings]),
    ...Object.entries(source).filter(([key]) => !(key in ws)),
  ];
}

/** Normalises one server's settings into a manifest entry, dropping empties. */
function toServerEntry(key: string, cfg: WizardMcpServerSettings): WizardMcpServerEntry | null {
  if (!cfg.command) return null;
  const entry: WizardMcpServerEntry = { key, command: cfg.command, args: cfg.args };
  if (cfg.env && Object.keys(cfg.env).length > 0) entry.env = cfg.env;
  // Preserve a meaningful omission: no `tools` means "all tools". Only carry a
  // non-empty selection so it is never silently turned into a restriction.
  if (Array.isArray(cfg.tools) && cfg.tools.length > 0) entry.tools = cfg.tools;
  return entry;
}

/**
 * Resolves the manifest MCP-server entries to persist for the selected keys.
 *
 * A server already present on the agent/template being edited (`source`) is kept
 * *whole* — its own command, args, env and tool selection — so an unrelated edit
 * never silently changes its configuration (e.g. mixing a saved command with
 * workspace arguments, or inheriting a workspace tool restriction where the
 * agent meant "all tools"). A server not in `source` is a newly selected one and
 * is taken whole from the live workspace config. A server with no resolvable
 * command in its chosen source is skipped.
 */
export function resolveMcpServerEntries(
  selectedKeys: Iterable<string>,
  source: Record<string, WizardMcpServerSettings>,
  workspace: Record<string, WizardMcpServerSettings> | undefined,
): WizardMcpServerEntry[] {
  const entries: WizardMcpServerEntry[] = [];
  for (const key of selectedKeys) {
    // Retained servers use their saved config whole; new ones use the workspace
    // config whole. The two are never merged field by field.
    const cfg = key in source ? source[key]! : workspace?.[key];
    if (!cfg) continue;
    const entry = toServerEntry(key, cfg);
    if (entry) entries.push(entry);
  }
  return entries;
}
