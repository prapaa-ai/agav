import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Message } from "../providers/types.js";

let tmpHistoryDir: string;
vi.mock("../config/config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...original,
    getAgavDir: () => tmpHistoryDir,
  };
});

import { saveSession, saveSessionDraft, loadSession, sanitizeDraft } from "../config/history.js";

const messages: Message[] = [
  { role: "user", content: [{ type: "text", text: "hello" }] },
];

describe("history persistence of unsent composer draft (Issue #1227)", () => {
  beforeEach(async () => {
    tmpHistoryDir = await mkdtemp(join(tmpdir(), "agav-draft-history-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpHistoryDir, { recursive: true, force: true });
  });

  it("saves a non-empty draft and restores it on loadSession", async () => {
    const id = await saveSession(messages, "m", "p");
    await saveSessionDraft(id, "half-written prompt about auth");

    const record = await loadSession(id);
    expect(record).not.toBeNull();
    expect(record!.draft).toBe("half-written prompt about auth");
  });

  it("clears a saved draft when set to empty, whitespace, or null", async () => {
    const id = await saveSession(messages, "m", "p");
    await saveSessionDraft(id, "unsent text");
    expect((await loadSession(id))!.draft).toBe("unsent text");

    await saveSessionDraft(id, "   ");
    expect((await loadSession(id))!.draft).toBeUndefined();

    await saveSessionDraft(id, "another draft");
    await saveSessionDraft(id, null);
    expect((await loadSession(id))!.draft).toBeUndefined();
  });

  it("never saves a draft containing an Agav API key or credential-bearing /login", async () => {
    const id = await saveSession(messages, "m", "p");
    await saveSessionDraft(id, "here is my key agav_sk_1234567890abcdef");
    expect((await loadSession(id))!.draft).toBeUndefined();

    await saveSessionDraft(id, "/login --key secret-token-value");
    expect((await loadSession(id))!.draft).toBeUndefined();

    // Clears any previously saved safe draft if replaced by a secret-bearing one.
    await saveSessionDraft(id, "safe draft");
    expect((await loadSession(id))!.draft).toBe("safe draft");
    await saveSessionDraft(id, "agav_sk_secret999");
    expect((await loadSession(id))!.draft).toBeUndefined();
  });

  it("preserves a previously saved draft when a routine saveSession omits draft", async () => {
    const id = await saveSession(messages, "m", "p");
    await saveSessionDraft(id, "keep this draft");

    await saveSession(messages, "m", "p", id);
    expect((await loadSession(id))!.draft).toBe("keep this draft");
  });

  it("leaves draft undefined on sessions saved without one", async () => {
    const id = await saveSession(messages, "m", "p");
    expect((await loadSession(id))!.draft).toBeUndefined();
  });

  it("sanitizeDraft returns undefined for empty or API-key text and keeps normal text", () => {
    expect(sanitizeDraft(undefined)).toBeUndefined();
    expect(sanitizeDraft(null)).toBeUndefined();
    expect(sanitizeDraft("   \n\t ")).toBeUndefined();
    expect(sanitizeDraft("use agav_sk_test123")).toBeUndefined();
    expect(sanitizeDraft("/login --key=abc")).toBeUndefined();
    expect(sanitizeDraft("  keep leading spaces  ")).toBe("  keep leading spaces  ");
  });

  it("sanitizeDraft strips attachment tile placeholders and drops tile-only drafts", () => {
    expect(sanitizeDraft("<<Pasted #1 · 100 chars, 2 lines>>")).toBeUndefined();
    expect(sanitizeDraft("<<Image #2 · 800x600>>   ")).toBeUndefined();
    expect(sanitizeDraft("check <<File #3 · notes.md>> please")).toBe("check  please");
  });
});
