import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  MIN_DEDUP_READ_TOKENS,
  MIN_PREVIEW_TOKENS,
  PARALLEL_BATCH_BUDGET_TOKENS,
  PROVIDER_REQUEST_OVERHEAD_TOKENS,
  estimateRequestTokens,
  leanRequestView,
} from "../agent/lean-context.js";
import { AttemptLedger } from "../agent/attempt-ledger.js";
import { ConversationState } from "../agent/conversation.js";
import { runAgentLoop, type AgentEvent } from "../agent/loop.js";
import type { OptimizationPolicy } from "../agent/optimization.js";
import { RetryProvider } from "../providers/retry.js";
import type { ContentBlock, LLMProvider, StreamEvent, StreamParams, ToolSchema } from "../providers/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { createSubagentTool } from "../tools/subagent.js";
import { agentToTool } from "../agents/registry-factory.js";
import type { AgentDefinition } from "../agents/types.js";
import { executeSkill } from "../skills/executor.js";
import type { SkillDefinition } from "../skills/types.js";
import type { AgavConfig } from "../config/config.js";
import { estimateTokens } from "../utils/tokens.js";
import type { UsageComponents } from "../utils/usage-attribution.js";

const LEAN_POLICY: OptimizationPolicy = Object.freeze({ version: 1, mode: "lean", source: "session" });
const UNSET_POLICY: OptimizationPolicy = Object.freeze({ version: 1, source: "unset" });

