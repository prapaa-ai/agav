import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import render from "../ink/render.js";
import ToolCallDisplay, { type ToolCallInfo } from "../components/tool-call-display.js";

type FakeStdout = NodeJS.WriteStream & { chunks: string[] };

const makeStdout = (columns = 80): FakeStdout => {
  const emitter = new EventEmitter() as unknown as FakeStdout;
  emitter.chunks = [];
  emitter.isTTY = true;
  emitter.columns = columns;
  emitter.rows = 20;
  emitter.write = ((data: string) => {
    emitter.chunks.push(data);
    return true;
  }) as FakeStdout["write"];
  return emitter;
};

const makeStdin = (): NodeJS.ReadStream => {
  const emitter = new EventEmitter() as unknown as NodeJS.ReadStream;
  emitter.isTTY = true;
  emitter.setRawMode = (() => emitter) as NodeJS.ReadStream["setRawMode"];
  emitter.resume = (() => emitter) as NodeJS.ReadStream["resume"];
  emitter.pause = (() => emitter) as NodeJS.ReadStream["pause"];
  emitter.read = (() => null) as NodeJS.ReadStream["read"];
  return emitter;
};

const stripAnsi = (s: string): string => s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

const rawLastFrame = (chunks: string[]): string => {
  const painted = chunks.filter((chunk) => /[a-z0-9]/i.test(stripAnsi(chunk)));
  return painted.at(-1) ?? "";
};

const flush = async (instance: { waitUntilRenderFlush: () => Promise<void> }) => {
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  await instance.waitUntilRenderFlush();
};

const shellCall = (overrides: Partial<ToolCallInfo> = {}): ToolCallInfo => ({
  toolName: "run_command",
  toolCallId: "sh-1",
  input: { command: "npm test" },
  status: "running",
  ...overrides,
});

const mount = async (element: ReturnType<typeof h>, columns = 80) => {
  const stdout = makeStdout(columns);
  const instance = render(element, {
    stdout,
    stdin: makeStdin(),
    patchConsole: false,
    exitOnCtrlC: false,
  });
  await flush(instance);
  return { stdout, instance };
};

describe("ToolCallDisplay live output", () => {
  it("renders latestOutput dimmed under a running Shell row and hides it once finished", async () => {
    const { stdout, instance } = await mount(
      h(ToolCallDisplay, { toolCall: shellCall({ latestOutput: "Compiling source/app.tsx..." }) }),
    );
    try {
      const raw = rawLastFrame(stdout.chunks);
      const plain = stripAnsi(raw);
      expect(plain).toContain("Shell npm test");
      expect(plain).toContain("     Compiling source/app.tsx...");

      instance.rerender(
        h(ToolCallDisplay, { toolCall: shellCall({ status: "done", latestOutput: "Compiling source/app.tsx..." }) }),
      );
      await flush(instance);
      const donePlain = stripAnsi(rawLastFrame(stdout.chunks));
      expect(donePlain).toContain("✓ Shell npm test");
      expect(donePlain).not.toContain("Compiling source/app.tsx...");
    } finally {
      instance.unmount();
    }
  });

  it("trims long latestOutput to terminal width and strips ANSI/control characters", async () => {
    const { stdout, instance } = await mount(
      h(ToolCallDisplay, {
        toolCall: shellCall({ latestOutput: "\x1b[32mDownloading\x1b[0m\tpackage-with-a-very-long-name-1.2.3\x07" }),
      }),
      30,
    );
    try {
      const lines = stripAnsi(rawLastFrame(stdout.chunks))
        .split("\n")
        .map((line) => line.replace(/\r/g, ""))
        .filter((line) => line.includes("Downloading"));
      expect(lines).toHaveLength(1);
      expect(lines[0]!.length).toBeLessThanOrEqual(30);
      expect(lines[0]).toMatch(/^     Downloading .*\.\.\.$/);
    } finally {
      instance.unmount();
    }
  });

  it("renders nothing extra when latestOutput is absent or whitespace-only", async () => {
    const { stdout, instance } = await mount(
      h(ToolCallDisplay, { toolCall: shellCall({ latestOutput: "   \n\t" }) }),
    );
    try {
      const lines = stripAnsi(rawLastFrame(stdout.chunks))
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Shell npm test");
    } finally {
      instance.unmount();
    }
  });
});
