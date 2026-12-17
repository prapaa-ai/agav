import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { canRetryLastTurn, formatRetryErrorHint, getRandomHint } from "../utils/hints.js";
import { DEFAULT_KEYBINDINGS, type Keybindings } from "../config/keybindings.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

// Sweep a uniform grid finer than the hint list. Advance on EVERY random draw,
// including retries of the previous index, so the no-repeat loop cannot stall.
// Keep a hard limit so a regression fails rather than hanging or exhausting memory.
function collectHints(nextHint: () => string): Set<string> {
  const steps = 256;
  let draws = 0;
  const random = vi.spyOn(Math, "random").mockImplementation(() => {
    if (draws >= steps * steps) throw new Error("Hint selection exceeded its random-draw budget");
    return ((draws++ % steps) + 0.5) / steps;
  });
  try {
    const seen = new Set<string>();
    for (let i = 0; i < steps; i++) seen.add(nextHint());
    // If the pool outgrows the grid, increase the resolution rather than silently
    // checking only a subset of hints.
    expect(seen.size).toBeLessThan(steps);
    return seen;
  } finally {
    random.mockRestore();
  }
}

describe("getRandomHint unbound shortcuts", () => {
  it("does not advertise a shortcut that has been unbound", () => {
    const keybindings = { ...DEFAULT_KEYBINDINGS, detachSession: [], newline: [], historyUp: [], togglePlanDetail: [], toggleThinking: [] };
    const hints = collectHints(() => getRandomHint(keybindings, false, true));

    for (const hint of hints) {
      expect(hint).not.toMatch(/detaches a running turn|for multiline input|recall previous messages|shows the full plan|toggles thinking text/);
      expect(hint).toBe(hint.trim());
    }
    expect(hints).toContain("⌃K ⌃E expands tool output details");
    expect(hints).toContain("Esc cancels a streaming response");
  });
});

describe("getRandomHint /keys tip", () => {
  it("advertises /keys in the rotation", () => {
    expect(collectHints(() => getRandomHint())).toContain("/keys lists keyboard shortcuts — /keys <text> filters them");
  });
});

describe("getRandomHint detach hint", () => {
  const detachHint = "⌃D detaches a running turn — the worker continues; resume with /resume";

  it("advertises detaching when background jobs are enabled", () => {
    expect(collectHints(() => getRandomHint(DEFAULT_KEYBINDINGS, false, true))).toContain(detachHint);
  });

  it("omits the detach hint when background jobs are disabled", () => {
    for (const hint of collectHints(() => getRandomHint(DEFAULT_KEYBINDINGS, false, false))) {
      expect(hint).not.toContain("detaches a running turn");
    }
  });

  it("defaults to omitting the detach hint", () => {
    for (const hint of collectHints(() => getRandomHint())) expect(hint).not.toContain("detaches a running turn");
  });

  it("uses the configured detach chord instead of the default shortcut", () => {
    const keybindings = { ...DEFAULT_KEYBINDINGS, detachSession: ["ctrl+k ctrl+e"] };
    const hints = collectHints(() => getRandomHint(keybindings, false, true));
    expect(hints).toContain("⌃K ⌃E detaches a running turn — the worker continues; resume with /resume");
    expect(hints).not.toContain(detachHint);
  });
});

describe("getRandomHint key names", () => {
  afterEach(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));

  it("writes the keys in static hints for the platform", () => {
    const mac = collectHints(() => getRandomHint());
    expect(mac).toContain("Tab auto-completes slash commands");
    expect(mac).toContain("⌫ removes pasted attachments");
    expect(mac).toContain("⌃V pastes an image from clipboard (⌘V works in some terminals)");
    expect(mac).toContain("⌘-click (or ⌃-click) opens a file path, URL, or attachment tile");

    setKeyLabelStyle({ platform: "pc", glyphs: true });
    const pc = collectHints(() => getRandomHint());
    expect(pc).toContain("Backspace removes pasted attachments");
    // Cmd only exists on macOS, so other platforms never mention it.
    expect(pc).toContain("Ctrl+V pastes an image from clipboard");
    expect(pc).toContain("Ctrl+click opens a file path, URL, or attachment tile");
    for (const hint of pc) expect(hint).not.toMatch(/[⌘⌃⌥⇧]|Cmd/);
  });
});

describe("retryLastTurn hints and eligibility", () => {
  it("formats the default and custom retry hint and omits it when unbound", () => {
    expect(formatRetryErrorHint(DEFAULT_KEYBINDINGS)).toBe("⌃R to retry");

    const custom: Keybindings = { ...DEFAULT_KEYBINDINGS, retryLastTurn: ["ctrl+y"] };
    expect(formatRetryErrorHint(custom)).toBe("⌃Y to retry");

    const unbound: Keybindings = { ...DEFAULT_KEYBINDINGS, retryLastTurn: [] };
    expect(formatRetryErrorHint(unbound)).toBe("");
  });

  it("includes retryLastTurn in rotating tips when bound and omits it when unbound", () => {
    const boundHints = collectHints(() => getRandomHint(DEFAULT_KEYBINDINGS));
    expect(boundHints).toContain("⌃R retries the last prompt");

    const unbound: Keybindings = { ...DEFAULT_KEYBINDINGS, retryLastTurn: [] };
    for (const hint of collectHints(() => getRandomHint(unbound))) {
      expect(hint).not.toContain("retries the last prompt");
    }
  });

  it("checks retry eligibility consistently across blocking conditions", () => {
    const base = {
      isLoading: false,
      hasPendingConfirmation: false,
      hasPendingRequest: false,
      hasActiveWorkflow: false,
      hasActiveShell: false,
      queueLength: 0,
      promptLength: 0,
      hasLastUserPrompt: true,
    };
    expect(canRetryLastTurn(base)).toBe(true);
    expect(canRetryLastTurn({ ...base, isLoading: true })).toBe(false);
    expect(canRetryLastTurn({ ...base, hasPendingConfirmation: true })).toBe(false);
    expect(canRetryLastTurn({ ...base, hasPendingRequest: true })).toBe(false);
    expect(canRetryLastTurn({ ...base, hasActiveWorkflow: true })).toBe(false);
    expect(canRetryLastTurn({ ...base, hasActiveShell: true })).toBe(false);
    expect(canRetryLastTurn({ ...base, queueLength: 1 })).toBe(false);
    expect(canRetryLastTurn({ ...base, promptLength: 3 })).toBe(false);
    expect(canRetryLastTurn({ ...base, hasLastUserPrompt: false })).toBe(false);
  });
});
