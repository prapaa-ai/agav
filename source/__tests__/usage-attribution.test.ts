import { describe, expect, it, vi } from "vitest";
import type { Message, ToolSchema } from "../providers/types.js";
import { estimateTokens } from "../utils/tokens.js";
import {
  USAGE_COMPONENTS,
  addRequestAttribution,
  attributeMessages,
  attributeRequest,
  attributeSystemPrompt,
  emptyUsageAttribution,
  includesRecordedUsage,
  normalizeUsageAttribution,
  offsetPromptSegments,
  restoreUsageAttribution,
  type PromptSegment,
  type UsageComponents,
} from "../utils/usage-attribution.js";

vi.mock("../utils/project-instructions.js", () => ({ loadProjectInstructions: async () => "Use tabs." }));
vi.mock("../config/memory.js", () => ({ formatMemoriesForPrompt: async () => "Memories:\n- prefers concise answers" }));
vi.mock("../skills/loader.js", () => ({
  getOrLoadSkills: async () => [],
  buildSkillCatalog: () => "Available skills:\n- pdf: work with PDF files",
}));

import { refreshStableContext } from "../utils/system-prompt.js";

const total = (components: UsageComponents) => USAGE_COMPONENTS.reduce((sum, component) => sum + components[component], 0);
const nonZero = (components: UsageComponents) => Object.fromEntries(Object.entries(components).filter(([, value]) => value > 0));

describe("attributeSystemPrompt", () => {
  const prompt = "BASE PROMPT TEXT\n\nMemories: likes tests\n\nCatalog: pdf, docx";
  const memoryStart = prompt.indexOf("Memories");
  const catalogStart = prompt.indexOf("Catalog");
  const segments: PromptSegment[] = [
    { component: "memory", start: memoryStart, end: memoryStart + "Memories: likes tests".length },
    { component: "skillCatalog", start: catalogStart, end: prompt.length },
  ];

  it("counts each segment once and everything else as the base prompt", () => {
    const result = attributeSystemPrompt(prompt, segments);
    expect(result.memory).toBe(estimateTokens("Memories: likes tests"));
    expect(result.skillCatalog).toBe(estimateTokens("Catalog: pdf, docx"));
    expect(result.basePrompt).toBe(estimateTokens("BASE PROMPT TEXT\n\n") + estimateTokens("\n\n"));
    expect(nonZero(result)).toEqual({ basePrompt: result.basePrompt, memory: result.memory, skillCatalog: result.skillCatalog });
  });

  it("clips overlapping and out-of-range segments instead of counting text twice", () => {
    const overlapping: PromptSegment[] = [
      { component: "memory", start: 0, end: 10 },
      { component: "skillCatalog", start: 5, end: 10_000 },
    ];
    const result = attributeSystemPrompt(prompt, overlapping);
    expect(result.memory).toBe(estimateTokens(prompt.slice(0, 10)));
    expect(result.skillCatalog).toBe(estimateTokens(prompt.slice(10)));
    expect(result.basePrompt).toBe(0);
  });

  it("uses the fallback component for text outside the segments", () => {
    expect(nonZero(attributeSystemPrompt("Summarize this.", [], "other"))).toEqual({ other: estimateTokens("Summarize this.") });
    expect(total(attributeSystemPrompt(undefined))).toBe(0);
  });
});

describe("attributeMessages", () => {
  const messages: Message[] = [
    { role: "user", content: [
      { type: "text", text: "Please fix the failing test" },
      { type: "text", text: "<environment-context>\nbranch: main\n</environment-context>" },
    ] },
    { role: "assistant", content: [
      { type: "text", text: "Reading the file." },
      { type: "tool_use", toolCallId: "c1", toolName: "read_file", toolInput: { path: "a.ts" } },
    ] },
    { role: "user", content: [{ type: "tool_result", toolCallId: "c1", toolResult: "export const a = 1;" }] },
    { role: "user", content: [{ type: "text", text: "[Previous tool result c0] old output" }] },
  ];

  it("separates conversation text, tool results and the per-turn context block", () => {
    const result = attributeMessages(messages);
    expect(result.toolResults).toBe(
      estimateTokens("export const a = 1;") + 3 + 4 // result, call id, message overhead
      + estimateTokens("[Previous tool result c0] old output") + 4,
    );
    expect(result.other).toBe(estimateTokens("<environment-context>\nbranch: main\n</environment-context>"));
    expect(result.conversation).toBe(
      estimateTokens("Please fix the failing test") + 4
      + estimateTokens("Reading the file.") + estimateTokens(JSON.stringify({ path: "a.ts" })) + estimateTokens("read_file") + 2 + 3 + 4,
    );
    expect(nonZero(result)).toEqual({ conversation: result.conversation, toolResults: result.toolResults, other: result.other });
  });

  it("counts tool-result images as tool results", () => {
    const image: Message = { role: "user", content: [{ type: "tool_result", toolCallId: "c2", toolResultContent: [
      { type: "image", imageData: "x".repeat(4_500), imageMediaType: "image/png" },
    ] }] };
    const result = attributeMessages([image]);
    expect(result.toolResults).toBeGreaterThan(0);
    expect(result.conversation).toBe(0);
  });

  it("lets a claim split a known text block, matching compacted copies by content", () => {
    const text = "Skill body: always check the spec\n\nUser request: review a.ts";
    const skill: Message = { role: "user", content: [{ type: "text", text }] };
    const claim = (candidate: string) => candidate === text ? { skillInstructions: 9, conversation: 6 } : undefined;
    // Compaction rebuilds message objects; the claim must still apply.
    for (const message of [skill, structuredClone(skill)]) {
      expect(nonZero(attributeMessages([message], claim))).toEqual({ skillInstructions: 9 + 4, conversation: 6 });
    }
    const other: Message = { role: "user", content: [{ type: "text", text: "unrelated" }] };
    expect(nonZero(attributeMessages([other], claim))).toEqual({ conversation: estimateTokens("unrelated") + 4 });
  });
});

