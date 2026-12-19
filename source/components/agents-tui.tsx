import React, { useState, useEffect, useRef, useMemo } from "react";
import { Box, Text, ScrollBox, useInput, usePaste, useStdout, measureElement } from "../ink/index.js";
import type { DOMElement, MouseEventData, ScrollBoxControls } from "../ink/index.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import { getCachedAgents, loadAgents } from "../agents/loader.js";
import { loadRegistry } from "../agents/agent-registry.js";
import type { AgentRegistryEntry } from "../agents/types.js";
import { loadAgentConfig, saveAgentConfig } from "../agents/credentials.js";
import { createBuiltinToolRegistry, KNOWN_TOOL_NAMES } from "../tools/registry-factory.js";
import { implementAgentTools } from "../agents/tool-gen.js";
import type { AgentDefinition } from "../agents/types.js";
import type {
  Tab, ListView, AgentsTUIProps, ReadinessMap,
} from "./agents-types.js";
import {
  EFFORT_VALUES, resolveConfigDir, getConfigItems,
} from "./agents-types.js";
import { ResourceManager } from "./resource-manager.js";
import { createResourceAdapter } from "../resources/adapters.js";
const agentsAdapter = createResourceAdapter("agents");
import { InspectView, ConfigEditView } from "./agents-inspect.js";
import { MarketplaceTab } from "./agents-marketplace.js";
import { CreateTab } from "./agents-create.js";
import { HoverText, usePointerMotion } from "./hover-text.js";
import { joinHints, keyHint } from "../utils/key-labels.js";

