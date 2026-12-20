import { describe, expect, it } from "vitest";
import type { DisplayMessage } from "../components/message-list.js";
import { messagesWithDisplayOnly, type DisplayOnlyEntry } from "../hooks/use-agent.js";
import type { Message } from "../providers/types.js";

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] });
const entry = (id: string, after: Message[]): DisplayOnlyEntry => ({
  message: { id, role: "tool", toolName: "shell", content: id },
  after: [...after],
});
/** The transcript as content strings, so display-only entries show as their ids. */
const contents = (display: DisplayMessage[]) => display.map((message) => message.content);

describe("messagesWithDisplayOnly", () => {
  const [u1, a1, u2, a2, u3, a3] = [user("one"), assistant("reply one"), user("two"), assistant("reply two"), user("three"), assistant("reply three")];

  it("keeps entries where they were when the conversation is unchanged", () => {
    const messages = [u1, a1, u2, a2];
    const entries = [entry("!ls", [u1, a1]), entry("/watch", messages)];
    expect(contents(messagesWithDisplayOnly(messages, entries))).toEqual(["one", "reply one", "!ls", "two", "reply two", "/watch"]);
  });

  it("follows the turns compaction kept and moves entries from dropped turns first", () => {
    const entries = [entry("old", [u1, a1]), entry("recent", [u1, a1, u2, a2, u3])];
    // Compaction replaces the dropped turns with an internal summary and keeps copies of the rest.
    const summary: Message = { role: "user", content: [{ type: "text", text: "summary" }], internal: true };
    const compacted = [summary, { ...u3 }, { ...a3 }];
    expect(contents(messagesWithDisplayOnly(compacted, entries))).toEqual(["old", "three", "recent", "reply three"]);
  });

  it("keeps an entry at the end when later turns were removed", () => {
    const entries = [entry("!ls", [u1, a1, u2, a2])];
    expect(contents(messagesWithDisplayOnly([u1, a1], entries))).toEqual(["one", "reply one", "!ls"]);
  });

  it("puts an entry added before any message first", () => {
    expect(contents(messagesWithDisplayOnly([u1, a1], [entry("!pwd", [])]))).toEqual(["!pwd", "one", "reply one"]);
  });

  it("matches a repeated text to its latest copy", () => {
    const [again1, again2] = [user("continue"), user("continue")];
    const entries = [entry("!ls", [u1, again1, a1, again2])];
    expect(contents(messagesWithDisplayOnly([{ ...again1 }, { ...a1 }, { ...again2 }], entries))).toEqual(["continue", "reply one", "continue", "!ls"]);
  });
});
