import { describe, expect, it } from "vitest";
import {
  MIN_SPEED_OUTPUT_TOKENS,
  MIN_SPEED_WINDOW_MS,
  formatOutputSpeed,
  outputTokensPerSecond,
} from "../utils/output-speed.js";

describe("outputTokensPerSecond", () => {
  it("divides the provider's output tokens by the streamed window", () => {
    expect(outputTokensPerSecond(420, 10_000)).toBeCloseTo(42);
    expect(outputTokensPerSecond(1000, 2_000)).toBeCloseTo(500);
  });

  it("omits a response the provider reported no output tokens for", () => {
    expect(outputTokensPerSecond(0, 5_000)).toBeNull();
  });

  it("omits a response too short to measure", () => {
    expect(outputTokensPerSecond(MIN_SPEED_OUTPUT_TOKENS - 1, 5_000)).toBeNull();
    expect(outputTokensPerSecond(500, MIN_SPEED_WINDOW_MS - 1)).toBeNull();
  });

  it("measures at the thresholds", () => {
    expect(outputTokensPerSecond(MIN_SPEED_OUTPUT_TOKENS, MIN_SPEED_WINDOW_MS)).toBeCloseTo(20);
  });

  it("ignores values that are not finite", () => {
    expect(outputTokensPerSecond(Number.NaN, 5_000)).toBeNull();
    expect(outputTokensPerSecond(500, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("formatOutputSpeed", () => {
  it("renders a whole-number rate with its unit", () => {
    expect(formatOutputSpeed(42.4)).toBe("42 tok/s");
    expect(formatOutputSpeed(41.6)).toBe("42 tok/s");
  });

  it("renders nothing without a measured rate", () => {
    expect(formatOutputSpeed(null)).toBe("");
    expect(formatOutputSpeed(undefined)).toBe("");
    expect(formatOutputSpeed(0)).toBe("");
    expect(formatOutputSpeed(Number.NaN)).toBe("");
  });
});
