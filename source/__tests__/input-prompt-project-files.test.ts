import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement as h, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import render from "../ink/render.js";
import InputPrompt from "../components/input-prompt.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

const projectFiles = vi.hoisted(() => ({
  getProjectFileIndex: vi.fn(),
  peekProjectFileIndex: vi.fn((_root: string): { path: string; name: string; hidden: boolean }[] => []),
  rankProjectFiles: vi.fn((files: readonly { path: string; name: string }[], query: string, limit: number) => {
    const needle = query.toLowerCase();
    return files.filter(file => file.name.startsWith(needle)).map(file => file.path).slice(0, limit);
  }),
}));

const indexed = (path: string) => ({ path, name: path.split("/").at(-1)!.toLowerCase(), hidden: false });

vi.mock("../utils/project-files.js", () => projectFiles);
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: async () => {} }));

/** Mounts an InputPrompt on fake streams and returns helpers to type into it and read its output. */
function mountPrompt() {
  let value = "";
  const chunks: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 100,
    rows: 30,
    write: (text: string) => { chunks.push(text); return true; },
  }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode() { return this; },
    resume() { return this; },
    pause() { return this; },
    read: () => null,
  }) as unknown as NodeJS.ReadStream;
  const Host = () => {
    const [text, setText] = useState(value);
    value = text;
    return h(InputPrompt, { value: text, onChange: setText, onSubmit: () => {}, keybindings: DEFAULT_KEYBINDINGS });
  };
  const instance = render(h(Host), { stdout, stdin, patchConsole: false, exitOnCtrlC: false });
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 40));
    await instance.waitUntilRenderFlush();
  };
  const output = () => chunks.join("").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  return { stdin, instance, settle, output };
}

describe("InputPrompt project-file suggestions", () => {
  it("shows directory matches before the index resolves, then keeps both kinds visible", async () => {
    const previousCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "agav-project-suggestions-"));
    for (let index = 0; index < 12; index++) writeFileSync(join(root, `s${index}-local.ts`), "");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "s-project.ts"), "");
    process.chdir(root);

    let resolveIndex!: (files: ReturnType<typeof indexed>[]) => void;
    const pendingIndex = new Promise<ReturnType<typeof indexed>[]>(resolve => { resolveIndex = resolve; });
    projectFiles.getProjectFileIndex.mockReset().mockReturnValue(pendingIndex);
    projectFiles.peekProjectFileIndex.mockReturnValue([]);
    projectFiles.rankProjectFiles.mockClear();

    const { stdin, instance, settle, output } = mountPrompt();

    try {
      stdin.emit("data", Buffer.from("@s"));
      await vi.waitFor(async () => {
        await settle();
        expect(output()).toContain("@s0-local.ts");
      });
      expect(output()).not.toContain("@src/s-project.ts");

      resolveIndex([...Array.from({ length: 12 }, (_, index) => `s${index}-local.ts`), "src/s-project.ts"].map(indexed));
      await vi.waitFor(async () => {
        await settle();
        expect(output()).toContain("@src/s-project.ts");
      });
      expect(output()).toContain("@s0-local.ts");
    } finally {
      instance.unmount();
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ranks the project index once per keystroke when the index resolves to the array already peeked", async () => {
    const previousCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "agav-project-rank-once-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "s-project.ts"), "");
    process.chdir(root);

    // A fresh index hands back the same array instance that peekProjectFileIndex returns.
    const files = [indexed("src/s-project.ts")];
    projectFiles.getProjectFileIndex.mockReset().mockResolvedValue(files);
    projectFiles.peekProjectFileIndex.mockReset().mockReturnValue(files);
    projectFiles.rankProjectFiles.mockClear();

    const { stdin, instance, settle, output } = mountPrompt();

    try {
      stdin.emit("data", Buffer.from("@"));
      await settle();
      projectFiles.rankProjectFiles.mockClear();

      stdin.emit("data", Buffer.from("s"));
      await vi.waitFor(async () => {
        await settle();
        expect(output()).toContain("@src/s-project.ts");
      });
      expect(projectFiles.rankProjectFiles).toHaveBeenCalledTimes(1);
    } finally {
      instance.unmount();
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
