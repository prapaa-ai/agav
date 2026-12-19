import { EventEmitter } from "node:events";
import { createElement as h, useState } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

const mockHistory = vi.hoisted(() => ({
  loadPromptHistory: vi.fn<() => Promise<string[]>>(),
  savePromptHistory: vi.fn<(entry: string) => Promise<string[] | undefined>>(),
}));

vi.mock("../config/prompt-history.js", () => mockHistory);

const makeStdout = (): NodeJS.WriteStream => {
  const emitter = new EventEmitter() as unknown as NodeJS.WriteStream;
  emitter.isTTY = true;
  emitter.columns = 80;
  emitter.rows = 20;
  emitter.write = (() => true) as NodeJS.WriteStream["write"];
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

const settle = async (instance: { waitUntilRenderFlush: () => Promise<void> }) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await instance.waitUntilRenderFlush();
  }
};

let currentValue = "";

const Host = ({ resumeUserMessages }: { resumeUserMessages?: string[] }) => {
  const [value, setValue] = useState("");
  currentValue = value;
  return h(InputPrompt, {
    value,
    onChange: setValue,
    onSubmit: () => setValue(""),
    keybindings: DEFAULT_KEYBINDINGS,
    resumeUserMessages,
  });
};

beforeEach(() => {
  currentValue = "";
  vi.clearAllMocks();
});

describe("InputPrompt cross-session prompt history merge", () => {
  it("passes the new prompt to savePromptHistory and recalls merged entries from other sessions", async () => {
    mockHistory.loadPromptHistory.mockResolvedValue(["initial prompt"]);
    mockHistory.savePromptHistory.mockResolvedValue([
      "initial prompt",
      "from other window",
      "local prompt",
    ]);

    const stdout = makeStdout();
    const stdin = makeStdin();
    const instance = render(h(Host), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });

    try {
      await settle(instance);

      stdin.emit("data", Buffer.from("local prompt"));
      await settle(instance);
      stdin.emit("data", Buffer.from("\r"));
      await settle(instance);

      expect(mockHistory.savePromptHistory).toHaveBeenCalledExactlyOnceWith("local prompt");

      // Up-arrow should now recall local prompt, then the other window's prompt, then initial
      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("local prompt");

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("from other window");

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("initial prompt");
    } finally {
      instance.unmount();
    }
  });

  it("does not save prompts containing an API key", async () => {
    mockHistory.loadPromptHistory.mockResolvedValue(["safe prompt"]);
    mockHistory.savePromptHistory.mockResolvedValue(["safe prompt"]);

    const stdout = makeStdout();
    const stdin = makeStdin();
    const instance = render(h(Host), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });

    try {
      await settle(instance);

      stdin.emit("data", Buffer.from("/login agav_sk_TEST_SECRET_123456"));
      await settle(instance);
      stdin.emit("data", Buffer.from("\r"));
      await settle(instance);

      expect(mockHistory.savePromptHistory).not.toHaveBeenCalled();

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("safe prompt");
    } finally {
      instance.unmount();
    }
  });

  it("preserves resumeUserMessages and keeps Do Step entries filtered after submit", async () => {
    mockHistory.loadPromptHistory.mockResolvedValue(["Do Step 3", "disk old"]);
    mockHistory.savePromptHistory.mockResolvedValue(["Do Step 3", "disk old", "new"]);

    const stdout = makeStdout();
    const stdin = makeStdin();
    const instance = render(h(Host, { resumeUserMessages: ["resumed msg"] }), {
      stdout,
      stdin,
      patchConsole: false,
      exitOnCtrlC: false,
    });

    try {
      await settle(instance);

      stdin.emit("data", Buffer.from("new"));
      await settle(instance);
      stdin.emit("data", Buffer.from("\r"));
      await settle(instance);

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("new");

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("resumed msg");

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("disk old");

      // Further Up should stay at "disk old" and never surface "Do Step 3"
      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("disk old");
    } finally {
      instance.unmount();
    }
  });

  it("does not overwrite historyRef while the user is actively navigating Up-arrow recall", async () => {
    mockHistory.loadPromptHistory.mockResolvedValue(["older", "previous"]);
    let resolveSave!: (value: string[]) => void;
    mockHistory.savePromptHistory.mockImplementation(
      () => new Promise<string[]>((resolve) => { resolveSave = resolve; }),
    );

    const stdout = makeStdout();
    const stdin = makeStdin();
    const instance = render(h(Host), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });

    try {
      await settle(instance);

      stdin.emit("data", Buffer.from("submitted"));
      await settle(instance);
      stdin.emit("data", Buffer.from("\r"));
      await settle(instance);

      // Start pressing Up before savePromptHistory resolves
      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("submitted");

      // Late resolution with an entry from another window between "previous" and "submitted"
      resolveSave(["older", "previous", "from other window", "submitted"]);
      await settle(instance);

      // Next Up must still step cleanly to "previous" (guard prevents mid-recall jump)
      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("previous");

      // Walk back down to the empty draft so recall resets
      stdin.emit("data", Buffer.from("\x1b[B"));
      await settle(instance);
      expect(currentValue).toBe("submitted");

      stdin.emit("data", Buffer.from("\x1b[B"));
      await settle(instance);
      expect(currentValue).toBe("");

      // Next recall applies the deferred merged list: submitted -> from other window -> previous
      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("submitted");

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("from other window");

      stdin.emit("data", Buffer.from("\x1b[A"));
      await settle(instance);
      expect(currentValue).toBe("previous");
    } finally {
      instance.unmount();
    }
  });
});
