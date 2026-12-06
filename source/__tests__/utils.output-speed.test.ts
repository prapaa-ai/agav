import { describe, expect, it } from "vitest";
import {
  MIN_OUTPUT_SPEED_DURATION_MS,
  MIN_OUTPUT_SPEED_TOKENS,
  computeOutputSpeed,
  formatOutputSpeed,
} from "../utils/output-speed.js";

describe("computeOutputSpeed", () => {
  it("returns tokens per second for a normal response", () => {
    expect(computeOutputSpeed(420, 10_000)).toBe(42);
    expect(computeOutputSpeed(100, 2000)).toBe(50);
    expect(computeOutputSpeed(75, 1500)).toBe(50);
  });

  it("returns undefined for zero, negative or missing tokens", () => {
    expect(computeOutputSpeed(0, 5000)).toBeUndefined();
    expect(computeOutputSpeed(-5, 5000)).toBeUndefined();
    expect(computeOutputSpeed(undefined, 5000)).toBeUndefined();
    expect(computeOutputSpeed(Number.NaN, 5000)).toBeUndefined();
  });

  it("returns undefined for a missing or invalid duration", () => {
    expect(computeOutputSpeed(100, undefined)).toBeUndefined();
    expect(computeOutputSpeed(100, Number.NaN)).toBeUndefined();
    expect(computeOutputSpeed(100, 0)).toBeUndefined();
    expect(computeOutputSpeed(100, -10)).toBeUndefined();
  });

  it("returns undefined below the minimum duration, and accepts exactly the minimum", () => {
    expect(computeOutputSpeed(100, MIN_OUTPUT_SPEED_DURATION_MS - 1)).toBeUndefined();
    expect(computeOutputSpeed(100, MIN_OUTPUT_SPEED_DURATION_MS)).toBe(200);
  });

  it("returns undefined below the minimum token count, and accepts exactly the minimum", () => {
    expect(computeOutputSpeed(MIN_OUTPUT_SPEED_TOKENS - 1, 5000)).toBeUndefined();
    expect(computeOutputSpeed(MIN_OUTPUT_SPEED_TOKENS, 5000)).toBe(MIN_OUTPUT_SPEED_TOKENS / 5);
  });
});

describe("formatOutputSpeed", () => {
  it("rounds to a whole number from 10 up", () => {
    expect(formatOutputSpeed(42)).toBe("42 tok/s");
    expect(formatOutputSpeed(42.4)).toBe("42 tok/s");
    expect(formatOutputSpeed(42.5)).toBe("43 tok/s");
    expect(formatOutputSpeed(10)).toBe("10 tok/s");
    expect(formatOutputSpeed(1234.6)).toBe("1235 tok/s");
  });

  it("keeps one decimal below 10", () => {
    expect(formatOutputSpeed(7.46)).toBe("7.5 tok/s");
    expect(formatOutputSpeed(2)).toBe("2.0 tok/s");
    expect(formatOutputSpeed(9.94)).toBe("9.9 tok/s");
  });

  it("never shows 10.0: values that round up to 10 print as 10", () => {
    expect(formatOutputSpeed(9.96)).toBe("10 tok/s");
    expect(formatOutputSpeed(9.999)).toBe("10 tok/s");
  });

  it("returns an empty string when there is no usable value", () => {
    expect(formatOutputSpeed(undefined)).toBe("");
    expect(formatOutputSpeed(0)).toBe("");
    expect(formatOutputSpeed(-3)).toBe("");
    expect(formatOutputSpeed(Number.NaN)).toBe("");
    expect(formatOutputSpeed(Number.POSITIVE_INFINITY)).toBe("");
  });
});