async function collectEvents(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function makeLines(count: number, prefix = "export const value"): string {
  return Array.from(
    { length: count },
    (_, i) => `${prefix}_${i + 1} = "line_${i + 1}_payload_data_alpha_beta_gamma_delta_epsilon";`,
  ).join("\n");
}

function makeParallelReadRequest(
  files: Array<{
    id: string;
    path: string;
    content: string;
    startLine?: number;
    endLine?: number;
    encoding?: string;
    withContentBlocks?: boolean;
  }>,
  overrides: Partial<StreamParams> = {},
): StreamParams {
  const toolUses: ContentBlock[] = files.map((file) => ({
    type: "tool_use",
    toolCallId: file.id,
    toolName: "read_file",
    toolInput: {
      path: file.path,
      ...(file.startLine !== undefined ? { start_line: file.startLine } : {}),
      ...(file.endLine !== undefined ? { end_line: file.endLine } : {}),
      ...(file.encoding !== undefined ? { encoding: file.encoding } : {}),
    },
  }));
  const toolResults: ContentBlock[] = files.map((file) => ({
    type: "tool_result",
    toolCallId: file.id,
    toolResult: file.content,
    ...(file.withContentBlocks ? { toolResultContent: [{ type: "text", text: file.content }] } : {}),
    isError: false,
  }));
  return {
    optimizationPolicy: LEAN_POLICY,
    model: "claude-opus-5",
    systemPrompt: "You are a helpful coding assistant.",
    messages: [
      { role: "user", content: [{ type: "text", text: "Inspect these files." }] },
      { role: "assistant", content: toolUses },
      { role: "user", content: toolResults },
    ],
    ...overrides,
  };
}

describe("leanRequestView", () => {
  describe("mode gating", () => {
    it("returns the exact request unchanged outside Lean or when context is disabled", () => {
      const largeBatch = makeParallelReadRequest(
        Array.from({ length: 6 }, (_, i) => ({
          id: `call-${i}`,
          path: `src/file-${i}.ts`,
          content: makeLines(400),
        })),
      );

      const disabledContext: OptimizationPolicy = { ...LEAN_POLICY, disabledLeanFeatures: ["context"] };
      const disabledReads: StreamParams = { ...largeBatch, optimizationPolicy: { ...LEAN_POLICY, disabledLeanFeatures: ["reads"] } };
      expect(leanRequestView(disabledReads)).not.toBe(disabledReads);
      for (const policy of [undefined, UNSET_POLICY, disabledContext]) {
        const req: StreamParams = { ...largeBatch, optimizationPolicy: policy };
        expect(leanRequestView(req)).toBe(req);
      }
    });
  });

  describe("whole-request estimation (F07 / C07)", () => {
    it("accounts for system prompt, tool schemas, messages, media, overhead, and output headroom", () => {
      const bigTools: ToolSchema[] = Array.from({ length: 30 }, (_, i) => ({
        name: `mcp_server_tool_${i}`,
        description: `Tool description ${i} `.repeat(40),
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query ".repeat(20) },
          },
        },
      }));
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "unknown-custom-model",
        systemPrompt: "System instruction ".repeat(100),
        tools: bigTools,
        maxTokens: 16_000,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Look at this image" },
              { type: "image", imageData: "A".repeat(15_000), imageMediaType: "image/png" },
            ],
          },
        ],
      };

      const est = estimateRequestTokens(request);
      expect(est.contextWindowKnown).toBe(false);
      expect(est.contextWindow).toBe(128_000);
      expect(est.warningThreshold).toBe(100_000);
      expect(est.systemTokens).toBeGreaterThan(0);
      expect(est.toolTokens).toBeGreaterThan(0);
      expect(est.messageTokens).toBeGreaterThan(0);
      expect(est.mediaTokens).toBeGreaterThan(0);
      expect(est.providerOverheadTokens).toBe(PROVIDER_REQUEST_OVERHEAD_TOKENS);
      expect(est.outputReserveTokens).toBe(16_000);
      expect(est.totalInputTokens).toBe(
        est.systemTokens + est.toolTokens + est.messageTokens + est.providerOverheadTokens,
      );
      expect(est.totalTokens).toBe(est.totalInputTokens + est.outputReserveTokens);
      expect(est.availableInputTokens).toBe(128_000 - 16_000);
      expect(est.softTargetInputTokens).toBe(100_000);
    });

    it("uses conservative default output headroom when maxTokens is omitted", () => {
      const est = estimateRequestTokens({
        optimizationPolicy: LEAN_POLICY,
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      });
      expect(est.contextWindowKnown).toBe(true);
      expect(est.outputReserveTokens).toBe(DEFAULT_OUTPUT_RESERVE_TOKENS);
    });

    it("bounds a single eligible read_file when large tool schemas + system prompt push whole request past soft target", () => {
      const hugeTools: ToolSchema[] = Array.from({ length: 65 }, (_, i) => ({
        name: `mcp_catalog_tool_${i}`,
        description: `Detailed schema documentation for integration ${i} with parameters and return shape `.repeat(55),
        inputSchema: {
          type: "object",
          properties: {
            payload: { type: "string", description: "Structured parameter payload with nested schema fields ".repeat(35) },
          },
        },
      }));
      const readContent = makeLines(2_000);
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "gpt-4o",
        systemPrompt: "Follow all project rules carefully. ".repeat(400),
        tools: hugeTools,
        maxTokens: 12_000,
        messages: [
          { role: "user", content: [{ type: "text", text: "Read the big module" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "read-1", toolName: "read_file", toolInput: { path: "src/big.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "read-1", toolResult: readContent, isError: false }],
          },
        ],
      };

      const before = estimateRequestTokens(request);
      expect(before.exceedsSoftTarget).toBe(true);

      const view = leanRequestView(request);
      expect(view).not.toBe(request);

      const after = estimateRequestTokens(view);
      expect(after.totalInputTokens).toBeLessThan(before.totalInputTokens);
      expect(after.totalInputTokens).toBeLessThanOrEqual(before.softTargetInputTokens);

      const projected = view.messages[2]!.content[0]!.toolResult!;
      expect(projected).toContain("[Lean context preview: showing lines 1-");
      expect(projected).toContain('Re-read current file contents with read_file path="src/big.ts" start_line=');
      expect(projected).toContain("not a historical snapshot");
    });
  });

  describe("parallel tool batches (C12)", () => {
    it("bounds 10 large parallel read_file results fairly within the batch aggregate budget with honest recovery notice", () => {
      const request = makeParallelReadRequest(
        Array.from({ length: 10 }, (_, i) => ({
          id: `call-${i}`,
          path: `src/module-${i}.ts`,
          content: makeLines(500, `export const mod${i}_item`),
          withContentBlocks: true,
        })),
      );

      const snapshot = structuredClone(request);
      const view = leanRequestView(request);

      // Source request and transcript must never be mutated.
      expect(request).toEqual(snapshot);
      expect(view).not.toBe(request);

      const resultBlocks = view.messages[2]!.content;
      expect(resultBlocks).toHaveLength(10);

      let aggregateTokens = 0;
      const perResultTokens: number[] = [];
      for (let i = 0; i < 10; i++) {
        const block = resultBlocks[i]!;
        expect(block.type).toBe("tool_result");
        expect(block.toolCallId).toBe(`call-${i}`);
        expect(block.isError).toBe(false);
        expect(block.toolResult).toBeDefined();
        expect(block.toolResultContent).toHaveLength(1);
        expect(block.toolResultContent![0]!.text).toBe(block.toolResult);

        const text = block.toolResult!;
        expect(text).toContain(`[Lean context preview: showing lines 1-`);
        expect(text).toContain(`Re-read current file contents with read_file path="src/module-${i}.ts" start_line=`);
        expect(text).toContain("not a historical snapshot");

        const tokens = estimateTokens(text);
        aggregateTokens += tokens;
        perResultTokens.push(tokens);
      }

      expect(aggregateTokens).toBeLessThanOrEqual(PARALLEL_BATCH_BUDGET_TOKENS);
      expect(Math.max(...perResultTokens) - Math.min(...perResultTokens)).toBeLessThan(200);
    });

    it("preserves small read_file results untouched while splitting remaining budget fairly among large ones", () => {
      const smallContent = makeLines(8, "const tiny");
      const largeContent = makeLines(1_000, "export const big");
      const request = makeParallelReadRequest([
        { id: "small-1", path: "src/tiny-a.ts", content: smallContent },
        { id: "small-2", path: "src/tiny-b.ts", content: smallContent },
        { id: "large-1", path: "src/large-a.ts", content: largeContent },
        { id: "large-2", path: "src/large-b.ts", content: largeContent },
      ]);

      const view = leanRequestView(request);
      const blocks = view.messages[2]!.content;

      expect(blocks[0]!.toolResult).toBe(smallContent);
      expect(blocks[1]!.toolResult).toBe(smallContent);
      expect(blocks[2]!.toolResult).toContain('read_file path="src/large-a.ts" start_line=');
      expect(blocks[3]!.toolResult).toContain('read_file path="src/large-b.ts" start_line=');

      const large1Tokens = estimateTokens(blocks[2]!.toolResult!);
      const large2Tokens = estimateTokens(blocks[3]!.toolResult!);
      expect(Math.abs(large1Tokens - large2Tokens)).toBeLessThan(200);
      expect(large1Tokens + large2Tokens + estimateTokens(smallContent) * 2).toBeLessThanOrEqual(
        PARALLEL_BATCH_BUDGET_TOKENS,
      );
    });

    it("preserves ranged read_file start_line, end_line, and encoding in recovery guidance", () => {
      const body = makeLines(1_000, "const ranged");
      const rangedText = `[Lines 100-1099 from /repo/src/ranged.ts]\n${body}`;
      const request = makeParallelReadRequest([
        { id: "r1", path: "src/ranged.ts", content: rangedText, startLine: 100, endLine: 1099, encoding: "latin1" },
        { id: "r2", path: "src/other.ts", content: makeLines(1_000, "const other") },
      ]);

      const view = leanRequestView(request);
      const r1Text = view.messages[2]!.content[0]!.toolResult!;
      expect(r1Text.startsWith("[Lines 100-1099 from /repo/src/ranged.ts]\n")).toBe(true);
      expect(r1Text).toMatch(
        /\[Lean context preview: showing lines 100-\d+ of "src\/ranged\.ts" \(remaining lines omitted from this request view\)\. Re-read current file contents with read_file path="src\/ranged\.ts" start_line=\d+ end_line=1099 encoding="latin1" \(reflects current file on disk, not a historical snapshot\)\.\]$/,
      );
    });

    it("preserves errors in a read-only parallel batch verbatim and accounts for them in batch budget", () => {
      const errorText = `Error: ENOENT: no such file or directory\n${"detail line\n".repeat(120)}`;
      const largeRead = makeLines(1_000, "export const data");
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "claude-opus-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "Check files" }] },
          {
            role: "assistant",
            content: [
              { type: "tool_use", toolCallId: "err-1", toolName: "read_file", toolInput: { path: "src/missing.ts" } },
              { type: "tool_use", toolCallId: "read-1", toolName: "read_file", toolInput: { path: "src/a.ts" } },
              { type: "tool_use", toolCallId: "read-2", toolName: "read_file", toolInput: { path: "src/b.ts" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "err-1", toolResult: errorText, isError: true },
              { type: "tool_result", toolCallId: "read-1", toolResult: largeRead, isError: false },
              { type: "tool_result", toolCallId: "read-2", toolResult: largeRead, isError: false },
            ],
          },
        ],
      };

      const view = leanRequestView(request);
      const blocks = view.messages[2]!.content;
      expect(blocks[0]!.toolResult).toBe(errorText);
      expect(blocks[0]!.isError).toBe(true);
      expect(blocks[1]!.toolResult).toContain('read_file path="src/a.ts" start_line=');
      expect(blocks[2]!.toolResult).toContain('read_file path="src/b.ts" start_line=');
    });
  });

  describe("audit safety invariants: no filesystem probing, no stale file assumptions, no touching diagnostics (F09)", () => {
    it("never probes or trims tool outputs that advertise artifact paths (even existing files like /etc/hosts or package.json)", () => {
      const shellText = `${makeLines(1_000, "stdout_line")}\nFull output saved to: /home/pranav/cli/agav/package.json\nUse read_file with path and line ranges.`;
      const toolText = `${makeLines(1_000, "tool_line")}\n\n[Output truncated. Complete returned text: "/home/pranav/cli/agav/package.json". Use read_file with start_line/end_line or grep_search on this path to retrieve specific sections.]`;
      const fetchText = `${makeLines(1_000, "response_line")}\nFull response saved to: /home/pranav/cli/agav/package.json\nUse read_file with path and line ranges.`;

      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "claude-opus-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "Run checks" }] },
          {
            role: "assistant",
            content: [
              { type: "tool_use", toolCallId: "s1", toolName: "run_command", toolInput: { command: "ls -la" } },
              { type: "tool_use", toolCallId: "t1", toolName: "grep_search", toolInput: { pattern: "foo" } },
              { type: "tool_use", toolCallId: "f1", toolName: "fetch_url", toolInput: { url: "https://example.com" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "s1", toolResult: shellText, isError: false },
              { type: "tool_result", toolCallId: "t1", toolResult: toolText, isError: false },
              { type: "tool_result", toolCallId: "f1", toolResult: fetchText, isError: false },
            ],
          },
        ],
      };

      expect(leanRequestView(request)).toBe(request);
    });

    it("leaves read_file results untouched when any potentially-mutating tool ran in the same batch or later", () => {
      const base = makeParallelReadRequest([
        { id: "r1", path: "src/a.ts", content: makeLines(500, "const a") },
        { id: "r2", path: "src/b.ts", content: makeLines(500, "const b") },
      ]);

      // Later edit_file
      const afterEdit: StreamParams = {
        ...base,
        messages: [
          ...base.messages,
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                toolCallId: "e1",
                toolName: "edit_file",
                toolInput: { path: "src/a.ts", old_string: "a", new_string: "b" },
              },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "e1", toolResult: "Edited src/a.ts", isError: false }],
          },
        ],
      };
      expect(leanRequestView(afterEdit)).toBe(afterEdit);

      // Same-batch run_command (could mutate workspace files or emit diagnostics)
      const withRunCommand: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "claude-opus-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "Check files and build" }] },
          {
            role: "assistant",
            content: [
              { type: "tool_use", toolCallId: "cmd-1", toolName: "run_command", toolInput: { command: "npm run build" } },
              { type: "tool_use", toolCallId: "r1", toolName: "read_file", toolInput: { path: "src/a.ts" } },
              { type: "tool_use", toolCallId: "r2", toolName: "read_file", toolInput: { path: "src/b.ts" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "cmd-1", toolResult: "ok", isError: false },
              { type: "tool_result", toolCallId: "r1", toolResult: makeLines(600), isError: false },
              { type: "tool_result", toolCallId: "r2", toolResult: makeLines(600), isError: false },
            ],
          },
        ],
      };
      expect(leanRequestView(withRunCommand)).toBe(withRunCommand);

      // Subsequent human turn (user may have edited files externally between turns)
      const afterHumanTurn: StreamParams = {
        ...base,
        messages: [
          ...base.messages,
          { role: "assistant", content: [{ type: "text", text: "Done reading." }] },
          { role: "user", content: [{ type: "text", text: "I changed src/a.ts, compare with before." }] },
        ],
      };
      expect(leanRequestView(afterHumanTurn)).toBe(afterHumanTurn);
    });

    it("never touches image tool results or PDF/document read_file calls", () => {
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "claude-opus-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "Read docs and images" }] },
          {
            role: "assistant",
            content: [
              { type: "tool_use", toolCallId: "img-1", toolName: "read_file", toolInput: { path: "diagram.png" } },
              {
                type: "tool_use",
                toolCallId: "pdf-1",
                toolName: "read_file",
                toolInput: { path: "spec.pdf", start_page: 1, end_page: 5 },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                toolCallId: "img-1",
                toolResult: "Path: diagram.png",
                toolResultContent: [
                  { type: "text", text: "Path: diagram.png" },
                  { type: "image", imageData: "A".repeat(30_000), imageMediaType: "image/png" },
                ],
                isError: false,
              },
              {
                type: "tool_result",
                toolCallId: "pdf-1",
                toolResult: makeLines(500, "pdf_page_text"),
                isError: false,
              },
            ],
          },
        ],
      };

      expect(leanRequestView(request)).toBe(request);
    });

    it("bails out completely when signed thinking or provider-specific metadata is present", () => {
      const base = makeParallelReadRequest(
        Array.from({ length: 5 }, (_, i) => ({
          id: `call-${i}`,
          path: `src/f-${i}.ts`,
          content: makeLines(500),
        })),
      );

      // 1. Claude thinking block
      const withThinking: StreamParams = {
        ...base,
        messages: [
          base.messages[0]!,
          {
            role: "assistant",
            content: [{ type: "thinking", thinking: "plan", signature: "sig-123" }, ...base.messages[1]!.content],
          },
          base.messages[2]!,
        ],
      };
      expect(leanRequestView(withThinking)).toBe(withThinking);

      // 2. Claude redacted_thinking block
      const withRedacted: StreamParams = {
        ...base,
        messages: [
          base.messages[0]!,
          {
            role: "assistant",
            content: [{ type: "redacted_thinking", data: "opaque" }, ...base.messages[1]!.content],
          },
          base.messages[2]!,
        ],
      };
      expect(leanRequestView(withRedacted)).toBe(withRedacted);

      // 3. Message thinkingPrefix
      const withPrefix: StreamParams = {
        ...base,
        messages: [
          base.messages[0]!,
          { ...base.messages[1]!, thinkingPrefix: "sha256-abc" },
          base.messages[2]!,
        ],
      };
      expect(leanRequestView(withPrefix)).toBe(withPrefix);

      // 4. Gemini / Vertex providerMetadata
      const withProviderMeta: StreamParams = {
        ...base,
        messages: [
          base.messages[0]!,
          {
            role: "assistant",
            content: base.messages[1]!.content.map((block, idx) =>
              idx === 0 ? { ...block, providerMetadata: { vertexAIThoughtSignature: "opaque-sig" } } : block,
            ),
          },
          base.messages[2]!,
        ],
      };
      expect(leanRequestView(withProviderMeta)).toBe(withProviderMeta);
    });

    it("leaves unpaired or duplicate toolCallId blocks untouched", () => {
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "claude-opus-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "Read" }] },
          {
            role: "assistant",
            content: [
              { type: "tool_use", toolCallId: "dup", toolName: "read_file", toolInput: { path: "src/a.ts" } },
              { type: "tool_use", toolCallId: "dup", toolName: "read_file", toolInput: { path: "src/b.ts" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "dup", toolResult: makeLines(500), isError: false },
              { type: "tool_result", toolCallId: "missing-id", toolResult: makeLines(500), isError: false },
            ],
          },
        ],
      };

      expect(leanRequestView(request)).toBe(request);
    });
  });

  describe("idempotency — no progressive trimming on repeated views", () => {
    it("returns the exact same view unchanged on repeated calls", () => {
      const request = makeParallelReadRequest(
        Array.from({ length: 8 }, (_, i) => ({
          id: `call-${i}`,
          path: `src/mod-${i}.ts`,
          content: makeLines(500, `export const item_${i}`),
          withContentBlocks: true,
        })),
      );

      const view1 = leanRequestView(request);
      expect(view1).not.toBe(request);

      const view2 = leanRequestView(view1);
      expect(view2).toBe(view1);
    });

    it("does not progressively trim even when the request still exceeds softTarget after hitting preview floors", () => {
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "gpt-4o",
        systemPrompt: "Instruction block ".repeat(40_000),
        messages: [
          { role: "user", content: [{ type: "text", text: "Read" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "r1", toolName: "read_file", toolInput: { path: "src/a.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "r1", toolResult: makeLines(500), isError: false }],
          },
        ],
      };

      const view1 = leanRequestView(request);
      expect(view1).not.toBe(request);
      expect(estimateTokens(view1.messages[2]!.content[0]!.toolResult!)).toBeLessThanOrEqual(MIN_PREVIEW_TOKENS);

      const view2 = leanRequestView(view1);
      expect(view2).toBe(view1);
    });
  });

  describe("exact repeated read_file deduplication (C10)", () => {
    it("deduplicates exact repeated long read_file results in the trailing batch, keeping the most recent copy intact and preserving tool pairing", () => {
      const content = makeLines(120, "export const dup_entry");
      expect(estimateTokens(content)).toBeGreaterThanOrEqual(MIN_DEDUP_READ_TOKENS);

      const request = makeParallelReadRequest([
        { id: "r1", path: "src/shared.ts", content, withContentBlocks: true },
        { id: "r2", path: "src/shared.ts", content, withContentBlocks: true },
      ]);

      const snapshot = structuredClone(request);
      const view = leanRequestView(request);

      // Never mutate source request.
      expect(request).toEqual(snapshot);
      expect(view).not.toBe(request);

      const blocks = view.messages[2]!.content;
      expect(blocks).toHaveLength(2);

      // Earlier duplicate is replaced with a concise factual reference; toolCallId & content blocks stay paired.
      expect(blocks[0]!.toolCallId).toBe("r1");
      expect(blocks[0]!.isError).toBe(false);
      expect(blocks[0]!.toolResult).toContain('[Lean context deduplicated: identical read_file output for "src/shared.ts"');
      expect(blocks[0]!.toolResult).toContain('callId="r2"');
      expect(blocks[0]!.toolResultContent).toHaveLength(1);
      expect(blocks[0]!.toolResultContent![0]!.text).toBe(blocks[0]!.toolResult);

      // Most recent copy is retained 100% intact.
      expect(blocks[1]!.toolCallId).toBe("r2");
      expect(blocks[1]!.toolResult).toBe(content);
      expect(blocks[1]!.toolResultContent![0]!.text).toBe(content);

      // Idempotent on repeated calls.
      expect(leanRequestView(view)).toBe(view);
    });

    it("deduplicates identical ranged read_file calls with matching options and avoids lossy C12 truncation when one full copy fits", () => {
      // 3 copies * ~5,800 tokens each > 12,000 batch budget, but 1 copy fits comfortably intact.
      const body = makeLines(700, "export const ranged_item");
      const content = `[Lines 10-709 from /repo/src/mod.ts]\n${body}`;
      expect(estimateTokens(content)).toBeLessThan(PARALLEL_BATCH_BUDGET_TOKENS);
      expect(estimateTokens(content) * 3).toBeGreaterThan(PARALLEL_BATCH_BUDGET_TOKENS);

      const request = makeParallelReadRequest([
        { id: "r1", path: "src/mod.ts", content, startLine: 10, endLine: 709, encoding: "utf-8" },
        { id: "r2", path: "src/mod.ts", content, startLine: 10, endLine: 709, encoding: "utf-8" },
        { id: "r3", path: "src/mod.ts", content, startLine: 10, endLine: 709, encoding: "utf-8" },
      ]);

      const view = leanRequestView(request);
      const blocks = view.messages[2]!.content;

      expect(blocks[0]!.toolResult).toContain('[Lean context deduplicated: identical read_file output for "src/mod.ts" (lines 10-709) [utf-8]');
      expect(blocks[0]!.toolResult).toContain('callId="r3"');
      expect(blocks[1]!.toolResult).toContain('callId="r3"');
      // Most recent copy stays completely intact (not truncated to a preview).
      expect(blocks[2]!.toolResult).toBe(content);
    });

    it("skips warm-prefix earlier messages when request is within softTargetInputTokens", () => {
      const content = makeLines(150, "export const warm_prefix_data");
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "claude-opus-5",
        messages: [
          { role: "user", content: [{ type: "text", text: "Inspect src/a.ts" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "r1", toolName: "read_file", toolInput: { path: "src/a.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "r1", toolResult: content, isError: false }],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "r2", toolName: "read_file", toolInput: { path: "src/a.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "r2", toolResult: content, isError: false }],
          },
        ],
      };

      expect(estimateRequestTokens(request).exceedsSoftTarget).toBe(false);
      // Rewriting message[2] would invalidate a likely warm prefix with uncertain cache penalty.
      expect(leanRequestView(request)).toBe(request);

      // Also skips a non-trailing parallel batch message when within softTarget.
      const nonTrailingBatch: StreamParams = {
        ...makeParallelReadRequest([
          { id: "r1", path: "src/a.ts", content },
          { id: "r2", path: "src/a.ts", content },
        ]),
        messages: [
          ...makeParallelReadRequest([
            { id: "r1", path: "src/a.ts", content },
            { id: "r2", path: "src/a.ts", content },
          ]).messages,
          { role: "assistant", content: [{ type: "text", text: "Already answered." }] },
        ],
      };
      expect(leanRequestView(nonTrailingBatch)).toBe(nonTrailingBatch);
    });

    it("retires earlier same-turn exact duplicate when request exceeds softTargetInputTokens, keeping the most recent copy intact", () => {
      const content = makeLines(900, "export const pressure_data");
      const request: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "gpt-4o",
        systemPrompt: "Instruction block ".repeat(28_000),
        maxTokens: 8_000,
        messages: [
          { role: "user", content: [{ type: "text", text: "Inspect src/a.ts" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "r1", toolName: "read_file", toolInput: { path: "src/a.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "r1", toolResult: content, isError: false }],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "r2", toolName: "read_file", toolInput: { path: "src/a.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "r2", toolResult: content, isError: false }],
          },
        ],
      };

      const before = estimateRequestTokens(request);
      expect(before.exceedsSoftTarget).toBe(true);

      const view = leanRequestView(request);
      expect(view).not.toBe(request);
      expect(view.messages[2]!.content[0]!.toolResult).toContain('[Lean context deduplicated: identical read_file output for "src/a.ts"');
      expect(view.messages[2]!.content[0]!.toolResult).toContain('callId="r2"');
      // Most recent evidence remains 100% intact.
      expect(view.messages[4]!.content[0]!.toolResult).toBe(content);
      expect(estimateRequestTokens(view).totalInputTokens).toBeLessThanOrEqual(before.softTargetInputTokens);
    });

    it("never deduplicates when options differ, content differs, read is short, or output is partial/truncated", () => {
      const content = makeLines(120, "export const check_val");

      // 1. Different options: full read vs ranged read
      const diffRange = makeParallelReadRequest([
        { id: "r1", path: "src/a.ts", content },
        { id: "r2", path: "src/a.ts", content, startLine: 1, endLine: 120 },
      ]);
      expect(leanRequestView(diffRange)).toBe(diffRange);

      // 2. Different options: encoding
      const diffEncoding = makeParallelReadRequest([
        { id: "r1", path: "src/a.ts", content },
        { id: "r2", path: "src/a.ts", content, encoding: "utf-8" },
      ]);
      expect(leanRequestView(diffEncoding)).toBe(diffEncoding);

      // 3. Different path with identical content
      const diffPath = makeParallelReadRequest([
        { id: "r1", path: "src/a.ts", content },
        { id: "r2", path: "src/b.ts", content },
      ]);
      expect(leanRequestView(diffPath)).toBe(diffPath);

      // 4. Different content (old vs new version)
      const diffContent = makeParallelReadRequest([
        { id: "r1", path: "src/a.ts", content },
        { id: "r2", path: "src/a.ts", content: `${content}\nexport const extra = 1;` },
      ]);
      expect(leanRequestView(diffContent)).toBe(diffContent);

      // 5. Short read below MIN_DEDUP_READ_TOKENS
      const shortContent = makeLines(5, "const tiny");
      expect(estimateTokens(shortContent)).toBeLessThan(MIN_DEDUP_READ_TOKENS);
      const shortDup = makeParallelReadRequest([
        { id: "r1", path: "src/tiny.ts", content: shortContent },
        { id: "r2", path: "src/tiny.ts", content: shortContent },
      ]);
      expect(leanRequestView(shortDup)).toBe(shortDup);

      // 6. Partial/truncated output
      const truncatedContent = `${content}\n\n[Output truncated. Complete returned text: "/tmp/out.txt".]`;
      const truncatedDup = makeParallelReadRequest([
        { id: "r1", path: "src/a.ts", content: truncatedContent },
        { id: "r2", path: "src/a.ts", content: truncatedContent },
      ]);
      expect(leanRequestView(truncatedDup)).toBe(truncatedDup);
    });

    it("skips deduplication when the current turn asks for a comparison or diff, while ignoring <environment-context>", () => {
      const content = makeLines(120, "export const cmp_val");

      const compareReq = makeParallelReadRequest(
        [
          { id: "r1", path: "src/a.ts", content },
          { id: "r2", path: "src/a.ts", content },
        ],
        {
          messages: [
            { role: "user", content: [{ type: "text", text: "Compare src/a.ts before and after." }] },
            ...makeParallelReadRequest([
              { id: "r1", path: "src/a.ts", content },
              { id: "r2", path: "src/a.ts", content },
            ]).messages.slice(1),
          ],
        },
      );
      expect(leanRequestView(compareReq)).toBe(compareReq);

      // Mentioning "diff" only inside <environment-context> does not suppress valid dedup.
      const envContextReq = makeParallelReadRequest(
        [
          { id: "r1", path: "src/a.ts", content },
          { id: "r2", path: "src/a.ts", content },
        ],
        {
          messages: [
            {
              role: "user",
              content: [{
                type: "text",
                text: "Inspect src/a.ts\n\n<environment-context>\nRecent commits: fix diff output\n</environment-context>",
              }],
            },
            ...makeParallelReadRequest([
              { id: "r1", path: "src/a.ts", content },
              { id: "r2", path: "src/a.ts", content },
            ]).messages.slice(1),
          ],
        },
      );
      const envView = leanRequestView(envContextReq);
      expect(envView).not.toBe(envContextReq);
      expect(envView.messages[2]!.content[0]!.toolResult).toContain("[Lean context deduplicated:");
      expect(envView.messages[2]!.content[1]!.toolResult).toBe(content);
    });

    it("never deduplicates across an intervening mutating tool or when the kept copy itself must be truncated", () => {
      const content = makeLines(450, "export const mut_val");
      // Intervening edit_file even under context pressure must prevent dedup.
      const withEdit: StreamParams = {
        optimizationPolicy: LEAN_POLICY,
        model: "gpt-4o",
        systemPrompt: "Instruction ".repeat(48_000),
        maxTokens: 8_000,
        messages: [
          { role: "user", content: [{ type: "text", text: "Inspect and update src/a.ts" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "r1", toolName: "read_file", toolInput: { path: "src/a.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "r1", toolResult: content, isError: false }],
          },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                toolCallId: "e1",
                toolName: "edit_file",
                toolInput: { path: "src/a.ts", old_string: "x", new_string: "x" },
              },
            ],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "e1", toolResult: "Edited src/a.ts", isError: false }],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", toolCallId: "r2", toolName: "read_file", toolInput: { path: "src/a.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "r2", toolResult: content, isError: false }],
          },
        ],
      };
      const editView = leanRequestView(withEdit);
      // r1 is before edit_file so it must NEVER be deduplicated or touched.
      expect(editView.messages[2]!.content[0]!.toolResult).toBe(content);

      // When a single copy alone exceeds PARALLEL_BATCH_BUDGET_TOKENS, Phase 1 must truncate it;
      // C10 must NOT leave a dedup notice claiming full identical evidence is retained in a truncated preview.
      const ultraHuge = makeLines(1_600, "export const ultra_huge_item");
      expect(estimateTokens(ultraHuge)).toBeGreaterThan(PARALLEL_BATCH_BUDGET_TOKENS);
      const ultraReq = makeParallelReadRequest([
        { id: "r1", path: "src/huge.ts", content: ultraHuge },
        { id: "r2", path: "src/huge.ts", content: ultraHuge },
      ]);
      const ultraView = leanRequestView(ultraReq);
      expect(ultraView.messages[2]!.content[0]!.toolResult).not.toContain("[Lean context deduplicated:");
      expect(ultraView.messages[2]!.content[0]!.toolResult).toContain("[Lean context preview:");
      expect(ultraView.messages[2]!.content[1]!.toolResult).toContain("[Lean context preview:");
    });
  });
});

