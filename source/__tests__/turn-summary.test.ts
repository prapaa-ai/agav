import { describe, expect, it } from "vitest";
import { TurnActivity, formatTurnSummary } from "../utils/turn-summary.js";

function activity(results: Array<[string, Record<string, unknown> | undefined, boolean?]>): TurnActivity {
  const turn = new TurnActivity();
  for (const [name, input, isError] of results) turn.recordToolResult(name, input, isError);
  return turn;
}

describe("formatTurnSummary", () => {
  it("summarizes a finished turn with its duration, tool calls and edited files", () => {
    const turn = activity([
      ["read_file", { path: "a.ts" }],
      ["edit_file", { path: "a.ts" }],
      ["write_file", { path: "b.ts" }],
      ["edit_notebook", { path: "c.ipynb", cell: 0 }],
      ["run_command", { command: "npm test" }],
    ]);
    expect(formatTurnSummary(turn, 134_000, false)).toBe("Done in 2m 14s · 5 tool calls · 3 files edited");
  });

  it("uses the singular for one tool call and one file", () => {
    expect(formatTurnSummary(activity([["write_file", { path: "a.ts" }]]), 2_500, false))
      .toBe("Done in 2.5s · 1 tool call · 1 file edited");
  });

  it("leaves out the file count when no file was edited", () => {
    expect(formatTurnSummary(activity([["grep_search", { pattern: "x" }]]), 41_000, false))
      .toBe("Done in 41.0s · 1 tool call");
  });

  it("says when a turn was stopped", () => {
    expect(formatTurnSummary(activity([["run_command", { command: "sleep 60" }]]), 41_000, true))
      .toBe("Stopped after 41.0s · 1 tool call");
  });

  it("gives no summary for a turn that used no tools", () => {
    expect(formatTurnSummary(new TurnActivity(), 5_000, false)).toBeUndefined();
    expect(formatTurnSummary(new TurnActivity(), 5_000, true)).toBeUndefined();
  });

  it("counts an edited file once, however its path is written", () => {
    const turn = activity([
      ["edit_file", { path: "src/a.ts" }],
      ["edit_file", { path: "./src/a.ts" }],
      ["write_file", { path: "src/../src/a.ts" }],
    ]);
    expect(turn.filesEdited).toBe(1);
    expect(turn.toolCalls).toBe(3);
  });

  it("counts only successful writes and edits as edited files", () => {
    const turn = activity([
      ["edit_file", { path: "a.ts" }, true],
      ["write_file", { path: "b.ts" }, true],
      ["read_file", { path: "c.ts" }],
      ["edit_file", undefined],
    ]);
    expect(turn.filesEdited).toBe(0);
    expect(turn.toolCalls).toBe(4);
  });
});
