import { join, relative, resolve, sep } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  _clearConfigCache,
  projectRelativePath,
  terminalRelativePaths,
  terminalToolValue,
  toolPathValues,
} from "../utils/display-path.js";

// Isolate from the developer's real ~/.agav/config.json and ./.agav/config.json:
// shouldHideAbsolutePath() reads both, so a local hideAbsolutePath setting would change every result.
const agavConfig = vi.hoisted(() => ({ contents: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const isAgavConfig = (path: unknown) => String(path).endsWith(`${sep}.agav${sep}config.json`);
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      isAgavConfig(path) ? agavConfig.contents !== undefined : actual.existsSync(path),
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) =>
      isAgavConfig(path) ? agavConfig.contents! : (actual.readFileSync as (...a: unknown[]) => unknown)(path, ...rest)) as typeof actual.readFileSync,
  };
});

const ROOT = resolve(sep, "workspace", "agav-project");

describe("utils/display-path", () => {
  beforeEach(() => {
    agavConfig.contents = undefined;
    _clearConfigCache();
  });

  describe("projectRelativePath", () => {
    it("returns empty string unchanged", () => {
      expect(projectRelativePath("", ROOT)).toBe("");
    });

    it("converts an absolute path under root to a relative path", () => {
      const target = join(ROOT, "source", "utils", "display-path.ts");
      expect(projectRelativePath(target, ROOT)).toBe(join("source", "utils", "display-path.ts"));
    });

    it("returns '.' when the absolute path equals root", () => {
      expect(projectRelativePath(ROOT, ROOT)).toBe(".");
    });

    it("returns path.relative output for an absolute path outside root", () => {
      const outside = resolve(sep, "workspace", "other-repo", "index.ts");
      expect(projectRelativePath(outside, ROOT)).toBe(relative(ROOT, outside));
    });

    it("normalizes relative '.' and './' prefixes", () => {
      expect(projectRelativePath(".", ROOT)).toBe(".");
      expect(projectRelativePath("./", ROOT)).toBe(".");
      expect(projectRelativePath("./src/app.ts", ROOT)).toBe("src/app.ts");
      expect(projectRelativePath("src/app.ts", ROOT)).toBe("src/app.ts");
    });
  });

  describe("toolPathValues", () => {
    it("returns an empty array for undefined or empty input", () => {
      expect(toolPathValues()).toEqual([]);
      expect(toolPathValues({})).toEqual([]);
    });

    it("collects string values for path-like keys (case-insensitive) and skips non-strings", () => {
      const result = toolPathValues({
        path: "a.ts",
        file: "b.ts",
        filename: "c.ts",
        directory: "src",
        dir: "lib",
        cwd: ROOT,
        root: ROOT,
        target_path: "d.ts",
        FILE_NAME_DIR: "e",
        output_file: 123,
        working_dir: null,
        base_root: ["x"],
        command: "ls -la",
        filepath: "not-delimited.ts",
      });

      expect(result).toEqual([
        "a.ts",
        "b.ts",
        "c.ts",
        "src",
        "lib",
        ROOT,
        ROOT,
        "d.ts",
        "e",
      ]);
    });
  });

  describe("terminalRelativePaths", () => {
    it("returns empty string unchanged", () => {
      expect(terminalRelativePaths("", [], ROOT)).toBe("");
    });

    it("strips the root prefix from embedded paths", () => {
      const nested = join(ROOT, "source", "app.tsx");
      const text = `Edited ${nested} and checked ${join(ROOT, "package.json")}`;
      expect(terminalRelativePaths(text, [], ROOT)).toBe(
        `Edited ${join("source", "app.tsx")} and checked package.json`,
      );
    });

    it("handles a root that already ends with a path separator", () => {
      const rootWithSep = `${ROOT}${sep}`;
      const text = `Reading ${join(ROOT, "README.md")}`;
      expect(terminalRelativePaths(text, [], rootWithSep)).toBe("Reading README.md");
    });

    it("replaces standalone root references with '.'", () => {
      expect(terminalRelativePaths(`cwd=${ROOT}`, [], ROOT)).toBe("cwd=.");
      expect(terminalRelativePaths(`(${ROOT})`, [], ROOT)).toBe("(.)");
    });

    it("relativizes explicit pathValues outside root at token boundaries", () => {
      const outside = resolve(sep, "workspace", "shared", "config.json");
      const expectedRel = relative(ROOT, outside);
      const text = `Loaded "${outside}" successfully`;
      expect(terminalRelativePaths(text, [outside], ROOT)).toBe(`Loaded "${expectedRel}" successfully`);
    });
  });

  describe("terminalToolValue", () => {
    it("formats path-like string keys with projectRelativePath", () => {
      const absInCwd = join(process.cwd(), "source", "app.tsx");
      expect(terminalToolValue("file_path", absInCwd)).toBe(join("source", "app.tsx"));
      expect(terminalToolValue("path", "./source/app.tsx")).toBe("source/app.tsx");
    });

    it("strips cwd prefix from non-path string keys and serialized objects", () => {
      const absInCwd = join(process.cwd(), "source", "main.tsx");
      expect(terminalToolValue("command", `cat ${absInCwd}`)).toBe(`cat ${join("source", "main.tsx")}`);
      // A literal value: deriving it with the same prefix stripping would pass even if both were wrong.
      // (On Windows, JSON escapes the backslashes and the cwd prefix is not stripped.)
      if (process.platform !== "win32") {
        expect(terminalToolValue("args", { target: absInCwd })).toBe('{"target":"source/main.tsx"}');
      }
    });
  });
});
