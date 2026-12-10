import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import type { Message } from "../providers/types.js";
import { sanitizePreviewText, sessionPreview, wrapCells } from "../utils/session-preview.js";

const user = (text: string, extra: Partial<Message> = {}): Message => ({
  role: "user",
  content: [{ type: "text", text }],
  ...extra,
});
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] });

describe("sessionPreview", () => {
  it("returns the last user prompt and the last assistant reply", () => {
    expect(sessionPreview([user("first"), assistant("one"), user("second"), assistant("two")]))
      .toEqual({ prompt: "second", reply: "two" });
  });

  it("returns nothing for an empty session", () => {
    expect(sessionPreview([])).toEqual({});
  });

  it("has no reply when the assistant has not answered the last prompt yet", () => {
    expect(sessionPreview([user("only prompt")])).toEqual({ prompt: "only prompt" });
  });

  it("skips tool results, tool-only assistant turns and thinking blocks", () => {
    const messages: Message[] = [
      user("fix the bug"),
      assistant("Looking into it."),
      { role: "assistant", content: [{ type: "tool_use", toolCallId: "t1", toolName: "read_file", toolInput: {} }] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "t1", toolResult: "file contents" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "Fixed." }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "more secret" }] },
    ];
    expect(sessionPreview(messages)).toEqual({ prompt: "fix the bug", reply: "Fixed." });
  });

  it("skips injected internal turns and automatic plan continuations", () => {
    const messages: Message[] = [
      user("real prompt"),
      assistant("done"),
      user("steer yourself", { internal: true }),
      user("Do Step 2 only: tidy", { autoContinuation: true }),
    ];
    expect(sessionPreview(messages).prompt).toBe("real prompt");
  });

  it("prefers the text the user typed over the expanded model-facing text", () => {
    const msg = user("expanded with file contents", { sourceText: "explain @a.ts", displayText: "explain a.ts" });
    expect(sessionPreview([msg]).prompt).toBe("explain @a.ts");
  });

  it("does not fall back to model-facing text for a prompt whose typed text is blank", () => {
    expect(sessionPreview([user("hidden context", { sourceText: "   " })]).prompt).toBeUndefined();
  });

  it("strips control characters and collapses whitespace", () => {
    const messages = [user("a\x1b[31m red\x07\n\n  b\tc"), assistant("line1\r\nline2 line3")];
    expect(sessionPreview(messages)).toEqual({ prompt: "a[31m red b c", reply: "line1 line2 line3" });
  });
});

describe("sanitizePreviewText", () => {
  it("drops bidi controls and C1 controls", () => {
    expect(sanitizePreviewText("a‮b⁦c\u009bd‏e")).toBe("abcde");
  });

  it("reads only the start of a very long message", () => {
    expect(sanitizePreviewText("x".repeat(100_000)).length).toBeLessThanOrEqual(2000);
  });
});

describe("wrapCells", () => {
  it("fits short text on one row", () => {
    expect(wrapCells("hello world", 20, 2)).toEqual(["hello world"]);
  });

  it("wraps onto a second row without a leading space", () => {
    expect(wrapCells("abcde fghij", 5, 2)).toEqual(["abcde", "fghij"]);
  });

  it("marks cut text with an ellipsis within the cell budget", () => {
    const rows = wrapCells("a".repeat(50), 10, 2);
    expect(rows).toEqual(["aaaaaaaaaa", "aaaaaaa..."]);
  });

  it("does not add an ellipsis when the text fits exactly", () => {
    expect(wrapCells("a".repeat(20), 10, 2)).toEqual(["aaaaaaaaaa", "aaaaaaaaaa"]);
  });

  it("counts wide glyphs as two cells and never splits one", () => {
    const rows = wrapCells("项目".repeat(10), 7, 2);
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(7);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.endsWith("...")).toBe(true);
  });

  it("keeps emoji sequences whole", () => {
    const rows = wrapCells("👩‍💻".repeat(8), 6, 2);
    for (const row of rows) expect(row.replaceAll("...", "").replaceAll("👩‍💻", "")).toBe("");
  });

  it("drops a glyph wider than the row instead of overflowing", () => {
    expect(wrapCells("项", 1, 2)).toEqual([]);
  });

  it("returns nothing for a non-positive budget or line count", () => {
    expect(wrapCells("abc", 0, 2)).toEqual([]);
    expect(wrapCells("abc", 5, 0)).toEqual([]);
  });
});
