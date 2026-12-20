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

export function canRingTerminalBell(stream: { isTTY?: boolean }): boolean {
  return stream.isTTY === true;
}

export type TerminalBell = () => void;

/**
 * Return a handle that writes a single BEL (`\x07`) to `stream`, or `undefined`
 * when `stream` is not a TTY.
 */
export function createTerminalBell(stream: Pick<NodeJS.WriteStream, "write" | "isTTY">): TerminalBell | undefined {
  if (!canRingTerminalBell(stream)) return undefined;
  return () => {
    if (canRingTerminalBell(stream)) {
      stream.write("\x07");
    }
  };
}

export interface TerminalTitle {
  set(title: string): void;
  /** Write a BEL (`\x07`) through the title stream when it is a TTY and not restored. */
  bell?(): void;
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
    bell() {
      if (!restored && canRingTerminalBell(stream)) {
        stream.write("\x07");
      }
    },
    restore() {
      if (restored) return;
      restored = true;
      stream.write(POP_TITLE);
    },
  };
}
