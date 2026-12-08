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
