import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRegistry } from "../commands/registry.js";
import { scheduleCommand } from "../commands/schedule.js";
import { loadScheduledTasks } from "../config/scheduler.js";
import { createResourceAdapter } from "../resources/adapters.js";
import type { CommandContext } from "../commands/types.js";

const storage = vi.hoisted(() => ({ directory: "" }));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/config.js")>(),
  getAgavDir: () => storage.directory,
  withConfigLock: async <T>(fn: () => Promise<T>) => fn(),
}));

const context = {} as CommandContext;
beforeEach(async () => { storage.directory = await mkdtemp(join(tmpdir(), "agav-schedule-add-")); });
afterEach(async () => { await rm(storage.directory, { recursive: true, force: true }); });

it.each(["direct", "dispatch"])("preserves multiline prompt formatting through %s and storage", async (route) => {
  const prompt = 'Run these steps:\n  first  item\n\tprint("a  b")\n\nDone.';
  const args = `add "0 9 * * *" ${prompt}`;
  if (route === "direct") await scheduleCommand.execute(args, context);
  else await new CommandRegistry().execute(`/schedule ${args}`, context);
  const saved = JSON.parse(await readFile(join(storage.directory, "scheduled-tasks.json"), "utf8"));
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ cron: "0 9 * * *", prompt, name: 'Run these steps: first item print("a b")' });
  expect((await loadScheduledTasks())[0]?.prompt).toBe(prompt);
  const listed = await scheduleCommand.execute("list", context);
  expect(listed.type).toBe("message");
  if (listed.type === "message") {
    const lines = listed.text.split("\n");
    expect(lines[1]).toContain(`${saved[0].id}  [ON]`);
    expect(lines[1]!.endsWith(saved[0].name)).toBe(true);
    expect(lines[2]!.trimStart()).toBe("Prompt: Run these steps:");
    expect(listed.text).toContain(`Prompt: ${prompt}`);
  }
  expect(saved[0].name).not.toMatch(/[\r\n\t]/);
});

it("uses a single-line name when creating a schedule through the manager", async () => {
  const prompt = "Run checks:\n    npm  test\n\tnpm run lint";
  const adapter = createResourceAdapter("schedule");
  await adapter.create!({ cron: "0 9 * * 1-5", prompt });
  const [task] = await loadScheduledTasks();
  expect(task).toMatchObject({ prompt, name: "Run checks: npm test npm run lint" });
  expect((await adapter.list())[0]?.title).toBe(task!.name);
});

it.each([
  'add "0 9 * * *"',
  'add "0 9 * * *" \t\n ',
  'add 0 9 * * * run checks',
  'add "" run checks',
  'add "99 9 * * *" run checks',
  'add "0 9 * *" run checks',
])("rejects an invalid add without saving a task: %j", async (args) => {
  const result = await new CommandRegistry().execute(`/schedule ${args}`, context);
  expect(result).toMatchObject({ type: "message", text: expect.stringMatching(/Usage:|Invalid cron|empty/) });
  expect(await loadScheduledTasks()).toEqual([]);
  await expect(readFile(join(storage.directory, "scheduled-tasks.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps single-line adds and update prompt whitespace unchanged", async () => {
  const registry = new CommandRegistry();
  await registry.execute('/schedule ADD "0 9 * * *" run checks', context);
  const [task] = await loadScheduledTasks();
  expect(task?.prompt).toBe("run checks");
  const prompt = " first  line\n\tsecond  ";
  await registry.execute(`/schedule UPDATE ${task!.id} --prompt ${prompt}`, context);
  expect((await loadScheduledTasks())[0]).toMatchObject({ id: task!.id, cron: "0 9 * * *", prompt });
});
