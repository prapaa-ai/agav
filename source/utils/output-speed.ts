/**
 * Output speed for the footer: how fast the model itself generates tokens.
 *
 * The turn timer covers the whole agent turn, tool execution and approval waits
 * included, so it cannot answer "how fast is this model?". These helpers turn a
 * single model response (first streamed token to the end of that response) into
 * a readable rate.
 */

/** Responses shorter than this are too small for a rate to mean anything. */
export const MIN_SPEED_OUTPUT_TOKENS = 10;

/** A measure window shorter than this is dominated by stream startup noise. */
export const MIN_SPEED_WINDOW_MS = 500;

/**
 * Output tokens per second for one model response, or null when the provider
 * reported no output usage or the response is too short to measure.
 */
export function outputTokensPerSecond(
  outputTokens: number,
  windowMs: number,
): number | null {
  if (!Number.isFinite(outputTokens) || !Number.isFinite(windowMs)) return null;
  if (outputTokens < MIN_SPEED_OUTPUT_TOKENS || windowMs < MIN_SPEED_WINDOW_MS) return null;
  const rate = (outputTokens * 1000) / windowMs;
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** Footer text for a measured rate, e.g. "42 tok/s"; empty when nothing to show. */
export function formatOutputSpeed(tokensPerSecond: number | null | undefined): string {
  if (tokensPerSecond == null || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return "";
  return `${Math.round(tokensPerSecond)} tok/s`;
}
