import { describe, expect, it } from "vitest";
import { buildStatusBarText, type StatusBarSegments } from "../components/status-bar.js";
import { formatWorkspaceSegment } from "../utils/workspace-label.js";
import { defaultStatusBarLayout, type StatusBarLayout } from "../config/status-bar-layout.js";

const FULL: StatusBarSegments = {
  model: "anthropic/claude",
  effort: "effort: high",
  messages: "3 msgs",
  usage: "10 ↑ 5 ↓",
  duration: "⏱ 1.2s",
  sandbox: "sandbox: seatbelt",
  session: "session: abc12345",
  workspace: "agav (feat/footer)",
};

describe("buildStatusBarText", () => {
  it("renders the default layout in catalog order joined by ' · '", () => {
    expect(buildStatusBarText(FULL)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · sandbox: seatbelt · session: abc12345 · agav (feat/footer)",
    );
  });

  it("skips segments with empty text, leaving no dangling separators", () => {
    const segments: StatusBarSegments = { ...FULL, sandbox: "", session: "", duration: "" };
    expect(buildStatusBarText(segments)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · agav (feat/footer)",
    );
  });

  it("omits the workspace segment when its text is empty (no dangling separator)", () => {
    const segments: StatusBarSegments = { ...FULL, workspace: "" };
    expect(buildStatusBarText(segments)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · sandbox: seatbelt · session: abc12345",
    );
  });

  it("shows just the directory name when the workspace has no branch", () => {
    const segments: StatusBarSegments = { ...FULL, workspace: formatWorkspaceSegment("agav", null) };
    expect(buildStatusBarText(segments)).toMatch(/ · agav$/);
  });

  it("honors a custom order", () => {
    const layout: StatusBarLayout = [
      { id: "usage", enabled: true },
      { id: "model", enabled: true },
      { id: "effort", enabled: false },
      { id: "messages", enabled: false },
      { id: "duration", enabled: false },
      { id: "sandbox", enabled: false },
      { id: "session", enabled: false },
      { id: "workspace", enabled: false },
    ];
    expect(buildStatusBarText(FULL, layout)).toBe("10 ↑ 5 ↓ · anthropic/claude");
  });

  it("omits disabled segments entirely", () => {
    const layout = defaultStatusBarLayout().map((item) =>
      item.id === "usage" || item.id === "sandbox" ? { ...item, enabled: false } : item,
    );
    expect(buildStatusBarText(FULL, layout)).toBe(
      "anthropic/claude · effort: high · 3 msgs · ⏱ 1.2s · session: abc12345 · agav (feat/footer)",
    );
  });

  it("hides the workspace segment when it is disabled in the layout", () => {
    const layout = defaultStatusBarLayout().map((item) =>
      item.id === "workspace" ? { ...item, enabled: false } : item,
    );
    expect(buildStatusBarText(FULL, layout)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · sandbox: seatbelt · session: abc12345",
    );
  });

  it("shows output speed only when the segment is enabled", () => {
    const segments: StatusBarSegments = { ...FULL, speed: "42 tok/s" };
    // Off in the default layout, so the footer does not grow for existing users.
    expect(buildStatusBarText(segments)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · sandbox: seatbelt · session: abc12345 · agav (feat/footer)",
    );
    const layout = defaultStatusBarLayout().map((item) =>
      item.id === "speed" ? { ...item, enabled: true } : item,
    );
    expect(buildStatusBarText(segments, layout)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · 42 tok/s · sandbox: seatbelt · session: abc12345 · agav (feat/footer)",
    );
  });

  it("returns an empty string when everything is hidden", () => {
    const layout = defaultStatusBarLayout().map((item) => ({ ...item, enabled: false }));
    expect(buildStatusBarText(FULL, layout)).toBe("");
  });

  it("never renders the hint as an inline segment even if present", () => {
    // The hint is its own line; it must not join the inline comma list.
    const segments: StatusBarSegments = { model: "anthropic/claude", hint: "some tip" };
    expect(buildStatusBarText(segments)).toBe("anthropic/claude");
  });

  it("tolerates a stale/partial saved layout by normalizing first", () => {
    // Only 'model' is saved; the rest are appended enabled by normalization.
    const layout = [{ id: "model", enabled: true }] as StatusBarLayout;
    expect(buildStatusBarText(FULL, layout)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · sandbox: seatbelt · session: abc12345 · agav (feat/footer)",
    );
  });

  it("shows the workspace segment for an older saved layout that predates it", () => {
    // A layout saved before the workspace segment existed must still show it.
    const legacy = [
      "model", "effort", "messages", "usage", "duration", "sandbox", "session", "hint",
    ].map((id) => ({ id, enabled: true })) as StatusBarLayout;
    expect(buildStatusBarText(FULL, legacy)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · sandbox: seatbelt · session: abc12345 · agav (feat/footer)",
    );
  });

  it("keeps wide footers identical when maxWidth is ample", () => {
    expect(buildStatusBarText(FULL, undefined, 200)).toBe(buildStatusBarText(FULL));
  });

  it("drops lowest-priority segments first until the line fits", () => {
    const withSpeed: StatusBarSegments = { ...FULL, speed: "42 tok/s" };
    const layout = defaultStatusBarLayout().map((item) =>
      item.id === "speed" ? { ...item, enabled: true } : item,
    );
    // Dropping session (133 -> 113), speed (113 -> 102), sandbox (102 -> 82), ...
    expect(buildStatusBarText(withSpeed, layout, 102)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · sandbox: seatbelt · agav (feat/footer)",
    );
    expect(buildStatusBarText(withSpeed, layout, 82)).toBe(
      "anthropic/claude · effort: high · 3 msgs · 10 ↑ 5 ↓ · ⏱ 1.2s · agav (feat/footer)",
    );
    expect(buildStatusBarText(withSpeed, layout, 60)).toBe(
      "anthropic/claude · 10 ↑ 5 ↓ · ⏱ 1.2s · agav (feat/footer)",
    );
    expect(buildStatusBarText(withSpeed, layout, 40)).toBe(
      "anthropic/claude · agav (feat/footer)",
    );
  });

  it("never drops model or non-default permission mode, truncating model with …", () => {
    const segments: StatusBarSegments = {
      ...FULL,
      model: "anthropic/claude-sonnet-4-5",
      permission: "auto-accept",
    };
    expect(buildStatusBarText(segments, undefined, 45)).toBe(
      "anthropic/claude-sonnet-4-5 · auto-accept",
    );
    const narrowed = buildStatusBarText(segments, undefined, 28);
    expect(narrowed).toMatch(/^anthropic\/.*… · auto-accept$/);
    expect(narrowed.length).toBe(28);
  });

  it("truncates model with … when model alone exceeds maxWidth", () => {
    const segments: StatusBarSegments = {
      model: "anthropic/claude-sonnet-4-5-20250929",
      workspace: "agav",
    };
    const text = buildStatusBarText(segments, undefined, 16);
    expect(text).toBe("anthropic/claud…");
  });

  it("measures visible width rather than string length for CJK and emoji", () => {
    // "test/你好世界" has length 9, but visible width 5 + 4*2 = 13.
    const segments: StatusBarSegments = {
      model: "test/你好世界",
      workspace: "agav",
    };
    // Total visible width is 13 + 3 + 4 = 20; at 19 it must drop workspace.
    expect(buildStatusBarText(segments, undefined, 20)).toBe("test/你好世界 · agav");
    expect(buildStatusBarText(segments, undefined, 19)).toBe("test/你好世界");
    // At 12 visible columns, "test/你好世界" (width 13) truncates to "test/你好世…" (width 12).
    expect(buildStatusBarText(segments, undefined, 12)).toBe("test/你好世…");
  });
});

describe("formatWorkspaceSegment", () => {
  it("shows the directory with its branch inside a repository", () => {
    expect(formatWorkspaceSegment("agav", "feat/footer")).toBe("agav (feat/footer)");
  });

  it("shows a short commit in parentheses for a detached HEAD", () => {
    expect(formatWorkspaceSegment("agav", "a1b2c3d")).toBe("agav (a1b2c3d)");
  });

  it("shows only the directory outside a repository", () => {
    expect(formatWorkspaceSegment("agav", null)).toBe("agav");
  });
});
