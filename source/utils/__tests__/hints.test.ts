import { describe, expect, it } from "vitest";
import { DEFAULT_KEYBINDINGS, type Keybindings } from "../../config/keybindings.js";
import { formatErrorWithRetryHint, formatRetryErrorHint, getRandomHint } from "../hints.js";

describe("retry shortcut hints", () => {
  it("formats the default Ctrl+R retry hint", () => {
    expect(formatRetryErrorHint(DEFAULT_KEYBINDINGS)).toBe("Ctrl+R to retry");
  });

  it("uses custom keybinding and omits hint when unbound", () => {
    const custom: Keybindings = { ...DEFAULT_KEYBINDINGS, retryLastTurn: ["ctrl+y"] };
    expect(formatRetryErrorHint(custom)).toBe("Ctrl+Y to retry");

    const unbound: Keybindings = { ...DEFAULT_KEYBINDINGS, retryLastTurn: [] };
    expect(formatRetryErrorHint(unbound)).toBe("");
  });

  it("appends retry hint to error line only when retry is possible and bound", () => {
    expect(formatErrorWithRetryHint("Request timed out", true, DEFAULT_KEYBINDINGS)).toBe(
      "Request timed out (Ctrl+R to retry)",
    );
    expect(formatErrorWithRetryHint("Request timed out", false, DEFAULT_KEYBINDINGS)).toBe(
      "Request timed out",
    );

    const unbound: Keybindings = { ...DEFAULT_KEYBINDINGS, retryLastTurn: [] };
    expect(formatErrorWithRetryHint("Request timed out", true, unbound)).toBe(
      "Request timed out",
    );
  });

  it("includes retryLastTurn in rotating tips when bound and omits it when unbound", () => {
    const seenBound = new Set<string>();
    for (let i = 0; i < 600; i += 1) {
      seenBound.add(getRandomHint(DEFAULT_KEYBINDINGS));
    }
    expect(seenBound.has("Ctrl+R retries the last prompt")).toBe(true);

    const unbound: Keybindings = { ...DEFAULT_KEYBINDINGS, retryLastTurn: [] };
    const seenUnbound = new Set<string>();
    for (let i = 0; i < 400; i += 1) {
      seenUnbound.add(getRandomHint(unbound));
    }
    expect([...seenUnbound].some((hint) => hint.includes("retries the last prompt"))).toBe(false);
  });
});
