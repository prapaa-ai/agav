import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, platform: vi.fn(actual.platform) };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

import { platform } from "node:os";
import { execFile } from "node:child_process";
import { findFilesTool } from "../tools/find-files.js";
import type { ToolContext } from "../tools/types.js";

const excludedDirectories = ["node_modules", ".git", "build", "dist", ".next", ".venv", "__pycache__", "coverage"];
const originalDirectory = process.cwd();
let directory: string;
const hostPlatform = process.platform;
let nativeAvailable = hostPlatform !== "win32";
if (nativeAvailable) {
  try { execFileSync("find", [".", "-prune"], { stdio: "pipe" }); } catch { nativeAvailable = false; }
}
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "agav-find-test-"));
  vi.clearAllMocks();
});
afterEach(async () => {
  process.chdir(originalDirectory);
  vi.mocked(platform).mockReset();
  await rm(directory, { recursive: true, force: true });
});
async function file(name: string) {
  const path = join(directory, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "test\n");
  return path;
}
async function expectFiles(path: string, expected: string[], pattern = "*.ts") {
  const result = await findFilesTool.execute({ pattern, path });
  expect(result.isError).toBe(false);
  expect(result.output.split("\n").sort()).toEqual(expected.sort());
}

for (const backend of ["native", "fallback"] as const) {
  describe.skipIf(backend === "native" && !nativeAvailable)(`find_files ${backend}`, () => {
    beforeEach(() => {
      vi.mocked(platform).mockReturnValue(backend === "native" ? "darwin" : "win32");
    });
    afterEach(() => {
      if (backend === "fallback") expect(execFile).not.toHaveBeenCalled();
      else expect(execFile).toHaveBeenCalled();
    });

    it("skips all eight exclusions at the root and nested, including a default path", async () => {
      const visible = await file("src/visible.ts");
      for (const excluded of excludedDirectories) {
        await file(`${excluded}/noise.ts`);
        await file(`src/${excluded}/noise.ts`);
      }
      await expectFiles(directory, [visible]);
      process.chdir(directory);
      expect(await findFilesTool.execute({ pattern: "*.ts" })).toEqual({
        output: join(process.cwd(), "src/visible.ts"), isError: false,
      });
    });

    it("keeps noisy excluded files out of capped results", async () => {
      for (const excluded of excludedDirectories) {
        for (let i = 0; i < 30; i++) await file(`${excluded}/noise-${i}.ts`);
      }
      const visible: string[] = [];
      for (let i = 0; i < 205; i++) visible.push(await file(`src/visible-${i}.ts`));
      const result = await findFilesTool.execute({ pattern: "*.ts", path: directory });
      expect(result.isError).toBe(false);
      const lines = result.output.split("\n");
      expect(lines).toHaveLength(201);
      expect(new Set(lines.slice(0, 200)).size).toBe(200);
      expect(lines.slice(0, 200).every((path) => visible.includes(path))).toBe(true);
      expect(lines[200]).toBe(backend === "native" ? "... 5 more files" : "... results truncated at 200 files");
      const expanded = await findFilesTool.execute({ pattern: "*.ts", path: directory, max_results: 205 });
      expect(expanded.output.split("\n").sort()).toEqual(visible.sort());
    });

    it("uses the requested limit and reports truncation only when another match exists", async () => {
      await file("src/one.ts");
      await file("src/two.ts");
      const args = { pattern: "*.ts", path: directory, relative_paths: true };
      const exact = await findFilesTool.execute({ ...args, max_results: 2 });
      expect(exact.output.split("\n").sort()).toEqual([join("src", "one.ts"), join("src", "two.ts")]);
      const capped = (await findFilesTool.execute({ ...args, max_results: 1 })).output.split("\n");
      expect(capped).toHaveLength(2);
      expect(capped.at(-1)).toBe(backend === "native" ? "... 1 more file" : "... results truncated at 1 file");
    });

    it.each(excludedDirectories)("searches explicit %s roots and paths inside excluded ancestors", async (excluded) => {
      const direct = await file(`${excluded}/generated.ts`);
      const nested = await file(`${excluded}/inner/nested.ts`);
      for (const child of excludedDirectories) await file(`${excluded}/inner/${child}/skipped.ts`);
      await expectFiles(join(directory, excluded), [direct, nested]);
      await expectFiles(join(directory, excluded, "inner"), [nested]);
      await expectFiles(join(directory, excluded, "inner", "build"), [join(directory, excluded, "inner", "build", "skipped.ts")]);
    });

    // Backend mocks do not change the host filesystem's filename restrictions.
    it.each(["space root", "brackets[ab]", "star*", "question?", "back\\slash", "unicode-雪-é", "all [] * ? \\ 雪"].filter(
      (parent) => hostPlatform !== "win32" || !/[<>:"/\\|?*]/.test(parent),
    ))(
      "handles literal root metacharacters and unicode: %s", async (parent) => {
        const root = join(directory, parent, "build");
        const target = await file(`${parent}/build/visible.ts`);
        await file(`${parent}/build/build/skipped.ts`);
        await file(`${parent}/build/inner/coverage/skipped.ts`);
        await expectFiles(root, [target]);
      },
    );

    it("renders relative paths from absolute, relative, or omitted roots", async () => {
      const parent = "space 雪";
      const target = await file(parent + "/nested/a.ts");
      const expected = { output: join("nested", "a.ts"), isError: false };
      expect(await findFilesTool.execute({ pattern: "*.ts", path: join(directory, parent), relative_paths: true })).toEqual(expected);
      expect(await findFilesTool.execute({ pattern: "*.ts", path: join(directory, parent), relative_paths: false })).toEqual({
        output: target, isError: false,
      });
      process.chdir(directory);
      expect(await findFilesTool.execute({ pattern: "*.ts", path: parent, relative_paths: true })).toEqual(expected);
      expect(await findFilesTool.execute({ pattern: "*.ts", relative_paths: true })).toEqual({
        output: join(parent, "nested", "a.ts"), isError: false,
      });
    });

    it("returns a matching explicit file in absolute or relative mode", async () => {
      const path = await file("nested/space 雪.ts");
      expect(await findFilesTool.execute({ pattern: "*.ts", path })).toEqual({ output: path, isError: false });
      expect(await findFilesTool.execute({ pattern: "*.ts", path, relative_paths: false })).toEqual({ output: path, isError: false });
      expect(await findFilesTool.execute({ pattern: "*.ts", path, relative_paths: true })).toEqual({
        output: "space 雪.ts", isError: false,
      });
      expect(await findFilesTool.execute({ pattern: "*.py", path, relative_paths: true })).toEqual({
        output: "No files found.", isError: false,
      });
    });

    it("preserves glob, case and no-match behavior", async () => {
      const lower = await file("config-a.ts");
      const upper = await file("CONFIG-B.TS");
      await file("notes.txt");
      await expectFiles(directory, backend === "native" ? [lower] : [lower, upper], "config-?.ts");
      expect(await findFilesTool.execute({ pattern: "absent*", path: directory })).toEqual({ output: "No files found.", isError: false });
    });

    it("does not exclude ordinary files whose basenames are excluded directory names", async () => {
      const targets = await Promise.all(excludedDirectories.map((name) => file(`src/${name}`)));
      await expectFiles(directory, targets, "*");
    });
  });
}

describe.skipIf(!nativeAvailable)("find_files native pruning", () => {
  beforeEach(() => { vi.mocked(platform).mockReturnValue("darwin"); });

  it("uses directory basename pruning and actually prevents visiting excluded descendants", async () => {
    await file("src/visible.ts");
    for (const excluded of excludedDirectories) await file(`src/${excluded}/deep/noise.ts`);
    await findFilesTool.execute({ pattern: "*.ts", path: directory });
    const [command, args, options] = vi.mocked(execFile).mock.calls[0]!;
    expect(command).toBe("find");
    expect(options).toEqual({ maxBuffer: 200_000, timeout: 15_000 });
    const names = excludedDirectories.flatMap((name, i) => i === 0 ? ["-name", name] : ["-o", "-name", name]);
    expect(args).toEqual([
      resolve(directory), "(", "-type", "d", "!", "-path", resolve(directory), "(", ...names, ")", "-prune", ")",
      "-o", "(", "-type", "f", "-name", "*.ts", "-print", ")",
    ]);
    // Replace only the file branch with a visit probe: post-filtering results
    // would still expose excluded descendants to this real find invocation.
    const probe = [...(args as string[]).slice(0, -7), "-print"];
    const visited = execFileSync("find", probe, { encoding: "utf8" }).trimEnd().split("\n");
    expect(visited).toContain(join(directory, "src", "visible.ts"));
    for (const excluded of excludedDirectories) {
      expect(visited.some((path) => path.startsWith(join(directory, "src", excluded) + "/"))).toBe(false);
    }
  });

  it.each(excludedDirectories)("preserves explicit native files in excluded ancestors and named %s", async (excluded) => {
    const target = await file(`${excluded}/inner/single.ts`);
    await expectFiles(target, [target]);
    await expectFiles(target, ["No files found."], "*.py");
    const named = await file(`files/${excluded}`);
    await expectFiles(named, [named], "*");
  });
});

it.each([null, 0, -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1])("rejects invalid max_results %s before invoking find", async (max_results) => {
  vi.mocked(platform).mockReturnValue("darwin");
  expect(await findFilesTool.execute({ pattern: "*", path: directory, max_results })).toEqual({
    output: "max_results must be a positive safe integer",
    isError: true,
  });
  expect(execFile).not.toHaveBeenCalled();
});

describe("find_files native output and fallback policy", () => {
  beforeEach(() => { vi.mocked(platform).mockReturnValue("linux"); });
  function response(error: Error | null, stdout: string, stderr = "") {
    vi.mocked(execFile).mockImplementationOnce(((_command: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      callback(error, stdout, stderr);
    }) as typeof execFile);
  }
  it("preserves native ordering and truncation", async () => {
    const paths = Array.from({ length: 203 }, (_, i) => join(directory, `${203 - i}.ts`));
    response(null, paths.join("\n") + "\n");
    expect(await findFilesTool.execute({ pattern: "*", path: directory })).toEqual({ output: paths.slice(0, 200).join("\n") + "\n... 3 more files", isError: false });
  });
  it("succeeds when native find fills its buffer after the requested limit", async () => {
    const first = join(directory, "one.ts");
    const error = Object.assign(new Error("maxBuffer exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    response(error, (first + "\n").repeat(Math.floor(200_000 / (first.length + 1))) + "partial");
    expect(await findFilesTool.execute({ pattern: "*", path: directory, max_results: 1 }))
      .toEqual({ output: first + "\n... results truncated", isError: false });
  });

  it("labels partial native output when a configured limit is not reached", async () => {
    const first = join(directory, "one.ts");
    response(new Error("maxBuffer exceeded"), first + "\n");
    expect(await findFilesTool.execute({ pattern: "*", path: directory, max_results: 1000 })).toEqual({
      output: first + "\nSearch incomplete: maxBuffer exceeded",
      isError: true,
    });
  });

  it("falls back when native find is absent", async () => {
    const target = await file("src/visible.ts");
    await file("coverage/noise.ts");
    response(Object.assign(new Error("not found"), { code: "ENOENT" }), "");
    await expectFiles(directory, [target]);
    expect(execFile).toHaveBeenCalledTimes(1);
  });
  it("keeps native errors without falling back, and keeps partial output", async () => {
    await file("visible.ts");
    response(new Error("failed"), "", "permission denied");
    expect(await findFilesTool.execute({ pattern: "*", path: directory })).toEqual({ output: "permission denied", isError: true });
    response(new Error("failed"), "/partial.ts\n", "permission denied");
    expect(await findFilesTool.execute({ pattern: "*", path: directory })).toEqual({ output: "/partial.ts", isError: false });
  });
  it("retains fallback detection for non-Unix find", async () => {
    const target = await file("visible.ts");
    response(new Error("failed"), "", "Parameter format not correct");
    await expectFiles(directory, [target]);
  });
});

it("rejects a non-boolean relative_paths before selecting a backend", async () => {
  vi.mocked(platform).mockClear();
  expect(await findFilesTool.execute({ pattern: "*.ts", relative_paths: "true" })).toEqual({
    output: "relative_paths must be a boolean", isError: true,
  });
  expect(platform).not.toHaveBeenCalled();
});

it.each([null, "true", 1, {}])("rejects non-boolean ignore_case %s before selecting a backend", async (ignore_case) => {
  vi.mocked(platform).mockClear();
  expect(await findFilesTool.execute({ pattern: "*.ts", path: directory, ignore_case })).toEqual({
    output: "ignore_case must be a boolean",
    isError: true,
  });
  expect(platform).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
});

for (const backend of ["native", "fallback"] as const) {
  describe.skipIf(backend === "native" && !nativeAvailable)(`find_files ignore_case (${backend})`, () => {
    beforeEach(() => {
      vi.mocked(platform).mockReturnValue(backend === "native" ? "darwin" : "win32");
    });

    it("matches case-insensitively when ignore_case is true and case-sensitively when false, including direct file roots", async () => {
      const lower = await file("src/lower.ts");
      const upper = await file("src/UPPER.TS");

      const insensitive = await findFilesTool.execute({ pattern: "*.ts", path: directory, ignore_case: true });
      expect(insensitive.isError).toBe(false);
      expect(insensitive.output.split("\n").sort()).toEqual([upper, lower].sort());

      const sensitive = await findFilesTool.execute({ pattern: "*.ts", path: directory, ignore_case: false });
      expect(sensitive.isError).toBe(false);
      expect(sensitive.output).toBe(lower);

      // Direct file root
      expect(await findFilesTool.execute({ pattern: "*.ts", path: upper, ignore_case: true })).toEqual({
        output: upper,
        isError: false,
      });
      expect(await findFilesTool.execute({ pattern: "*.ts", path: upper, ignore_case: false })).toEqual({
        output: "No files found.",
        isError: false,
      });
    });

    it("retains default case behavior when ignore_case is omitted", async () => {
      const lower = await file("src/lower.ts");
      const upper = await file("src/UPPER.TS");
      const omitted = await findFilesTool.execute({ pattern: "*.ts", path: directory });
      expect(omitted.isError).toBe(false);
      expect(omitted.output.split("\n").sort()).toEqual(
        backend === "native" ? [lower] : [upper, lower].sort(),
      );
    });

    it("matches non-ASCII case-insensitively when ignore_case is true even under LC_ALL=C", async () => {
      const upperUnicode = await file("src/É.md");
      const prevLcAll = process.env.LC_ALL;
      process.env.LC_ALL = "C";
      try {
        const dirResult = await findFilesTool.execute({
          pattern: "é.md",
          path: directory,
          ignore_case: true,
        });
        expect(dirResult).toEqual({ output: upperUnicode, isError: false });

        const directResult = await findFilesTool.execute({
          pattern: "é.md",
          path: upperUnicode,
          ignore_case: true,
        });
        expect(directResult).toEqual({ output: upperUnicode, isError: false });
      } finally {
        if (prevLcAll === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = prevLcAll;
      }
    });

    it("gives an ASCII pattern the same result on both backends for a non-ASCII filename, including a direct file root", async () => {
      // U+212A KELVIN SIGN: native `find -iname` folds it to "k" under a UTF-8 locale, the
      // shared matcher does not. (Only this file is created: case-insensitive volumes such
      // as default APFS treat "K.js" as the same name.)
      const kelvin = await file("src/\u212A.js");
      const prevLcAll = process.env.LC_ALL;
      process.env.LC_ALL = "en_US.UTF-8";
      try {
        for (const ignore_case of [true, false]) {
          expect(await findFilesTool.execute({ pattern: "k.js", path: directory, ignore_case }))
            .toEqual({ output: "No files found.", isError: false });
          expect(await findFilesTool.execute({ pattern: "k.js", path: kelvin, ignore_case }))
            .toEqual({ output: "No files found.", isError: false });
        }
        // The file is still found by its own name, so the misses above are about case folding.
        expect(await findFilesTool.execute({ pattern: "\u212A.js", path: directory, ignore_case: true }))
          .toEqual({ output: kelvin, isError: false });
      } finally {
        if (prevLcAll === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = prevLcAll;
      }
    });

    it("uses the shared matcher instead of native find whenever ignore_case is given", async () => {
      await file("src/a.ts");
      for (const ignore_case of [true, false]) {
        await findFilesTool.execute({ pattern: "*.ts", path: directory, ignore_case });
      }
      expect(execFile).not.toHaveBeenCalled();
    });
  });
}

describe("C02/F08 Lean smaller first pages in find_files", () => {
  const leanCtx: ToolContext = { optimizationPolicy: { version: 1, mode: "lean", source: "session" } };
  const unsetCtx: ToolContext = { optimizationPolicy: { version: 1, source: "unset" } };
  const searchDisabledCtx: ToolContext = {
    optimizationPolicy: { ...leanCtx.optimizationPolicy!, disabledLeanFeatures: ["search"] },
  };
  const leanHint = "(results incomplete; narrow path/pattern or increase max_results before concluding absence)";

  for (const backend of ["native", "fallback"] as const) {
    describe.skipIf(backend === "native" && !nativeAvailable)(`backend: ${backend}`, () => {
      beforeEach(() => {
        vi.mocked(platform).mockReturnValue(backend === "native" ? "darwin" : "win32");
      });

      it("caps broad directory searches at 50 paths in Lean with an incomplete notice and keeps exact-50 clean", async () => {
        for (let i = 0; i < 50; i++) await file(`src/f-${String(i).padStart(2, "0")}.ts`);
        const exact = await findFilesTool.execute({ pattern: "*.ts", path: directory }, leanCtx);
        expect(exact.isError).toBe(false);
        expect(exact.output.split("\n")).toHaveLength(50);
        expect(exact.output).not.toContain("truncated");
        expect(exact.output).not.toContain("incomplete");

        for (let i = 50; i < 53; i++) await file(`src/f-${String(i).padStart(2, "0")}.ts`);
        const capped = await findFilesTool.execute({ pattern: "*.ts", path: directory }, leanCtx);
        expect(capped.isError).toBe(false);
        const lines = capped.output.split("\n");
        expect(lines).toHaveLength(51);
        expect(lines.at(-1)).toBe(
          backend === "native"
            ? `... 3 more files ${leanHint}`
            : `... results truncated at 50 files ${leanHint}`,
        );
      });

      it("honors explicit max_results and preserves baseline with search disabled or outside Lean", async () => {
        for (let i = 0; i < 53; i++) await file(`src/f-${String(i).padStart(2, "0")}.ts`);

        for (const ctx of [undefined, unsetCtx, searchDisabledCtx]) {
          const res = await findFilesTool.execute({ pattern: "*.ts", path: directory }, ctx);
          expect(res.isError).toBe(false);
          expect(res.output.split("\n")).toHaveLength(53);
          expect(res.output).not.toContain("truncated");
          expect(res.output).not.toContain("more files");
        }

        const explicitHigh = await findFilesTool.execute({ pattern: "*.ts", path: directory, max_results: 53 }, leanCtx);
        expect(explicitHigh.isError).toBe(false);
        expect(explicitHigh.output.split("\n")).toHaveLength(53);
        expect(explicitHigh.output).not.toContain("truncated");
        expect(explicitHigh.output).not.toContain("incomplete");

        const explicitLow = await findFilesTool.execute({ pattern: "*.ts", path: directory, max_results: 10 }, leanCtx);
        expect(explicitLow.isError).toBe(false);
        const lines = explicitLow.output.split("\n");
        expect(lines).toHaveLength(11);
        expect(lines.at(-1)).toBe(backend === "native" ? "... 43 more files" : "... results truncated at 10 files");
      });
    });
  }

  it("keeps native errors visible and handles native maxBuffer overflow in Lean", async () => {
    vi.mocked(platform).mockReturnValue("linux");
    const response = (error: Error | null, stdout: string, stderr = "") => {
      vi.mocked(execFile).mockImplementationOnce(((_command: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        callback(error, stdout, stderr);
      }) as typeof execFile);
    };

    response(new Error("failed"), "", "permission denied");
    expect(await findFilesTool.execute({ pattern: "*", path: directory }, leanCtx)).toEqual({
      output: "permission denied",
      isError: true,
    });

    const partial = join(directory, "partial.ts");
    response(new Error("failed"), `${partial}\n`, "permission denied");
    expect(await findFilesTool.execute({ pattern: "*", path: directory }, leanCtx)).toEqual({
      output: `${partial}\nSearch incomplete: permission denied`,
      isError: true,
    });

    const maxBufErr = Object.assign(new Error("maxBuffer exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    response(maxBufErr, `${partial}\ntruncated-path`, "maxBuffer exceeded");
    expect(await findFilesTool.execute({ pattern: "*", path: directory }, leanCtx)).toEqual({
      output: `${partial}\nSearch incomplete: maxBuffer exceeded`,
      isError: true,
    });

    const paths = Array.from({ length: 55 }, (_, i) => join(directory, `${i}.ts`));
    response(maxBufErr, paths.join("\n") + "\npartial", "maxBuffer exceeded");
    const overflow = await findFilesTool.execute({ pattern: "*", path: directory }, leanCtx);
    expect(overflow.isError).toBe(false);
    const lines = overflow.output.split("\n");
    expect(lines).toHaveLength(51);
    expect(lines.at(-1)).toBe(`... results truncated ${leanHint}`);

    // Unset mode preserve existing partial-stdout behavior when max_results is omitted
    for (const ctx of [undefined, unsetCtx]) {
      response(new Error("failed"), `${partial}\n`, "permission denied");
      expect(await findFilesTool.execute({ pattern: "*", path: directory }, ctx)).toEqual({
        output: partial,
        isError: false,
      });
    }
  });
});

describe("find_files with a path or a list in the pattern", () => {
  const files = ["app.ts", "src/app.ts", "src/view.tsx", "src/lib/deep/util.ts", "src/lib/README.md", "app/[id]/page.tsx", "node_modules/pkg/index.ts"];
  const find = async (input: Record<string, unknown>) => {
    const result = await findFilesTool.execute({ path: directory, relative_paths: true, ...input });
    expect(result.isError).toBe(false);
    return result.output.split("\n").map((path) => path.replaceAll("\\", "/")).sort();
  };
  beforeEach(async () => { for (const name of files) await file(name); });

  it.each([
    ["**/*.ts", ["app.ts", "src/app.ts", "src/lib/deep/util.ts"]],
    ["src/**/*.ts", ["src/app.ts", "src/lib/deep/util.ts"]],
    ["src/*.ts", ["src/app.ts"]],
    ["./src/*.ts", ["src/app.ts"]],
    [".//src//*.ts", ["src/app.ts"]],
    ["src/app.ts", ["src/app.ts"]],
    ["src/**", ["src/app.ts", "src/lib/README.md", "src/lib/deep/util.ts", "src/view.tsx"]],
    ["**/lib/**/*.ts", ["src/lib/deep/util.ts"]],
    ["src/?pp.ts", ["src/app.ts"]],
    ["app/[id]/*.tsx", ["app/[id]/page.tsx"]],
    ["src/**/*.{tsx,md}", ["src/lib/README.md", "src/view.tsx"]],
    ["*.{tsx,md}", ["app/[id]/page.tsx", "src/lib/README.md", "src/view.tsx"]],
    ["{app,util}.ts", ["app.ts", "src/app.ts", "src/lib/deep/util.ts"]],
    ["lib/*.md", ["No files found."]],
    ["src/*/util.ts", ["No files found."]],
    ["**/pkg/*.ts", ["No files found."]],
  ])("finds %s", async (pattern, expected) => {
    expect(await find({ pattern })).toEqual(expected);
    expect(await find({ pattern, ignore_case: true })).toEqual(expected);
  });

  it.skipIf(hostPlatform === "win32")("keeps the Unix default for letter case", async () => {
    expect(await find({ pattern: "src/**/readme.md" })).toEqual(["No files found."]);
    expect(await find({ pattern: "src/**/readme.md", ignore_case: true })).toEqual(["src/lib/README.md"]);
  });

  it("accepts backslashes and ignores letter case on Windows", async () => {
    vi.mocked(platform).mockReturnValue("win32");
    expect(await find({ pattern: "SRC\\**\\*.TS" })).toEqual(["src/app.ts", "src/lib/deep/util.ts"]);
  });

  it("matches a file given as the path, and caps the results", async () => {
    expect(await find({ pattern: "**/*.ts", path: join(directory, "app.ts") })).toEqual(["app.ts"]);
    expect((await findFilesTool.execute({ pattern: "**/*.ts", path: directory, max_results: 1 })).output)
      .toMatch(/\n\.\.\. results truncated at 1 file$/);
  });

  it("reports a search directory that does not exist", async () => {
    const result = await findFilesTool.execute({ pattern: "**/*.ts", path: join(directory, "missing") });
    expect(result).toEqual({ output: expect.stringContaining("ENOENT"), isError: true });
  });
});