describe("runAgentLoop leanRequestView integration", () => {
  it("applies leanRequestView before attribution and provider dispatch while keeping canonical transcript intact", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("Read these four modules.");

    const rawBodies = Array.from({ length: 4 }, (_, i) => makeLines(400, `export const mod${i}`));
    const registry = new ToolRegistry();
    registry.register({
      schema: { name: "read_file", description: "read", inputSchema: { type: "object" } },
      execute: async (input) => {
        const idx = Number(String(input.path).match(/mod-(\d+)/)?.[1] ?? 0);
        return { output: rawBodies[idx]!, isError: false };
      },
    });

    const dispatchedRequests: StreamParams[] = [];
    const attributedCalls: UsageComponents[] = [];

    let call = 0;
    const provider: LLMProvider = {
      name: "openai",
      stream: (params: StreamParams) => (async function* (): AsyncGenerator<StreamEvent> {
        dispatchedRequests.push(structuredClone(params));
        call++;
        if (call === 1) {
          for (let i = 0; i < 4; i++) {
            yield { type: "tool_call_start", toolCallId: `r-${i}`, toolName: "read_file" };
            yield { type: "tool_call_delta", toolCallId: `r-${i}`, argsJson: JSON.stringify({ path: `src/mod-${i}.ts` }) };
            yield { type: "tool_call_end", toolCallId: `r-${i}` };
          }
          yield { type: "usage", inputTokens: 100, outputTokens: 30 };
          yield { type: "message_end", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "Analyzed all 4 modules." };
        yield { type: "usage", inputTokens: 800, outputTokens: 20 };
        yield { type: "message_end", stopReason: "end_turn" };
      })(),
    };

    const events = await collectEvents(runAgentLoop({
      provider,
      conversation,
      toolRegistry: registry,
      model: "claude-opus-5",
      permissionMode: "auto-accept",
      iterationsBudget: { remaining: 4, total: 4 },
      optimizationPolicy: LEAN_POLICY,
      usageAttribution: {
        onRequest: (components) => attributedCalls.push(components),
      },
    }));

    expect(events.at(-1)).toEqual({ type: "turn_complete" });
    expect(dispatchedRequests).toHaveLength(2);
    expect(attributedCalls).toHaveLength(2);

    // Second provider request should contain bounded lean previews.
    const secondReqToolResults = dispatchedRequests[1]!.messages[2]!.content;
    expect(secondReqToolResults).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      expect(secondReqToolResults[i]!.toolResult).toContain("[Lean context preview:");
    }

    // Attribution saw the bounded lean request, not the full ~35k raw tool results.
    const rawToolTokens = rawBodies.reduce((sum, body) => sum + estimateTokens(body), 0);
    expect(attributedCalls[1]!.toolResults).toBeLessThan(rawToolTokens);
    expect(attributedCalls[1]!.toolResults).toBeLessThanOrEqual(PARALLEL_BATCH_BUDGET_TOKENS + 200);

    // Canonical conversation transcript still holds the full unmutated tool results.
    const canonicalResults = conversation.getMessages()[2]!.content;
    for (let i = 0; i < 4; i++) {
      expect(canonicalResults[i]!.toolResult).toBe(rawBodies[i]);
    }
  });

  it("preserves signed thinking untouched on main dispatch", async () => {
    const conversation = new ConversationState();
    conversation.setModel("claude-sonnet");
    conversation.addUserMessage("Inspect files.");

    const largeBody = makeLines(400, "export const big_sym");
    conversation.addAssistantMessage([
      { type: "thinking", thinking: "careful reasoning", signature: "sig-xyz" },
      { type: "tool_use", toolCallId: "r-0", toolName: "read_file", toolInput: { path: "src/a.ts" } },
      { type: "tool_use", toolCallId: "r-1", toolName: "read_file", toolInput: { path: "src/b.ts" } },
    ]);
    conversation.addToolResults([
      { type: "tool_result", toolCallId: "r-0", toolResult: largeBody, isError: false },
      { type: "tool_result", toolCallId: "r-1", toolResult: largeBody, isError: false },
    ]);

    const mainRequests: StreamParams[] = [];
    const provider: LLMProvider = {
      name: "anthropic",
      stream: (params: StreamParams) => (async function* (): AsyncGenerator<StreamEvent> {
        mainRequests.push(structuredClone(params));
        yield { type: "text_delta", text: "Done" };
        yield { type: "usage", inputTokens: 300, outputTokens: 10 };
        yield { type: "message_end", stopReason: "end_turn" };
      })(),
    };

    await collectEvents(runAgentLoop({
      provider,
      conversation,
      toolRegistry: new ToolRegistry(),
      model: "claude-sonnet",
      iterationsBudget: { remaining: 2, total: 2 },
      optimizationPolicy: LEAN_POLICY,
    }));

    expect(mainRequests).toHaveLength(1);
    const serializedMain = JSON.stringify(mainRequests[0]!.messages);
    expect(serializedMain).not.toContain("[Lean context preview:");
  });

  it("does not apply leanRequestView to summary compaction requests", async () => {
    const conversation = new ConversationState();
    conversation.setModel("claude-sonnet");
    conversation.setContextWindow(1_000);
    // Seed enough messages with large read_file results to trigger compaction summarization.
    const largeBody = makeLines(400, "export const compact_sym");
    conversation.addUserMessage("Read two files.");
    conversation.addAssistantMessage([
      { type: "tool_use", toolCallId: "r-0", toolName: "read_file", toolInput: { path: "src/a.ts" } },
      { type: "tool_use", toolCallId: "r-1", toolName: "read_file", toolInput: { path: "src/b.ts" } },
    ]);
    conversation.addToolResults([
      { type: "tool_result", toolCallId: "r-0", toolResult: largeBody, isError: false },
      { type: "tool_result", toolCallId: "r-1", toolResult: largeBody, isError: false },
    ]);
    for (let i = 0; i < 8; i++) {
      if (i % 2 === 0) conversation.addUserMessage("follow-up ".repeat(80));
      else conversation.addAssistantMessage([{ type: "text", text: "reply ".repeat(80) }]);
    }

    const summaryRequests: StreamParams[] = [];
    const provider: LLMProvider = {
      name: "anthropic",
      stream: (params: StreamParams) => (async function* (): AsyncGenerator<StreamEvent> {
        if (params.systemPrompt?.startsWith("Summarize this conversation")) {
          summaryRequests.push(structuredClone(params));
          yield { type: "text_delta", text: "Summary text" };
          yield { type: "usage", inputTokens: 200, outputTokens: 20 };
          yield { type: "message_end", stopReason: "end_turn" };
          return;
        }
        yield { type: "text_delta", text: "Done" };
        yield { type: "usage", inputTokens: 300, outputTokens: 10 };
        yield { type: "message_end", stopReason: "end_turn" };
      })(),
    };

    await collectEvents(runAgentLoop({
      provider,
      conversation,
      toolRegistry: new ToolRegistry(),
      model: "claude-sonnet",
      iterationsBudget: { remaining: 2, total: 2 },
      optimizationPolicy: LEAN_POLICY,
    }));

    expect(summaryRequests.length).toBeGreaterThanOrEqual(1);
    for (const req of summaryRequests) {
      expect(JSON.stringify(req.messages)).not.toContain("[Lean context preview:");
    }
  });

  it("dispatches identical bounded requests across RetryProvider retries", async () => {
    const conversation = new ConversationState();
    conversation.addUserMessage("Read two big files.");
    const largeA = makeLines(800, "export const alpha");
    const largeB = makeLines(800, "export const beta");
    conversation.addAssistantMessage([
      { type: "tool_use", toolCallId: "r-a", toolName: "read_file", toolInput: { path: "src/a.ts" } },
      { type: "tool_use", toolCallId: "r-b", toolName: "read_file", toolInput: { path: "src/b.ts" } },
    ]);
    conversation.addToolResults([
      { type: "tool_result", toolCallId: "r-a", toolResult: largeA, isError: false },
      { type: "tool_result", toolCallId: "r-b", toolResult: largeB, isError: false },
    ]);

    const seenRequests: StreamParams[] = [];
    let attempt = 0;
    const innerProvider: LLMProvider = {
      name: "openai",
      stream: (params: StreamParams) => (async function* (): AsyncGenerator<StreamEvent> {
        seenRequests.push(structuredClone(params));
        attempt++;
        if (attempt === 1) {
          throw Object.assign(new Error("rate limited"), { status: 429, headers: { "retry-after": "0" } });
        }
        yield { type: "text_delta", text: "ok after retry" };
        yield { type: "usage", inputTokens: 500, outputTokens: 10 };
        yield { type: "message_end", stopReason: "end_turn" };
      })(),
    };

    const events = await collectEvents(runAgentLoop({
      provider: new RetryProvider(innerProvider, 2),
      conversation,
      toolRegistry: new ToolRegistry(),
      model: "claude-opus-5",
      iterationsBudget: { remaining: 2, total: 2 },
      optimizationPolicy: LEAN_POLICY,
    }));

    expect(events.at(-1)).toEqual({ type: "turn_complete" });
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]!.messages[2]!.content[0]!.toolResult).toContain("[Lean context preview:");
    expect(seenRequests[1]!.messages).toEqual(seenRequests[0]!.messages);
  });
});