export function AgentsTUI({ onExit, provider, config, height }: AgentsTUIProps) {
  const [activeTab, setActiveTab] = useState<Tab>("list");
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listView, setListView] = useState<ListView>("list");
  const [readinessMap, setReadinessMap] = useState<ReadinessMap>({});

  const [configEditIndex, setConfigEditIndex]     = useState(0);
  const [configEditKey, setConfigEditKey]         = useState("");
  const [configEditBuffer, setConfigEditBuffer]   = useState("");
  const [configEditing, setConfigEditing]         = useState(false);
  const [configSavedKeys, setConfigSavedKeys]     = useState<Record<string, string>>({});
  const [configError, setConfigError]             = useState<string | null>(null);
  const [configPickerActive, setConfigPickerActive] = useState(false);
  const [configPickerItems, setConfigPickerItems]   = useState<string[]>([]);
  const [configPickerIndex, setConfigPickerIndex]   = useState(0);
  const [nativeToolNames, setNativeToolNames]       = useState<Set<string>>(new Set());
  const [nativeToolsIndex, setNativeToolsIndex]     = useState(0);
  const [nativeToolsEditing, setNativeToolsEditing] = useState(false);
  const [runtimeConfigs, setRuntimeConfigs]       = useState<Record<string, Record<string, string>>>({});

  const nativeTools = createBuiltinToolRegistry(KNOWN_TOOL_NAMES).list();

  const [configEntryPoint, setConfigEntryPoint]   = useState<"list" | "inspect">("inspect");
  const [marketplaceBusy, setMarketplaceBusy]     = useState(false);
  const [managerBusy, setManagerBusy] = useState(false);
  const [createBusy, setCreateBusy]               = useState(false);

  const [registryEntries, setRegistryEntries]     = useState<Record<string, AgentRegistryEntry>>({});

  const [implementingTools, setImplementingTools] = useState(false);
  const [implementStatus, setImplementStatus]     = useState<string | null>(null);

  // --- Scrollable viewport ---
  // The outer Box is pinned to termRows so the TUI never overflows the
  // terminal. Header and footer have flexShrink={0}; the middle slot
  // (scrollSlotRef) gets flexGrow={1} and we measure it after layout to
  // feed the exact row count into ScrollBox.
  const { stdout } = useStdout();
  const [termRows, setTermRows] = useState(stdout.rows || 24);
  const scrollControls = useRef<ScrollBoxControls | null>(null);
  const scrollSlotRef = useRef<DOMElement | null>(null);
  const tuiHeight = Math.min(height ?? termRows, termRows);
  const [scrollHeight, setScrollHeight] = useState(Math.max(4, tuiHeight - 8));
  useEffect(() => { setScrollHeight(Math.max(4, tuiHeight - 8)); }, [tuiHeight]);

  useEffect(() => {
    const onResize = () => setTermRows(stdout.rows || 24);
    stdout.on("resize", onResize);
    return () => { stdout.off("resize", onResize); };
  }, [stdout]);

  // Measure the slot Yoga allocated for the scroll area after every commit.
  useEffect(() => {
    const h = measureElement(scrollSlotRef.current).height;
    if (h > 0 && h !== scrollHeight) setScrollHeight(h);
  });

  const runImplementTools = async (agent: AgentDefinition) => {
    if (!provider || !config) return;
    setImplementingTools(true);
    setImplementStatus("Reading tools...");
    try {
      const { fixed } = await implementAgentTools(agent, provider, config, (msg) => {
        setImplementStatus(msg);
      });
      setImplementStatus(`✓ Implemented ${fixed} tool${fixed !== 1 ? "s" : ""}. Restart agav to reload.`);
    } catch (err) {
      setImplementStatus(`✗ Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    setImplementingTools(false);
  };

  const computeReadiness = async (agentList: AgentDefinition[]) => {
    const { getMissingCredentials } = await import("../agents/credentials.js");
    const result: ReadinessMap = {};
    for (const agent of agentList) {
      const key = agent.alias || agent.manifest.name;
      const required = agent.manifest["required-config"] ?? [];
      if (required.length === 0) {
        result[key] = { ready: true, missing: [] };
      } else {
        const missing = await getMissingCredentials(resolveConfigDir(agent), agent.manifest);
        result[key] = { ready: missing.length === 0, missing };
      }
    }
    setReadinessMap(result);
  };

  const loadAllRuntimeConfigs = async (agentList: AgentDefinition[]) => {
    const configs: Record<string, Record<string, string>> = {};
    for (const agent of agentList) {
      const key = agent.alias || agent.manifest.name;
      configs[key] = await loadAgentConfig(resolveConfigDir(agent));
    }
    setRuntimeConfigs(configs);
  };

  useEffect(() => {
    loadAgents()
      .then((loaded) => {
        setAgents(loaded);
        setLoading(false);
        computeReadiness(loaded);
        loadAllRuntimeConfigs(loaded);
      })
      .catch(() => {
        setLoading(false);
      });
    loadRegistry().then((reg) => setRegistryEntries(reg.agents));
  }, []);

  const reloadAgents = async () => {
    setLoading(true);
    const loaded = await loadAgents();
    setAgents(loaded);
    const { setCachedAgents } = await import("../agents/loader.js");
    setCachedAgents(loaded);
    setLoading(false);
    computeReadiness(loaded);
    loadAllRuntimeConfigs(loaded);
    loadRegistry().then((reg) => setRegistryEntries(reg.agents));
  };

  // Keep the hub in sync without setting loading, which would unmount the manager.
  const managerAdapter = useMemo(() => ({
    ...agentsAdapter,
    list: async () => {
      const items = await agentsAdapter.list();
      const loaded = getCachedAgents();
      setAgents(loaded);
      await Promise.all([computeReadiness(loaded), loadAllRuntimeConfigs(loaded)]);
      const registry = await loadRegistry();
      setRegistryEntries(registry.agents);
      return items;
    },
  }), []);

  const saveNativeTools = async (agent: AgentDefinition, names: Set<string>) => {
    const manifestPath = join(agent.path, "AGENT.md");
    const content = await readFile(manifestPath, "utf-8");
    const match = content.match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n)([\s\S]*)$/);
    if (!match) throw new Error("Invalid AGENT.md format: missing YAML frontmatter");

    const manifest = yamlParse(match[2]) as Record<string, unknown>;
    if (names.size > 0) manifest["native-tools"] = [...names];
    else delete manifest["native-tools"];

    const updated = `${match[1]}${yamlStringify(manifest)}---\n${match[4]}`;
    const tempPath = `${manifestPath}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tempPath, updated, "utf-8");
    await rename(tempPath, manifestPath);
  };

  const enterConfigView = async (agent: AgentDefinition, from: "list" | "inspect") => {
    const agentKey = agent.alias || agent.manifest.name;
    const existingConfig = await loadAgentConfig(resolveConfigDir(agent));
    setRuntimeConfigs((prev) => ({ ...prev, [agentKey]: existingConfig }));
    setConfigEditIndex(0);
    setConfigEditKey("");
    setConfigEditBuffer("");
    setConfigEditing(false);
    setNativeToolNames(new Set(agent.manifest["native-tools"] ?? []));
    setNativeToolsIndex(0);
    setNativeToolsEditing(false);
    setConfigSavedKeys({});
    setConfigError(null);
    setConfigEntryPoint(from);
    scrollControls.current?.scrollToBottom();
    setListView("config");
  };

  const handleInstallComplete = () => {
    setActiveTab("list");
    setSelectedIndex(0);
    setListView("list");
  };

  const handleCreateComplete = () => {
    setActiveTab("list");
    setSelectedIndex(0);
    setListView("list");
  };

  const filteredAgents = agents;

  const isEditingConfig = listView === "config" && (configEditing || configPickerActive || nativeToolsEditing);
  const canSwitchTab = !(isEditingConfig || marketplaceBusy || managerBusy || createBusy);
  // The parent also supplies pointer motion to the Marketplace rows.
  usePointerMotion(!loading && canSwitchTab);

  const switchTab = (tab: Tab) => {
    if (!canSwitchTab) return false;
    scrollControls.current?.scrollToBottom();
    setActiveTab(tab);
    if (tab !== "create") setSelectedIndex(0);
    if (tab === "list") setListView("list");
    return true;
  };

  const clickTab = (tab: Tab) => (event: MouseEventData) => {
    if (event.button !== 0 || event.ctrl || event.alt || event.shift) return;
    if (switchTab(tab)) event.stopPropagation?.();
  };

  useInput(async (input, key) => {
    const tab = input === "1" ? "list" : input === "2" ? "marketplace" : input === "3" ? "create" : undefined;
    if (tab && switchTab(tab)) return;

    if (activeTab === "list") {
      if (listView === "list") {
        // Shared resource manager owns list input.
      } else if (listView === "inspect") {
        const agent = filteredAgents[selectedIndex];
        const hasTODOTools = agent?.tools.some(t => t.schema.description?.includes("TODO"));
        if (input === "f" && agent && provider && config && agent.origin === "global" && hasTODOTools) {
          runImplementTools(agent);
        } else if (input === "e" && agent) {
          await enterConfigView(agent, "inspect");
        } else if (key.escape || input === "b") {
          scrollControls.current?.scrollToBottom();
          setListView("list");
        }
      } else if (listView === "config") {
        const agent = filteredAgents[selectedIndex];
        if (!agent) return;
        const agentKey = agent.alias || agent.manifest.name;
        const items = getConfigItems(agent);

        const saveConfigValue = async (value: string) => {
          setConfigError(null);
          try {
            const dir = resolveConfigDir(agent);
            await mkdir(dir, { recursive: true });
            const existing = await loadAgentConfig(dir);
            const merged: Record<string, string> = { ...existing };
            if (value) { merged[configEditKey] = value; } else { delete merged[configEditKey]; }
            await saveAgentConfig(dir, merged);
            setRuntimeConfigs((prev) => ({ ...prev, [agentKey]: merged }));
            setConfigSavedKeys((prev) => ({ ...prev, [configEditKey]: value }));
            computeReadiness(agents);
          } catch (err) {
            setConfigError(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        };

        if (nativeToolsEditing) {
          if (key.escape) {
            setNativeToolsEditing(false); setConfigError(null);
          } else if (key.upArrow) {
            setNativeToolsIndex((i) => Math.max(0, i - 1));
          } else if (key.downArrow) {
            setNativeToolsIndex((i) => Math.min(nativeTools.length - 1, i + 1));
          } else if (input === " ") {
            const tool = nativeTools[nativeToolsIndex];
            if (tool) {
              setNativeToolNames((prev) => {
                const next = new Set(prev);
                if (next.has(tool.schema.name)) next.delete(tool.schema.name);
                else next.add(tool.schema.name);
                return next;
              });
            }
          } else if (key.return) {
            try {
              await saveNativeTools(agent, nativeToolNames);
              setConfigSavedKeys((prev) => ({ ...prev, "native-tools": "saved" }));
              setNativeToolsEditing(false);
              await reloadAgents();
            } catch (err) {
              setConfigError(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        } else if (configPickerActive) {
          if (key.escape) {
            setConfigPickerActive(false); setConfigError(null);
          } else if (key.upArrow) {
            setConfigPickerIndex((i) => Math.max(0, i - 1));
          } else if (key.downArrow) {
            setConfigPickerIndex((i) => Math.min(configPickerItems.length - 1, i + 1));
          } else if (key.return) {
            const chosen = configPickerIndex === 0 ? "" : configPickerItems[configPickerIndex];
            await saveConfigValue(chosen);
            setConfigPickerActive(false);
            setConfigEditing(false);
          }
        } else if (configEditing) {
          if (key.escape) {
            setConfigEditing(false); setConfigError(null);
          } else if (key.return) {
            await saveConfigValue(configEditBuffer);
            setConfigEditing(false);
          } else if (key.delete) {
            setConfigEditBuffer("");
          } else if (key.backspace) {
            setConfigEditBuffer((b) => b.slice(0, -1));
          } else if (input && input.length === 1) {
            setConfigEditBuffer((b) => b + input);
          }
        } else {
          if (key.escape) {
            scrollControls.current?.scrollToBottom();
            setListView(configEntryPoint); setConfigError(null);
          } else if (key.upArrow) {
            setConfigEditIndex((i) => Math.max(0, i - 1)); setConfigError(null);
          } else if (key.downArrow) {
            setConfigEditIndex((i) => Math.min(items.length - 1, i + 1)); setConfigError(null);
          } else if (key.return && items[configEditIndex]) {
            const selectedItem = items[configEditIndex]!;
            const existingConfig = runtimeConfigs[agentKey] ?? {};
            setConfigEditKey(selectedItem.key);
            setConfigEditBuffer(existingConfig[selectedItem.key] ?? "");
            setConfigError(null);

            if (selectedItem.type === "native-tools") {
              setNativeToolsIndex(0);
              setNativeToolsEditing(true);
            } else if (selectedItem.key === "model") {
              const modelItems: string[] = [];
              const fetches: Promise<string[]>[] = [];
              if (config?.anthropicApiKey) {
                fetches.push(
                  fetch("https://api.anthropic.com/v1/models", {
                    headers: { "x-api-key": config?.anthropicApiKey ?? "", "anthropic-version": "2023-06-01" },
                    signal: AbortSignal.timeout(5000),
                  }).then(r => r.ok ? r.json() : { data: [] })
                    .then((d: any) => (d.data ?? []).map((m: any) => m.id).sort())
                    .catch(() => [])
                );
              }
              if (config?.openaiApiKey) {
                fetches.push(
                  fetch("https://api.openai.com/v1/models", {
                    headers: { Authorization: `Bearer ${config.openaiApiKey}` },
                    signal: AbortSignal.timeout(5000),
                  }).then(r => r.ok ? r.json() : { data: [] })
                    .then((d: any) => (d.data ?? [])
                      .map((m: any) => m.id)
                      .filter((id: string) => /^(gpt-|o[0-9])/.test(id) && !/embed|whisper|tts|image/.test(id))
                      .sort())
                    .catch(() => [])
                );
              }
              const results = await Promise.allSettled(fetches);
              for (const r of results) {
                if (r.status === "fulfilled") modelItems.push(...r.value);
              }

              if (!modelItems.length) {
                setConfigEditing(true);
              } else {
                const allItems = ["(inherit session)", ...modelItems];
                const currentVal = existingConfig["model"] ?? "";
                const currentIdx = allItems.indexOf(currentVal);
                setConfigPickerItems(allItems);
                setConfigPickerIndex(currentIdx >= 0 ? currentIdx : 0);
                setConfigPickerActive(true);
              }
            } else if (selectedItem.key === "effort") {
              const allItems = ["(inherit session)", ...EFFORT_VALUES];
              const currentVal = existingConfig["effort"] ?? "";
              const currentIdx = allItems.indexOf(currentVal);
              setConfigPickerItems(allItems);
              setConfigPickerIndex(currentIdx >= 0 ? currentIdx : 0);
              setConfigPickerActive(true);
            } else {
              setConfigEditing(true);
            }
          }
        }
      }
    }
  });

  usePaste((text) => {
    if (listView === "config" && configEditing && !configEditKey.match(/^(model|effort)$/)) {
      const cleaned = text.replace(/\n/g, "").trim();
      setConfigEditBuffer((b) => b + cleaned);
    }
  });

  if (loading) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text>Loading agents...</Text>
      </Box>
    );
  }

  const selectedAgent = filteredAgents[selectedIndex];

  return (
    <Box flexDirection="column" height={tuiHeight} padding={1}>
      <Box flexDirection="column" flexShrink={0}>
      <Box marginBottom={1}>
        <Text bold>Agents Management</Text>
      </Box>

      <Box marginBottom={1}>
        <HoverText color={activeTab === "list" ? "cyan" : "gray"} onClick={canSwitchTab ? clickTab("list") : undefined}>
          [1] List
        </HoverText>
        <Text> </Text>
        <HoverText color={activeTab === "marketplace" ? "cyan" : "gray"} onClick={canSwitchTab ? clickTab("marketplace") : undefined}>
          [2] Marketplace
        </HoverText>
        <Text> </Text>
        <HoverText color={activeTab === "create" ? "cyan" : "gray"} onClick={canSwitchTab ? clickTab("create") : undefined}>
          [3] Create
        </HoverText>
      </Box>
      </Box>

      <Box ref={scrollSlotRef} flexGrow={1} flexDirection="column">
      <ScrollBox height={scrollHeight} controls={scrollControls}>
      {activeTab === "list" && listView === "list" && (
        <ResourceManager adapter={managerAdapter} height={scrollHeight} onExit={onExit} onBusyChange={setManagerBusy}
          actions={[{ key: "c", label: "Configure", run: async (item) => {
            if (!item) return;
            const loaded = await loadAgents();
            setAgents(loaded);
            const idx = loaded.findIndex((a) => (a.alias || a.manifest.name) === item.id);
            if (idx < 0) throw new Error("Agent no longer exists.");
            setSelectedIndex(idx);
            await enterConfigView(loaded[idx]!, "list");
          } }, { key: "v", label: "Agent diagnostics", run: async (item) => {
            if (!item) return;
            const loaded = await loadAgents();
            setAgents(loaded);
            const idx = loaded.findIndex((a) => (a.alias || a.manifest.name) === item.id);
            if (idx < 0) throw new Error("Agent no longer exists.");
            setSelectedIndex(idx);
            setListView("inspect");
          } }]}
        />
      )}
      {activeTab === "list" && listView === "inspect" && selectedAgent && (
        <Box flexDirection="column">
          <InspectView
            agent={selectedAgent}
            readiness={readinessMap[selectedAgent.alias || selectedAgent.manifest.name]}
            runtimeConfig={runtimeConfigs[selectedAgent.alias || selectedAgent.manifest.name]}
            sessionModel={config?.model}
            sessionEffort={config?.effort}
            sessionProvider={config?.provider}
          />
          {implementingTools && implementStatus && (
            <Box marginTop={1}><Text color="cyan">{implementStatus}</Text></Box>
          )}
          {!implementingTools && implementStatus && (
            <Box marginTop={1}>
              <Text color={implementStatus.startsWith("✓") ? "green" : "yellow"}>{implementStatus}</Text>
            </Box>
          )}
        </Box>
      )}
      {activeTab === "list" && listView === "config" && selectedAgent && (
        <ConfigEditView
          agent={selectedAgent}
          items={getConfigItems(selectedAgent)}
          editIndex={configEditIndex}
          editKey={configEditKey}
          editBuffer={configEditBuffer}
          isEditing={configEditing}
          savedKeys={configSavedKeys}
          error={configError}
          readiness={readinessMap[selectedAgent.alias || selectedAgent.manifest.name]}
          runtimeConfig={runtimeConfigs[selectedAgent.alias || selectedAgent.manifest.name] ?? {}}
          pickerActive={configPickerActive}
          pickerItems={configPickerItems}
          pickerIndex={configPickerIndex}
          nativeToolNames={nativeToolNames}
          nativeToolsIndex={nativeToolsIndex}
          nativeToolsEditing={nativeToolsEditing}
        />
      )}
      {activeTab === "marketplace" && (
        <MarketplaceTab
          onReloadAgents={reloadAgents}
          onExit={onExit}
          installedAgents={new Map(agents.map((a) => [a.alias || a.manifest.name, { origin: a.origin, version: a.manifest.version }]))}
          onBusyChange={setMarketplaceBusy}
          onInstallComplete={handleInstallComplete}
        />
      )}
      {activeTab === "create" && (
        <CreateTab
          onReloadAgents={reloadAgents}
          onExit={onExit}
          onBusyChange={setCreateBusy}
          onCreateComplete={handleCreateComplete}
          provider={provider}
          config={config}
          agents={agents}
          registryEntries={registryEntries}
          installedAgents={new Map(agents.map((a) => [a.alias || a.manifest.name, { origin: a.origin, version: a.manifest.version }]))}
        />
      )}
      </ScrollBox>
      </Box>

      <Box flexDirection="column" flexShrink={0}>
      <Box marginTop={1} borderStyle="single" borderTop paddingTop={1}>
        {activeTab === "list" && listView === "list" && (
          <Text dimColor>
            {joinHints([keyHint("1", "List"), keyHint("2", "Marketplace"), keyHint("3", "Create")])}
          </Text>
        )}
        {activeTab === "list" && listView === "inspect" && (
          <Text dimColor>
            {(() => {
              const a = filteredAgents[selectedIndex];
              const canImplement = a && a.origin === "global" && a.tools.some(t => t.schema.description?.includes("TODO")) && provider;
              return joinHints([keyHint("e", "Edit config"), canImplement && keyHint("f", "Implement tools"), keyHint(["b", "escape"], "Back")]);
            })()}
          </Text>
        )}
        {activeTab === "list" && listView === "config" && (
          <Text dimColor>
            {nativeToolsEditing
              ? joinHints([keyHint(["up", "down"], "Navigate"), keyHint("space", "Toggle"), keyHint("enter", "Save"), keyHint("escape", "Cancel")])
              : configPickerActive
              ? joinHints([keyHint(["up", "down"], "Navigate"), keyHint("enter", "Select"), keyHint("escape", "Cancel")])
              : configEditing
              ? joinHints(["Type value", keyHint("delete", "Clear"), keyHint("enter", "Save"), keyHint("escape", "Cancel")])
              : joinHints([keyHint(["up", "down"], "Navigate"), keyHint("enter", "Edit value"), keyHint("escape", `Back to ${configEntryPoint}`)])}
          </Text>
        )}
        {activeTab === "marketplace" && (
          <Text dimColor>{joinHints([keyHint(["up", "down"], "Navigate"), keyHint(["left", "right"], "Page"), keyHint("enter", "Install"), keyHint("u", "Update"), keyHint("i", "Inspect"), keyHint("s", "Search"), keyHint("r", "Refresh"), keyHint("escape", "Exit/clear")])}</Text>
        )}
        {activeTab === "create" && (
          <Text dimColor>Create wizard — follow the step prompts above</Text>
        )}
      </Box>
      </Box>
    </Box>
  );
}
