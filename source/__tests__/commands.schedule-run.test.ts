import { beforeEach, expect, it, vi } from "vitest";
import { scheduleCommand } from "../commands/schedule.js";
import { getScheduledTask, markTaskRun } from "../config/scheduler.js";
import type { CommandContext } from "../commands/types.js";

vi.mock("../commands/resource-manager.js", () => ({ openResourceManager: vi.fn() }));
vi.mock("../config/scheduler.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config/scheduler.js")>(),
  getScheduledTask: vi.fn(),
  markTaskRun: vi.fn(),
}));

const task = { id: "abcd1234", name: "check", prompt: "run checks", cron: "0 9 * * *", enabled: false, createdAt: "2026-01-01T00:00:00.000Z" };
const submit = vi.fn();
const context = { submit } as unknown as CommandContext;

beforeEach(() => {
  vi.mocked(getScheduledTask).mockReset().mockResolvedValue(task);
  vi.mocked(markTaskRun).mockReset().mockResolvedValue(undefined);
  submit.mockReset().mockResolvedValue(true);
});

it("submits the task prompt once through the scheduler path and records the run after acceptance", async () => {
  const result = await scheduleCommand.execute("run abcd1234", context);
  expect(submit).toHaveBeenCalledWith("run checks", undefined, undefined, undefined, {
    source: "schedule",
    detail: "check · manual run",
  });
  expect(markTaskRun).toHaveBeenCalledWith("abcd1234");
  expect(result).toMatchObject({ type: "message", text: expect.stringMatching(/^Started task abcd1234/) });
});

it("does not record a run when the submission is rejected", async () => {
  submit.mockResolvedValue(false);
  const result = await scheduleCommand.execute("run abcd1234", context);
  expect(markTaskRun).not.toHaveBeenCalled();
  expect(result).toMatchObject({ text: expect.stringMatching(/not started/) });
});

it("reports the started task even when recording the run fails after acceptance", async () => {
  vi.mocked(markTaskRun).mockRejectedValue(new Error("config lock timeout"));
  const result = await scheduleCommand.execute("run abcd1234", context);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(result).toEqual({
    type: "message",
    text: "Started task abcd1234 once: run checks\n(Could not record the run: config lock timeout)",
  });
});

it("returns usage for a missing ID and not-found for an unknown ID without submitting", async () => {
  expect(await scheduleCommand.execute("run", context)).toMatchObject({ text: expect.stringMatching(/^Usage: \/schedule run <id>/) });
  vi.mocked(getScheduledTask).mockResolvedValue(undefined);
  expect(await scheduleCommand.execute("run nope", context)).toEqual({ type: "message", text: "Task nope not found." });
  expect(submit).not.toHaveBeenCalled();
  expect(markTaskRun).not.toHaveBeenCalled();
});