describe("attemptLedger propagation to nested tool executions", () => {
  it("propagates parent attemptLedger through subagent, native agent, and skill executors under delegation scope", async () => {
    const ledger = new AttemptLedger({ scope: { agentId: "main", defaultPhase: "execution" } });

    const childProvider: LLMProvider = {
      name: "openai",
      stream: async function* () {
        yield { type: "usage", inputTokens: 120, outputTokens: 15 };
        yield { type: "text_delta", text: "delegated done" };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const parentRegistry = new ToolRegistry();

    // 1. Subagent tool
    const subagentTool = createSubagentTool({
      provider: childProvider,
      parentToolRegistry: new ToolRegistry(),
      getConfig: () => ({
        model: "gpt-5",
        systemPrompt: "sys",
        permissionMode: "auto-accept",
        effort: "medium",
        iterationsBudget: { remaining: 3, total: 3 },
      }),
      confirmationQueue: {
        enqueue: vi.fn(async () => "yes" as const),
        rejectBySubagentId: vi.fn(),
      },
      onProgressUpdate: vi.fn(),
      onTokenUsage: vi.fn(),
      getSignal: () => undefined,
    });
    parentRegistry.register(subagentTool);

    // 2. Native agent tool via agentToTool -> executeNativeAgent
    const dummyAgent: AgentDefinition = {
      manifest: {
        name: "helper",
        description: "Helper native agent",
        type: "native",
        version: "1.0.0",
      },
      systemPrompt: "You are a helper.",
      tools: [],
      path: "/tmp/nonexistent-agav-test-agent",
      origin: "global",
    };
    const dummyConfig = {
      provider: "openai",
      model: "gpt-5",
      effort: "medium",
      maxIterations: 3,
      permissionMode: "auto-accept",
    } as AgavConfig;
    parentRegistry.register(agentToTool(dummyAgent, {
      provider: childProvider,
      config: dummyConfig,
      getIterationsBudget: () => ({ remaining: 3, total: 3 }),
    }));

    // 3. Skill tool wrapper invoking executeSkill with scoped ledger
    const dummySkill: SkillDefinition = {
      name: "demo-skill",
      slug: "demo-skill",
      description: "Demo skill",
      body: "Do the demo task.",
      filePath: "/tmp/demo-skill/SKILL.md",
      origin: "global",
      frontmatter: { name: "demo-skill", description: "Demo skill" },
    };
    parentRegistry.register({
      schema: { name: "run_demo_skill", description: "run skill", inputSchema: { type: "object" } },
      execute: async (_input, context) => {
        const res = await executeSkill(dummySkill, "arg1", {
          provider: childProvider,
          optimizationPolicy: context?.optimizationPolicy,
          attemptLedger: context?.attemptLedger?.createScope({
            agentId: "skill-demo",
            parentId: context.attemptLedger.scope.agentId,
            defaultPhase: "delegation",
          }),
          parentRegistry: new ToolRegistry(),
          model: "gpt-5",
          systemPrompt: "sys",
          permissionMode: "auto-accept",
          effort: "medium",
          iterationsBudget: { remaining: 3, total: 3 },
        });
        return { output: res.output, isError: false };
      },
    });

    let parentCall = 0;
    const parentProvider: LLMProvider = {
      name: "openai",
      stream: async function* () {
        parentCall++;
        if (parentCall === 1) {
          yield { type: "tool_call_start", toolCallId: "tc-sa", toolName: "subagent" };
          yield { type: "tool_call_delta", toolCallId: "tc-sa", argsJson: JSON.stringify({ title: "Inspect", task: "Inspect readme" }) };
          yield { type: "tool_call_end", toolCallId: "tc-sa" };

          yield { type: "tool_call_start", toolCallId: "tc-ag", toolName: "helper_agent" };
          yield { type: "tool_call_delta", toolCallId: "tc-ag", argsJson: JSON.stringify({ task: "Assist" }) };
          yield { type: "tool_call_end", toolCallId: "tc-ag" };

          yield { type: "tool_call_start", toolCallId: "tc-sk", toolName: "run_demo_skill" };
          yield { type: "tool_call_delta", toolCallId: "tc-sk", argsJson: "{}" };
          yield { type: "tool_call_end", toolCallId: "tc-sk" };

          yield { type: "usage", inputTokens: 200, outputTokens: 20 };
          yield { type: "message_end", stopReason: "tool_use" };
          return;
        }
        yield { type: "text_delta", text: "All delegated tasks complete." };
        yield { type: "usage", inputTokens: 250, outputTokens: 25 };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const conv = new ConversationState();
    conv.addUserMessage("Run all delegates.");
    const events = await collectEvents(runAgentLoop({
      provider: parentProvider,
      conversation: conv,
      toolRegistry: parentRegistry,
      model: "gpt-5",
      permissionMode: "auto-accept",
      iterationsBudget: { remaining: 6, total: 6 },
      attemptLedger: ledger,
      optimizationPolicy: LEAN_POLICY,
    }));

    expect(events.at(-1)).toEqual({ type: "turn_complete" });

    const entries = ledger.getEntries();
    // 2 parent execution attempts + 3 delegated child attempts (subagent, native agent, skill)
    expect(entries).toHaveLength(5);

    const parentEntries = entries.filter((e) => e.agentId === "main");
    const childEntries = entries.filter((e) => e.parentId === "main");
    expect(parentEntries).toHaveLength(2);
    expect(childEntries).toHaveLength(3);
    expect(childEntries.every((e) => e.phase === "delegation")).toBe(true);
    expect(childEntries.some((e) => e.agentId?.startsWith("sa-"))).toBe(true);
    expect(childEntries.some((e) => e.agentId?.startsWith("helper-"))).toBe(true);
    expect(childEntries.some((e) => e.agentId === "skill-demo")).toBe(true);

    const summary = ledger.getSummary();
    expect(summary.totalAttempts).toBe(5);
    expect(summary.byPhase.execution.attempts).toBe(2);
    expect(summary.byPhase.delegation.attempts).toBe(3);
    // Exact sum without double-counting: (200+250) + 3*120 = 810 input, (20+25) + 3*15 = 90 output
    expect(summary.usage.totalInputTokens).toBe(810);
    expect(summary.usage.outputTokens).toBe(90);
  });
});
