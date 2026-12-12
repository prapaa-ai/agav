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
  rankProjectFiles: vi.fn((files: readonly string[], query: string, limit: number) => {
    const needle = query.toLowerCase();
    return files.filter(path => path.split("/").at(-1)!.toLowerCase().startsWith(needle)).slice(0, limit);
  }),
}));

vi.mock("../utils/project-files.js", () => projectFiles);
vi.mock("../config/prompt-history.js", () => ({ loadPromptHistory: async () => [], savePromptHistory: async () => {} }));

describe("InputPrompt project-file suggestions", () => {
  it("shows directory matches before the index resolves, then keeps both kinds visible", async () => {
    const previousCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "agav-project-suggestions-"));
    for (let index = 0; index < 12; index++) writeFileSync(join(root, `s${index}-local.ts`), "");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "s-project.ts"), "");
    process.chdir(root);

    let resolveIndex!: (files: string[]) => void;
    const pendingIndex = new Promise<string[]>(resolve => { resolveIndex = resolve; });
    projectFiles.getProjectFileIndex.mockReset().mockReturnValue(pendingIndex);
    projectFiles.rankProjectFiles.mockClear();

    let value = "";
    const stdout = Object.assign(new EventEmitter(), {
      isTTY: true,
      columns: 100,
      rows: 30,
      write: (text: string) => { chunks.push(text); return true; },
    }) as unknown as NodeJS.WriteStream;
    const chunks: string[] = [];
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

    try {
      stdin.emit("data", Buffer.from("@s"));
      await vi.waitFor(async () => {
        await settle();
        expect(output()).toContain("@s0-local.ts");
      });
      expect(output()).not.toContain("@src/s-project.ts");

      resolveIndex([...Array.from({ length: 12 }, (_, index) => `s${index}-local.ts`), "src/s-project.ts"]);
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
});
