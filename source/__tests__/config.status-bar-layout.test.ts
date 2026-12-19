import { describe, expect, it } from "vitest";
import {
  STATUS_BAR_ITEMS,
  INLINE_STATUS_BAR_ITEMS,
  defaultStatusBarLayout,
  enabledStatusBarItems,
  isDefaultStatusBarLayout,
  isStatusBarItemEnabled,
  normalizeStatusBarLayout,
  statusBarItemMeta,
  type StatusBarLayout,
} from "../config/status-bar-layout.js";

const ALL_IDS = STATUS_BAR_ITEMS.map((item) => item.id);

describe("defaultStatusBarLayout", () => {
  it("lists every catalog item in catalog order, enabled per the catalog default", () => {
    const layout = defaultStatusBarLayout();
    expect(layout.map((i) => i.id)).toEqual(ALL_IDS);
    for (const item of STATUS_BAR_ITEMS) {
      expect(layout.find((i) => i.id === item.id)!.enabled).toBe(item.defaultEnabled !== false);
    }
  });

  it("keeps the output speed segment out of the default footer", () => {
    expect(defaultStatusBarLayout().find((i) => i.id === "speed")!.enabled).toBe(false);
  });
});

describe("normalizeStatusBarLayout", () => {
  it("returns the default for non-arrays", () => {
    expect(normalizeStatusBarLayout(undefined)).toEqual(defaultStatusBarLayout());
    expect(normalizeStatusBarLayout(null)).toEqual(defaultStatusBarLayout());
    expect(normalizeStatusBarLayout("nope")).toEqual(defaultStatusBarLayout());
    expect(normalizeStatusBarLayout({})).toEqual(defaultStatusBarLayout());
  });

  it("preserves saved order and enabled flags", () => {
    const saved: StatusBarLayout = [
      { id: "usage", enabled: false },
      { id: "model", enabled: true },
    ];
    const result = normalizeStatusBarLayout(saved);
    // Saved items keep their order, then the rest append in catalog order.
    expect(result.slice(0, 2)).toEqual([
      { id: "usage", enabled: false },
      { id: "model", enabled: true },
    ]);
    expect(result.map((i) => i.id).sort()).toEqual([...ALL_IDS].sort());
  });

  it("appends newly shipped catalog items a stale layout never mentioned, at their catalog default", () => {
    const stale: StatusBarLayout = [{ id: "model", enabled: true }];
    const result = normalizeStatusBarLayout(stale);
    expect(result[0]).toEqual({ id: "model", enabled: true });
    // Every other catalog item is appended: enabled, except a segment whose
    // catalog entry stays out of the default layout.
    for (const id of ALL_IDS) {
      const entry = result.find((i) => i.id === id)!;
      expect(entry).toBeDefined();
      if (id === "model") continue;
      expect(entry.enabled).toBe(id !== "speed" && id !== "context");
    }
    expect(result).toHaveLength(ALL_IDS.length);
  });

  it("drops unknown ids, malformed entries, and duplicates (first wins)", () => {
    const raw = [
      { id: "model", enabled: false },
      { id: "model", enabled: true }, // duplicate ignored
      { id: "bogus", enabled: true }, // unknown dropped
      null,                            // malformed dropped
      42,                              // malformed dropped
      { enabled: true },               // missing id dropped
    ];
    const result = normalizeStatusBarLayout(raw);
    expect(result.filter((i) => i.id === "model")).toHaveLength(1);
    expect(result.find((i) => i.id === "model")!.enabled).toBe(false);
    expect(result.some((i) => (i.id as string) === "bogus")).toBe(false);
    expect(result).toHaveLength(ALL_IDS.length);
  });

  it("treats a layout with no recognized items as absent", () => {
    expect(normalizeStatusBarLayout([{ id: "bogus" }, null])).toEqual(defaultStatusBarLayout());
  });

  it("defaults a missing enabled flag to true, but respects an explicit false", () => {
    const result = normalizeStatusBarLayout([{ id: "model" }, { id: "usage", enabled: false }]);
    expect(result.find((i) => i.id === "model")!.enabled).toBe(true);
    expect(result.find((i) => i.id === "usage")!.enabled).toBe(false);
  });
});

