/**
 * Parse a positive safe-integer iteration budget (digits only: no sign,
 * exponent, hex or decimal point), shared by `--max-turns N`
 * and `-c maxIterations=N` so the two flags always agree. Writes an actionable
 * error and exits 1 on bad input; `flag`/`usage` customize the message.
 */
export function parseMaxTurns(
  raw: string,
  flag = "--max-turns",
  usage = `Use ${flag} N or ${flag}=N.`,
): number {
  const value = raw.trim();
  const n = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(n) || n <= 0) {
    process.stderr.write(`Error: ${flag} must be a plain positive integer (digits only, 1–9007199254740991), got ${JSON.stringify(raw)}. ${usage}\n`);
    process.exit(1);
  }
  return n;
}

/**
 * Parse an Ollama TCP port (digits only, 1–65535), shared by `--ollama-port`
 * and `-c ollamaPort=N`. Writes an actionable error and exits 1 on bad input.
 */
export function parseOllamaPort(
  raw: string,
  flag = "--ollama-port",
  usage = `Use ${flag} N or ${flag}=N.`,
): number {
  const value = raw.trim();
  const n = Number(value);
  if (!/^[0-9]+$/.test(value) || n < 1 || n > 65535) {
    process.stderr.write(`Error: ${flag} must be a port number from 1 to 65535 (digits only), got ${JSON.stringify(raw)}. ${usage}\n`);
    process.exit(1);
  }
  return n;
}
