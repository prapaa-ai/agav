import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import Ink from "../ink/ink.js";
import SessionNoticeLine, { type SessionNotice } from "../components/session-notice.js";
import { stripAnsi, visualLen } from "../utils/wrap-text.js";

// The footer row is truncated from the right. In a narrow terminal that used to
// cut into the `/notices` hint ("/no…"), leaving a command that cannot be typed.

const WARNING: SessionNotice = { severity: "warning", text: "MCP server docs needs sign-in before its tools load" };
const ERROR: SessionNotice = { severity: "error", text: "Provider timed out while streaming the reply" };
const OLDER: SessionNotice = { severity: "warning", text: "Older notice" };

/** Render the notice row in a terminal `columns` wide and return the painted rows. */
async function renderRows(notices: SessionNotice[], columns: number): Promise<string[]> {
  const stdout = Object.assign(new EventEmitter(), { columns, rows: 10, fd: 1, isTTY: true, write: () => true }) as unknown as typeof process.stdout;
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: vi.fn(), resume: vi.fn(), pause: vi.fn(), read: () => null }) as unknown as NodeJS.ReadStream;
  const ink = new Ink({ stdout, stdin, stderr: stdout, patchConsole: false, exitOnCtrlC: false, alternateScreen: false, maxFps: 30 });
  try {
    ink.render(h(SessionNoticeLine, { notices, columns }));
    await ink.waitUntilRenderFlush();
    return stripAnsi((ink as unknown as { lastOutput: string }).lastOutput).split("\n").filter(row => row.trim());
  } finally {
    ink.unmount();
  }
}

const renderRow = async (notices: SessionNotice[], columns: number) => {
  const rows = await renderRows(notices, columns);
  expect(rows, `rows at ${columns} columns`).toHaveLength(1);
  expect(visualLen(rows[0]!), `width at ${columns} columns`).toBeLessThanOrEqual(columns);
  return rows[0]!;
};

describe("SessionNoticeLine in a narrow footer", () => {
  it("leaves the notice unchanged at a normal width", async () => {
    expect(await renderRow([WARNING], 80)).toBe("Warning: MCP server docs needs sign-in before its tools load");
    expect(await renderRow([WARNING, OLDER], 80)).toBe("Warning · /notices: MCP server docs needs sign-in before its tools load");
    expect(await renderRow([ERROR, OLDER], 80)).toBe("Error · /notices: Provider timed out while streaming the reply");
  });

  it("shortens the summary first and keeps the whole hint", async () => {
    expect(await renderRow([WARNING, OLDER], 40)).toBe("Warning · /notices: MCP server docs nee…");
    expect(await renderRow([WARNING], 40)).toBe("Warning · /notices: MCP server docs nee…");
    expect(await renderRow([WARNING, OLDER], 21)).toBe("Warning · /notices: …");
    expect(await renderRow([WARNING, OLDER], 20)).toBe("Warning · /notices:…");
    expect(await renderRow([ERROR, OLDER], 20)).toBe("Error · /notices: P…");
  });

  it("drops the summary rather than cutting into the command", async () => {
    expect(await renderRow([WARNING, OLDER], 19)).toBe("Warning · /notices");
    expect(await renderRow([WARNING, OLDER], 18)).toBe("Warning · /notices");
    expect(await renderRow([ERROR, OLDER], 17)).toBe("Error · /notices");
    expect(await renderRow([ERROR, OLDER], 16)).toBe("Error · /notices");
  });

  it("shows the bare command when the label no longer fits beside it", async () => {
    for (const columns of [17, 12, 8]) expect(await renderRow([WARNING, OLDER], columns)).toBe("/notices");
    for (const columns of [15, 12, 8]) expect(await renderRow([ERROR], columns)).toBe("/notices");
  });

  it("shows no command at all when even /notices cannot fit", async () => {
    expect(await renderRow([WARNING, OLDER], 7)).toBe("Warning");
    expect(await renderRow([WARNING, OLDER], 5)).toBe("Warn…");
    expect(await renderRow([ERROR, OLDER], 7)).toBe("Error");
    expect(await renderRow([ERROR], 4)).toBe("Err…");
  });

  it("preserves actionHint before the message when a long error is truncated", async () => {
    const longError: SessionNotice = {
      severity: "error",
      text: '429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of requests exceeded the limit"}}',
      actionHint: "Ctrl+R to retry",
    };
    const row = await renderRow([longError], 100);
    expect(row).toContain("Error (Ctrl+R to retry) · /notices: 429");
    expect(row.endsWith("…")).toBe(true);
  });

  it.each([["warning", WARNING], ["error", ERROR]] as const)("never wraps or shows a cut-off command for %s notices at any width", async (_severity, notice) => {
    for (let columns = 1; columns <= 90; columns++) {
      // eslint-disable-next-line no-await-in-loop
      const row = await renderRow([notice, OLDER], columns);
      // A slash only ever appears as the complete command, ended by ":" or the row.
      if (row.includes("/")) expect(row, `row at ${columns} columns`).toMatch(/\/notices(:|$)/);
      if (columns >= 8) expect(row, `row at ${columns} columns`).toContain("/notices");
    }
  });
});