describe("permission segment", () => {
  it("is an inline segment, on by default, placed before the sandbox", () => {
    expect(INLINE_STATUS_BAR_ITEMS).toContain("permission");
    const layout = defaultStatusBarLayout();
    const index = layout.findIndex((i) => i.id === "permission");
    expect(layout[index]).toEqual({ id: "permission", enabled: true });
    expect(layout[index + 1]!.id).toBe("sandbox");
  });

  it("is appended, enabled, after everything a layout saved before it existed", () => {
    const saved = ALL_IDS.filter((id) => id !== "permission").reverse()
      .map((id) => ({ id, enabled: id !== "usage" })) as StatusBarLayout;
    const result = normalizeStatusBarLayout(saved);
    expect(result.slice(0, saved.length)).toEqual(saved);
    expect(result.slice(saved.length)).toEqual([{ id: "permission", enabled: true }]);
    // A saved hide survives later normalization.
    const hidden = result.map((i) => (i.id === "permission" ? { ...i, enabled: false } : i));
    expect(normalizeStatusBarLayout(hidden)).toEqual(hidden);
  });
});

describe("context segment", () => {
  it("is an inline segment, off by default, placed after the token usage", () => {
    expect(INLINE_STATUS_BAR_ITEMS).toContain("context");
    const layout = defaultStatusBarLayout();
    const index = layout.findIndex((i) => i.id === "context");
    expect(layout[index]).toEqual({ id: "context", enabled: false });
    expect(layout[index - 1]!.id).toBe("usage");
  });

  it("is appended, hidden, after everything a layout saved before it existed", () => {
    const saved = ALL_IDS.filter((id) => id !== "context").reverse()
      .map((id) => ({ id, enabled: id !== "usage" })) as StatusBarLayout;
    const result = normalizeStatusBarLayout(saved);
    expect(result.slice(0, saved.length)).toEqual(saved);
    expect(result.slice(saved.length)).toEqual([{ id: "context", enabled: false }]);
    expect(enabledStatusBarItems(result)).toEqual(enabledStatusBarItems(saved));
    // Showing it afterwards survives later normalization.
    const shown = result.map((i) => (i.id === "context" ? { ...i, enabled: true } : i));
    expect(normalizeStatusBarLayout(shown)).toEqual(shown);
  });
});

describe("enabledStatusBarItems", () => {
  it("returns only enabled ids in order", () => {
    const layout: StatusBarLayout = [
      { id: "model", enabled: true },
      { id: "effort", enabled: false },
      { id: "usage", enabled: true },
    ];
    expect(enabledStatusBarItems(layout)).toEqual(["model", "usage"]);
  });
});

describe("isDefaultStatusBarLayout", () => {
  it("is true only for the exact default", () => {
    expect(isDefaultStatusBarLayout(defaultStatusBarLayout())).toBe(true);
  });

  it("is false when order differs", () => {
    const reordered = defaultStatusBarLayout().reverse();
    expect(isDefaultStatusBarLayout(reordered)).toBe(false);
  });

  it("is false when anything differs from the catalog default", () => {
    const layout = defaultStatusBarLayout();
    layout[0]!.enabled = false;
    expect(isDefaultStatusBarLayout(layout)).toBe(false);
  });

  it("is false when a default-off segment is turned on", () => {
    const layout = defaultStatusBarLayout().map((item) =>
      item.id === "speed" ? { ...item, enabled: true } : item,
    );
    expect(isDefaultStatusBarLayout(layout)).toBe(false);
  });

  it("is false when the length differs", () => {
    expect(isDefaultStatusBarLayout([{ id: "model", enabled: true }])).toBe(false);
  });
});

describe("statusBarItemMeta", () => {
  it("returns metadata for every catalog id", () => {
    for (const id of ALL_IDS) {
      const meta = statusBarItemMeta(id);
      expect(meta.id).toBe(id);
      expect(meta.label.length).toBeGreaterThan(0);
      expect(meta.description.length).toBeGreaterThan(0);
    }
  });
});

describe("hint segment", () => {
  it("is part of the catalog but not an inline segment", () => {
    expect(ALL_IDS).toContain("hint");
    expect(INLINE_STATUS_BAR_ITEMS).not.toContain("hint");
    // Every inline id is a real catalog id.
    for (const id of INLINE_STATUS_BAR_ITEMS) expect(ALL_IDS).toContain(id);
  });

  it("is enabled by default", () => {
    expect(isStatusBarItemEnabled(defaultStatusBarLayout(), "hint")).toBe(true);
  });

  it("isStatusBarItemEnabled reflects an explicit disable", () => {
    const layout: StatusBarLayout = defaultStatusBarLayout().map((item) =>
      item.id === "hint" ? { ...item, enabled: false } : item,
    );
    expect(isStatusBarItemEnabled(layout, "hint")).toBe(false);
    expect(isStatusBarItemEnabled(layout, "model")).toBe(true);
  });

  it("isStatusBarItemEnabled defaults a missing entry to enabled", () => {
    // A stale layout that predates the hint item: normalization appends it enabled.
    const stale: StatusBarLayout = [{ id: "model", enabled: true }];
    expect(isStatusBarItemEnabled(stale, "hint")).toBe(true);
  });
});