describe("attributeRequest", () => {
  const tools: ToolSchema[] = [
    { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
    { name: "github__create_issue", description: "Create an issue", inputSchema: { type: "object" } },
  ];
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }];

  it("splits built-in and MCP tool schemas and sums the request without overlap", () => {
    const result = attributeRequest({
      systemPrompt: "You are Agav.", tools, isMcpTool: (name) => name.includes("__"), messages,
    });
    const schemaTokens = (schema: ToolSchema) => estimateTokens(schema.name) + estimateTokens(schema.description) + estimateTokens(JSON.stringify(schema.inputSchema));
    expect(result.builtinTools).toBe(schemaTokens(tools[0]!));
    expect(result.mcpTools).toBe(schemaTokens(tools[1]!));
    expect(result.basePrompt).toBe(estimateTokens("You are Agav."));
    expect(total(result)).toBe(result.builtinTools + result.mcpTools + result.basePrompt + result.conversation);
  });

  it("counts content again each time a later request resends it", () => {
    const request = attributeRequest({ messages: [{ role: "user", content: [{ type: "tool_result", toolCallId: "c", toolResult: "big result" }] }] });
    const once = addRequestAttribution(undefined, request);
    const thrice = addRequestAttribution(addRequestAttribution(once, request), request);
    expect(thrice.requests).toBe(3);
    expect(thrice.components.toolResults).toBe(3 * request.toolResults);
  });
});

describe("includesRecordedUsage", () => {
  const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0 };
  const attribution = addRequestAttribution(undefined, attributeRequest({ systemPrompt: "x", messages: [] }));

  it("accepts a pair that adds to the recorded one and rejects a lower, stale pair", () => {
    const recorded = { tokenUsage: usage, usageAttribution: attribution };
    const grown = { tokenUsage: { ...usage, inputTokens: 150 }, usageAttribution: addRequestAttribution(attribution, attribution.components) };
    expect(includesRecordedUsage(grown, recorded)).toBe(true);
    expect(includesRecordedUsage(recorded, recorded)).toBe(true);
    expect(includesRecordedUsage(recorded, grown)).toBe(false);
    // Lower in a single field, or fewer attributed requests, is still stale.
    expect(includesRecordedUsage({ tokenUsage: { ...usage, cacheReadTokens: 4 }, usageAttribution: attribution }, recorded)).toBe(false);
    expect(includesRecordedUsage({ tokenUsage: usage }, recorded)).toBe(false);
    // Anything includes nothing.
    expect(includesRecordedUsage({}, {})).toBe(true);
    expect(includesRecordedUsage(recorded, {})).toBe(true);
  });
});

describe("persisted attribution", () => {
  it("rejects malformed data rather than showing bad numbers", () => {
    const valid = addRequestAttribution(undefined, attributeRequest({ systemPrompt: "x", messages: [] }));
    expect(normalizeUsageAttribution(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    expect(normalizeUsageAttribution({ ...valid, version: 2 })).toBeUndefined();
    expect(normalizeUsageAttribution({ ...valid, components: { ...valid.components, toolResults: -1 } })).toBeUndefined();
    expect(normalizeUsageAttribution({ ...valid, requests: "3" })).toBeUndefined();
    expect(normalizeUsageAttribution(null)).toBeUndefined();
  });

  it("restores saved attribution, marks legacy usage as partial, and starts empty otherwise", () => {
    const saved = addRequestAttribution(undefined, attributeRequest({ systemPrompt: "x", messages: [] }));
    const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(restoreUsageAttribution(saved, usage)).toEqual(saved);
    expect(restoreUsageAttribution(undefined, usage)).toEqual(emptyUsageAttribution(true));
    expect(restoreUsageAttribution(undefined, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeUndefined();
    expect(restoreUsageAttribution(undefined, undefined)).toBeUndefined();
  });
});

describe("refreshStableContext segments", () => {
  it("reports exact spans for memory and the skill catalog, but not project instructions", async () => {
    const segments: PromptSegment[] = [];
    const text = await refreshStableContext(undefined, segments);
    expect(segments.map((segment) => [segment.component, text.slice(segment.start, segment.end)])).toEqual([
      ["memory", "Memories:\n- prefers concise answers"],
      ["skillCatalog", "Available skills:\n- pdf: work with PDF files"],
    ]);
    expect(text.startsWith("Project instructions:\nUse tabs.")).toBe(true);
    // Unchanged output for callers that do not ask for segments.
    expect(await refreshStableContext()).toBe(text);
  });

  it("keeps spans valid after the stable context is appended to the base prompt", async () => {
    const segments: PromptSegment[] = [];
    const stable = await refreshStableContext(undefined, segments);
    const base = "You are Agav.";
    const prompt = `${base}\n\n${stable}`;
    const shifted = offsetPromptSegments(segments, base.length + 2);
    const result = attributeSystemPrompt(prompt, shifted);
    expect(result.memory).toBe(estimateTokens("Memories:\n- prefers concise answers"));
    expect(result.skillCatalog).toBe(estimateTokens("Available skills:\n- pdf: work with PDF files"));
    expect(result.basePrompt).toBeGreaterThan(estimateTokens(base));
  });
});
