import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPipeMode } from "../main.js";
import type { AgavConfig } from "../config/config.js";
import type { LLMProvider } from "../providers/types.js";

vi.mock("../utils/system-prompt.js", () => ({ refreshDynamicContext: async () => "fixture context" }));

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("attentionBell in headless/print mode", () => {
  it("never writes BEL in print mode even when attentionBell is 'always', stdout is a TTY, and a turn exceeds 30s", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const stdoutWrites: string[] = [];
    vi.spyOn(process, "stdout", "get").mockReturnValue({
      isTTY: true,
      write: (chunk: unknown) => { stdoutWrites.push(String(chunk)); return true; },
    } as never);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);

    const config: AgavConfig = {
      provider: "openai",
      model: "mock",
      effort: "low",
      maxTokens: 1024,
      maxIterations: 2,
      errorRetries: 0,
      permissionMode: "auto-accept",
      attentionBell: "always",
    };

    const provider: LLMProvider = {
      name: "mock",
      async *stream() {
        now += 45_000;
        yield { type: "text_delta", text: "Done." };
        yield { type: "message_end", stopReason: "end_turn" };
      },
    };

    const code = await runPipeMode("hello", config, provider, { stdinContent: "" });
    expect(code).toBe(0);
    expect(stdoutWrites.join("")).not.toContain("\x07");
  });
});
