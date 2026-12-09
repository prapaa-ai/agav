import { describe, expect, it, vi } from "vitest";
import { effortCommand } from "../commands/effort.js";
import type { CommandContext } from "../commands/types.js";
import { EFFORT_LEVELS, type EffortLevel } from "../config/config.js";

function createContext(initialEffort = "high", overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    config: {
      effort: initialEffort as any,
    } as any,
    setEffort: vi.fn(),
    ...overrides,
  } as unknown as CommandContext;
}

describe("commands/effort", () => {
  it("shows the current effort level when invoked without arguments", async () => {
    const context = createContext("high");
    const result = await effortCommand.execute("", context);

    expect(result.type).toBe("message");
    if (result.type !== "message") throw new Error("expected message result");
    expect(result.text).toBe("Current effort: high");
    expect(context.setEffort).not.toHaveBeenCalled();
  });

  it("updates effort to minimal and confirms the change", async () => {
    const context = createContext("high");
    const result = await effortCommand.execute("minimal", context);

    expect(result.type).toBe("message");
    if (result.type !== "message") throw new Error("expected message result");
    expect(result.text).toBe("Effort changed to: minimal");
    expect(context.setEffort).toHaveBeenCalledWith("minimal");
  });

  it.each(EFFORT_LEVELS)("accepts valid effort level '%s'", async (level) => {
    const context = createContext("medium");
    const result = await effortCommand.execute(level, context);

    expect(result.type).toBe("message");
    if (result.type !== "message") throw new Error("expected message result");
    expect(result.text).toBe(`Effort changed to: ${level}`);
    expect(context.setEffort).toHaveBeenCalledWith(level);
  });

  it("rejects invalid effort levels with usage guidance", async () => {
    const context = createContext("medium");
    const result = await effortCommand.execute("super-ultra", context);

    expect(result.type).toBe("message");
    if (result.type !== "message") throw new Error("expected message result");
    expect(result.text).toContain("Invalid effort level: super-ultra");
    expect(result.text).toContain(EFFORT_LEVELS.join(", "));
    expect(context.setEffort).not.toHaveBeenCalled();
  });
});

describe("interactive /effort", () => {
  it("opens a picker and applies the selection through the existing setter", async () => {
    const setPickerActive = vi.fn();
    const showEffortPicker = vi.fn((done: (effort?: EffortLevel) => void) => done("max"));
    const context = createContext("high", { setPickerActive, showEffortPicker });
    expect(await effortCommand.execute("", context)).toEqual({ type: "message", text: "Effort changed to: max" });
    expect(showEffortPicker).toHaveBeenCalledOnce();
    expect(context.setEffort).toHaveBeenCalledExactlyOnceWith("max");
    expect(setPickerActive.mock.calls).toEqual([[true], [false]]);
  });

  it("cancels without changing the effort and releases the picker", async () => {
    const setPickerActive = vi.fn();
    const context = createContext("high", { setPickerActive, showEffortPicker: (done: (effort?: EffortLevel) => void) => done() });
    expect(await effortCommand.execute("", context)).toEqual({ type: "none" });
    expect(context.setEffort).not.toHaveBeenCalled();
    expect(setPickerActive.mock.calls).toEqual([[true], [false]]);
  });

  it("releases picker state if opening fails", async () => {
    const setPickerActive = vi.fn();
    const context = createContext("high", { setPickerActive, showEffortPicker: () => { throw new Error("picker failed"); } });
    await expect(effortCommand.execute("", context)).rejects.toThrow("picker failed");
    expect(setPickerActive.mock.calls).toEqual([[true], [false]]);
    expect(context.setEffort).not.toHaveBeenCalled();
  });

  it.each(["low", "  MAX ", "super-ultra"])("keeps the explicit argument %j non-interactive", async (args) => {
    const showEffortPicker = vi.fn();
    const withPicker = createContext("high", { setPickerActive: vi.fn(), showEffortPicker });
    const withoutPicker = createContext("high");
    expect(await effortCommand.execute(args, withPicker)).toEqual(await effortCommand.execute(args, withoutPicker));
    expect(showEffortPicker).not.toHaveBeenCalled();
    expect(vi.mocked(withPicker.setEffort).mock.calls).toEqual(vi.mocked(withoutPicker.setEffort).mock.calls);
  });

  it("prints the current level instead of opening a picker while a turn is running", async () => {
    const setPickerActive = vi.fn();
    const showEffortPicker = vi.fn();
    const context = createContext("medium", { setPickerActive, showEffortPicker, isLoading: true });
    expect(await effortCommand.execute("", context)).toEqual({ type: "message", text: "Current effort: medium" });
    expect(showEffortPicker).not.toHaveBeenCalled();
    expect(setPickerActive).not.toHaveBeenCalled();
    expect(context.setEffort).not.toHaveBeenCalled();
  });

  it("prints the current level in headless mode, where no picker is available", async () => {
    const setPickerActive = vi.fn();
    const context = createContext("medium", { setPickerActive, showEffortPicker: undefined });
    expect(await effortCommand.execute("", context)).toEqual({ type: "message", text: "Current effort: medium" });
    expect(setPickerActive).not.toHaveBeenCalled();
  });

  it("keeps the level descriptions in the usage text", () => {
    expect(effortCommand.usage).toBe(
      "Usage: /effort [level]\n\n" +
      "  /effort          Open the effort picker\n" +
      "  /effort minimal  Minimal reasoning effort\n" +
      "  /effort low      Fast, concise responses\n" +
      "  /effort medium   Balanced\n" +
      "  /effort high     Careful, thorough reasoning (default)\n" +
      "  /effort max      Maximum depth and verification",
    );
  });
});
