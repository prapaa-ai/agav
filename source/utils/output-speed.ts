/**
 * Output speed (tokens per second) for the footer's `speed` segment.
 *
 * The agent loop measures how long a model response streamed (first streamed
 * token to the end of the response) and how many output tokens the provider
 * reported for it. This module turns those two numbers into a rate, and
 * refuses to produce one when the sample is too small to mean anything.
 */

/**
 * Shortest streaming window that yields a believable rate. The window starts
 * at the first token, so it excludes time-to-first-token but still contains
 * chunk batching and the provider's final usage frame; over a few hundred
 * milliseconds those dominate and a "rate" is mostly noise (3 tokens in 80ms
 * reads as 37 tok/s).
 */
export const MIN_OUTPUT_SPEED_DURATION_MS = 500;

/**
 * Fewest output tokens worth a rate. The first token opens the window but is
 * included in the provider's count, so a tiny count overstates the rate by
 * roughly one token's worth of time.
 */
export const MIN_OUTPUT_SPEED_TOKENS = 10;

/**
 * Output tokens per second, or `undefined` when there is nothing trustworthy
 * to show: no/invalid usage, too few tokens, or a window shorter than
 * {@link MIN_OUTPUT_SPEED_DURATION_MS}.
 */
export function computeOutputSpeed(
  outputTokens: number | undefined,
  durationMs: number | undefined,
): number | undefined {
  if (outputTokens === undefined || durationMs === undefined) return undefined;
  if (!Number.isFinite(outputTokens) || !Number.isFinite(durationMs)) return undefined;
  if (outputTokens < MIN_OUTPUT_SPEED_TOKENS) return undefined; // also covers zero/negative
  if (durationMs < MIN_OUTPUT_SPEED_DURATION_MS) return undefined;
  return outputTokens / (durationMs / 1000);
}

/**
 * Footer text for a rate, e.g. `42 tok/s`. Rounds to a whole number, keeping
 * one decimal below 10 (`7.5 tok/s`) where a whole number would be coarse.
 * Returns an empty string for an undefined or non-positive rate so the footer
 * omits the segment.
 */
export function formatOutputSpeed(tokensPerSecond: number | undefined): string {
  if (tokensPerSecond === undefined || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return "";
  if (tokensPerSecond < 9.95) return `${tokensPerSecond.toFixed(1)} tok/s`;
  return `${Math.round(tokensPerSecond)} tok/s`;
}
