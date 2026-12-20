import { basename } from "node:path";

export type TerminalTitleActivity = "idle" | "running" | "confirm";

const ACTIVITY_PREFIX: Record<TerminalTitleActivity, string> = {
  idle: "",
  running: "… ",
  confirm: "! ",
};

// C0, DEL and C1 controls (BEL, ESC and the 8-bit ST among them) would end the
// OSC sequence early and let the rest of a session name reach the terminal.
const TITLE_UNSAFE = /[\x00-\x1f\x7f-\x9f]+/g;

const PUSH_TITLE = "\x1b[22;0t";
const POP_TITLE = "\x1b[23;0t";

function clean(text: string): string {
  return text.replace(TITLE_UNSAFE, " ").replace(/\s+/g, " ").trim();
}

/** `Agav · <session name or project directory>`, prefixed while a turn runs or waits for the user. */
export function formatTerminalTitle(sessionName: string | undefined, projectDir: string, activity: TerminalTitleActivity): string {
  const label = clean(sessionName ?? "") || clean(basename(projectDir)) || clean(projectDir);
  return `${ACTIVITY_PREFIX[activity]}Agav${label ? ` · ${label}` : ""}`;
}

export function canSetTerminalTitle(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  return stream.isTTY === true && env.TERM !== "dumb";
}

export type AttentionBellMode = "off" | "approvals" | "always";

export const LONG_TURN_BELL_MS = 30_000;

/**
 * Write BEL (\x07) to `stream` when the terminal supports it and the
 * configured `attentionBell` policy allows the transition.
 */
export function ringAttentionBell(
  stream: Pick<NodeJS.WriteStream, "write" | "isTTY">,
  mode: AttentionBellMode | undefined,
  event: "confirm" | "turn_end",
  turnDurationMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const effective = mode ?? "approvals";
  if (effective === "off" || !canSetTerminalTitle(stream, env)) return false;
  if (event === "confirm") {
    stream.write("\x07");
    return true;
  }
  if (effective === "always" && (turnDurationMs ?? 0) > LONG_TURN_BELL_MS) {
    stream.write("\x07");
    return true;
  }
  return false;
}

export interface TerminalTitle {
  set(title: string): void;
  /** Pop the title saved at startup. Later calls to set and restore do nothing. */
  restore(): void;
}

/**
 * Save the current title on the terminal's title stack and return a handle that
 * sets and later restores it. Undefined when `enabled` (the `terminalTitle`
 * config option) is false or the stream is not a terminal.
 */
export function createTerminalTitle(stream: Pick<NodeJS.WriteStream, "write" | "isTTY">, enabled: boolean | undefined, env: NodeJS.ProcessEnv = process.env): TerminalTitle | undefined {
  if (enabled === false || !canSetTerminalTitle(stream, env)) return undefined;
  stream.write(PUSH_TITLE);
  let current: string | undefined;
  let restored = false;
  return {
    set(title) {
      const safe = clean(title);
      if (restored || safe === current) return;
      current = safe;
      stream.write(`\x1b]0;${safe}\x07`);
    },
    restore() {
      if (restored) return;
      restored = true;
      stream.write(POP_TITLE);
    },
  };
}
