import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let agavDir = "";
vi.mock("../config/config.js", () => ({
  getAgavDir: () => agavDir,
}));

import type { CommandContext } from "../commands/types.js";
import { runSkillsCommand } from "../cli/skills-cli.js";
import { BUNDLED_SKILL_FILES } from "../skills/bundled-manifest.js";
import { skillsCommand } from "../skills/commands.js";

function captureConsole() {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...a) => { out.push(a.join(" ")); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...a) => { err.push(a.join(" ")); });
  return {
    out: () => out.join("\n"),
    err: () => err.join("\n"),
    restore: () => { logSpy.mockRestore(); errSpy.mockRestore(); },
  };
}

describe("cli/skills-cli", () => {
  const target = Object.keys(BUNDLED_SKILL_FILES)[0]!;

  beforeEach(async () => {
    agavDir = await mkdtemp(join(tmpdir(), "agav-home-"));
    await mkdir(join(agavDir, "skills"), { recursive: true });
    vi.spyOn(process, "cwd").mockReturnValue(await mkdtemp(join(tmpdir(), "agav-proj-")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("list shows bundled skills as disabled by default", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("list", []);
    const output = cap.out();
    cap.restore();

    expect(code).toBe(0);
    expect(output).toContain("Bundled:");
    expect(output).toContain(target);
    // Bundled skills are opt-in: off until explicitly enabled.
    const line = output.split("\n").find((l) => l.includes(target));
    expect(line).toBeDefined();
    expect(line).toContain("[disabled]");
  });

  it("enable writes a registry entry and list marks it enabled", async () => {
    const c1 = captureConsole();
    const code = await runSkillsCommand("enable", [target]);
    const enableOut = c1.out();
    c1.restore();

    expect(code).toBe(0);
    expect(enableOut).toContain(`Enabled skill:`);

    const registry = JSON.parse(await readFile(join(agavDir, "skills", "registry.json"), "utf-8"));
    expect(registry.skills[target]).toEqual({ slug: target, enabled: true });

    const c2 = captureConsole();
    await runSkillsCommand("list", []);
    const listOut = c2.out();
    c2.restore();

    // Once opted in, the skill's line carries the [enabled] marker.
    const line = listOut.split("\n").find((l) => l.includes(target));
    expect(line).toBeDefined();
    expect(line).toContain("[enabled]");
  });

  it("disable writes a registry entry marking the skill off", async () => {
    const c1 = captureConsole();
    const code = await runSkillsCommand("disable", [target]);
    const disableOut = c1.out();
    c1.restore();

    expect(code).toBe(0);
    expect(disableOut).toContain(`Disabled skill:`);

    const registry = JSON.parse(await readFile(join(agavDir, "skills", "registry.json"), "utf-8"));
    expect(registry.skills[target]).toEqual({ slug: target, enabled: false });

    const c2 = captureConsole();
    await runSkillsCommand("list", []);
    const listOut = c2.out();
    c2.restore();

    const line = listOut.split("\n").find((l) => l.includes(target));
    expect(line).toBeDefined();
    expect(line).toContain("[disabled]");
  });

  it("disable then enable flips the skill back on", async () => {
    await runSkillsCommand("enable", [target]);
    await runSkillsCommand("disable", [target]);

    const cap = captureConsole();
    const code = await runSkillsCommand("enable", [target]);
    const out = cap.out();
    cap.restore();

    expect(code).toBe(0);
    expect(out).toContain("Enabled skill:");

    const registry = JSON.parse(await readFile(join(agavDir, "skills", "registry.json"), "utf-8"));
    expect(registry.skills[target].enabled).toBe(true);
  });

  it("disable errors on an unknown skill", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("disable", ["definitely-not-a-real-skill"]);
    const err = cap.err();
    cap.restore();

    expect(code).toBe(1);
    expect(err).toContain("not found");
  });

  it("disable without a name prints usage and fails", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("disable", []);
    const err = cap.err();
    cap.restore();

    expect(code).toBe(1);
    expect(err).toContain("Usage: agav skills disable <name>");
  });

  it("remove on a bundled skill errors and suggests disable instead", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("remove", [target]);
    const err = cap.err();
    cap.restore();

    expect(code).toBe(1);
    expect(err).toContain("bundled skill and can't be removed");
    expect(err).toContain(`agav skills disable ${target}`);
  });

  it("info prints the /skills info text for a disabled skill and leaves it disabled", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("info", [target]);
    const output = cap.out();
    cap.restore();

    expect(code).toBe(0);
    expect(output).toContain("Status: disabled");
    const slash = await skillsCommand.execute(`info ${target}`, {} as CommandContext);
    expect(slash.type === "message" && slash.text).toBe(output.trim());
    // A read-only command: no registry entry is written for the skill.
    await expect(readFile(join(agavDir, "skills", "registry.json"), "utf-8")).rejects.toThrow();
  });

  it("info errors on an unknown skill", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("info", ["definitely-not-a-real-skill"]);
    const err = cap.err();
    cap.restore();

    expect(code).toBe(1);
    expect(err).toContain(`Skill "definitely-not-a-real-skill" not found.`);
  });

  it("info without a name prints usage and fails", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("info", []);
    const err = cap.err();
    cap.restore();

    expect(code).toBe(1);
    expect(err).toContain("Usage: agav skills info <name>");
  });

  it("unknown command fails with guidance", async () => {
    const cap = captureConsole();
    const code = await runSkillsCommand("frobnicate", []);
    const err = cap.err();
    cap.restore();

    expect(code).toBe(1);
    expect(err).toContain("Unknown command");
  });

  describe("list --origin", () => {
    async function addSkill(root: string, name: string) {
      const dir = join(root, name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Does ${name} things\n---\n\nBody.\n`);
    }

    async function listWith(args: string[]) {
      const cap = captureConsole();
      const code = await runSkillsCommand("list", args);
      const result = { code, out: cap.out(), err: cap.err() };
      cap.restore();
      return result;
    }

    beforeEach(async () => {
      await addSkill(join(agavDir, "skills"), "my-global");
      await addSkill(join(process.cwd(), ".agav", "skills"), "my-project");
    });

    it("shows only the selected origin, with enabled and disabled entries", async () => {
      const project = await listWith(["--origin", "project"]);
      expect(project.code).toBe(0);
      expect(project.out).toContain("Project:");
      expect(project.out).toContain("my-project [enabled]");
      expect(project.out).not.toContain("Global:");
      expect(project.out).not.toContain("Bundled:");

      const bundled = await listWith(["--origin=bundled"]);
      expect(bundled.code).toBe(0);
      expect(bundled.out).toContain("Bundled:");
      expect(bundled.out).toContain("[disabled]");
      expect(bundled.out).not.toContain("my-global");
      expect(bundled.out).not.toContain("my-project");

      const global = await listWith(["--origin", "global"]);
      expect(global.out).toContain("my-global [enabled]");
      expect(global.out).not.toContain("my-project");
    });

    it("keeps the unfiltered listing without the option", async () => {
      const all = await listWith([]);
      expect(all.out).toContain("Bundled:");
      expect(all.out).toContain("Global:");
      expect(all.out).toContain("Project:");
    });

    it("gives an empty state for an origin with no entries", async () => {
      await rm(join(process.cwd(), ".agav"), { recursive: true, force: true });
      const result = await listWith(["--origin", "project"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("No project skills installed.");
      expect(result.out).not.toContain("my-global");
    });

    it.each([[["--origin"]], [["--origin", "team"]], [["--origin=Project"]], [["--origin", "global", "--origin", "project"]]])(
      "fails with a nonzero exit for %j",
      async (args) => {
        const result = await listWith(args);
        expect(result.code).toBe(1);
        expect(result.err).toContain("--origin requires one of: bundled, global, project");
        expect(result.out).toBe("");
      },
    );

    it("still rejects other options and stray arguments", async () => {
      expect((await listWith(["--bogus"])).code).toBe(1);
      expect((await listWith(["--origin", "project", "extra"])).code).toBe(1);
    });

    describe("--json", () => {
      it("prints one array of slug, origin and enabled", async () => {
        const result = await listWith(["--json"]);
        expect(result.code).toBe(0);
        const rows = JSON.parse(result.out) as Array<Record<string, unknown>>;
        expect(Array.isArray(rows)).toBe(true);
        for (const row of rows) {
          expect(Object.keys(row).sort()).toEqual(["enabled", "origin", "slug"]);
        }
        expect(rows).toContainEqual({ slug: "my-global", origin: "global", enabled: true });
        expect(rows).toContainEqual({ slug: "my-project", origin: "project", enabled: true });
        expect(rows).toContainEqual({ slug: target, origin: "bundled", enabled: false });
      });

      it("composes with --origin in either order", async () => {
        const first = await listWith(["--json", "--origin", "project"]);
        expect(JSON.parse(first.out)).toEqual([{ slug: "my-project", origin: "project", enabled: true }]);
        const second = await listWith(["--origin=global", "--json"]);
        expect(JSON.parse(second.out)).toEqual([{ slug: "my-global", origin: "global", enabled: true }]);
        const bundled = await listWith(["--json", "--origin", "bundled"]);
        const rows = JSON.parse(bundled.out) as Array<{ origin: string }>;
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => r.origin === "bundled")).toBe(true);
      });

      it("reports enabled state changes", async () => {
        await runSkillsCommand("disable", ["my-global"]);
        const result = await listWith(["--json", "--origin", "global"]);
        expect(JSON.parse(result.out)).toEqual([{ slug: "my-global", origin: "global", enabled: false }]);
      });

      it("prints [] when the selected origin is empty", async () => {
        await rm(join(process.cwd(), ".agav"), { recursive: true, force: true });
        const result = await listWith(["--json", "--origin", "project"]);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.out)).toEqual([]);
        expect(result.out).not.toContain("No project skills");
      });

      it("keeps text output unchanged without --json", async () => {
        const text = await listWith(["--origin", "project"]);
        expect(text.out).toContain("Installed skills (project):");
        expect(text.out).toContain("  • my-project [enabled]");
        expect(text.out).toContain("Does my-project things");
        expect(() => JSON.parse(text.out)).toThrow();
      });

      it("does not include descriptions or skill contents", async () => {
        const result = await listWith(["--json"]);
        expect(result.out).not.toContain("Does my-project things");
        expect(result.out).not.toContain("Body.");
      });

      it("still rejects an invalid origin with a nonzero exit and no stdout", async () => {
        const result = await listWith(["--json", "--origin", "team"]);
        expect(result.code).toBe(1);
        expect(result.out).toBe("");
      });

      it("is only accepted by list", async () => {
        const cap = captureConsole();
        const code = await runSkillsCommand("info", ["--json"]);
        cap.restore();
        expect(code).toBe(1);
      });
    });
  });
});
