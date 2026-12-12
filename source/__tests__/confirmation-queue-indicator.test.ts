import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { createElement as h } from "react";
import { render } from "../ink/index.js";
import { ConfirmationQueue } from "../agent/confirmation-queue.js";
import ToolConfirm from "../components/tool-confirm.js";
import { DEFAULT_KEYBINDINGS } from "../config/keybindings.js";

describe("ConfirmationQueue pendingCount tracking", () => {
  it("tracks count across enqueue, resolve, withdraw, rejectBySubagentId, and clear", async () => {
    const queue = new ConfirmationQueue();
    const activeChanges: (string | null)[] = [];
    const counts: number[] = [];

    queue.bind(
      (item) => activeChanges.push(item ? item.toolName : null),
      (count) => counts.push(count),
    );

    const abort2 = new AbortController();
    const p1 = queue.enqueue({ toolName: "edit_file", input: { path: "a.ts" } });
    const p2 = queue.enqueue({ toolName: "write_file", input: { path: "b.ts" } }, abort2.signal);
    const p3 = queue.enqueue({ toolName: "run_command", input: { command: "ls" }, subagentId: "sub-1" });
    const p4 = queue.enqueue({ toolName: "edit_file", input: { path: "c.ts" } });

    expect(queue.pendingCount).toBe(4);
    expect(activeChanges).toEqual(["edit_file"]);
    expect(counts).toEqual([1, 2, 3, 4]);

    // Withdrawing a queued item decrements count without changing the active item.
    abort2.abort();
    await expect(p2).resolves.toBe("no");
    expect(queue.pendingCount).toBe(3);
    expect(activeChanges).toEqual(["edit_file"]);
    expect(counts.at(-1)).toBe(3);

    // Rejecting a subagent's queued item decrements count without changing the active item.
    queue.rejectBySubagentId("sub-1");
    await expect(p3).resolves.toBe("no");
    expect(queue.pendingCount).toBe(2);
    expect(activeChanges).toEqual(["edit_file"]);
    expect(counts.at(-1)).toBe(2);

    // Answering the active item advances to the next and decrements count.
    queue.resolve("yes");
    await expect(p1).resolves.toBe("yes");
    expect(queue.pendingCount).toBe(1);
    expect(activeChanges).toEqual(["edit_file", "edit_file"]);
    expect(counts.at(-1)).toBe(1);

    // Clearing drops count to 0.
    queue.clear();
    await expect(p4).resolves.toBe("no");
    expect(queue.pendingCount).toBe(0);
    expect(activeChanges).toEqual(["edit_file", "edit_file", null]);
    expect(counts.at(-1)).toBe(0);
  });

  it("updates count when auto-accept drains queued items", async () => {
    const queue = new ConfirmationQueue();
    const counts: number[] = [];
    queue.bind(() => {}, (count) => counts.push(count));

    const p1 = queue.enqueue({ toolName: "edit_file", input: {} });
    const p2 = queue.enqueue({ toolName: "write_file", input: {} });
    const p3 = queue.enqueue({ toolName: "edit_file", input: {}, explicitApprovalOnly: true });

    expect(queue.pendingCount).toBe(3);

    queue.resolve("always");
    await expect(p1).resolves.toBe("always");
    await expect(p2).resolves.toBe("always");
    // Explicit-approval-only item remains active.
    expect(queue.pendingCount).toBe(1);
    expect(counts.at(-1)).toBe(1);

    queue.resolve("yes");
    await expect(p3).resolves.toBe("yes");
    expect(queue.pendingCount).toBe(0);
    expect(counts.at(-1)).toBe(0);
  });
});

describe("ToolConfirm queue indicator", () => {
  type FakeStdout = NodeJS.WriteStream & { chunks: string[] };
  const makeStdout = (): FakeStdout => {
    const emitter = new EventEmitter() as unknown as FakeStdout;
    emitter.chunks = [];
    emitter.isTTY = true;
    emitter.columns = 120;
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
  const stripAnsi = (s: string) => s.replace(/\x1b\[\??[0-9;]*[a-zA-Z]/g, "");

  async function renderConfirm(props: { toolName: string; input: Record<string, unknown>; queueTotal?: number; queuePosition?: number }): Promise<string> {
    const stdout = makeStdout();
    const instance = render(h(ToolConfirm, {
      ...props,
      onConfirm: () => {},
      keybindings: DEFAULT_KEYBINDINGS,
    }), { stdout, stdin: makeStdin(), patchConsole: false, exitOnCtrlC: false });
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      await instance.waitUntilRenderFlush();
    }
    instance.unmount();
    return stripAnsi(stdout.chunks.join(""));
  }

  it("shows (1 of 4) in the header when multiple confirmations are waiting", async () => {
    const frame = await renderConfirm({ toolName: "edit_file", input: { path: "foo.ts" }, queueTotal: 4 });
    expect(frame).toContain("Allow Edit File? (1 of 4)");
  });

  it("omits the queue indicator when only one confirmation is pending", async () => {
    const frameSingle = await renderConfirm({ toolName: "edit_file", input: { path: "foo.ts" }, queueTotal: 1 });
    expect(frameSingle).toContain("Allow Edit File?");
    expect(frameSingle).not.toContain("(1 of 1)");

    const frameDefault = await renderConfirm({ toolName: "edit_file", input: { path: "foo.ts" } });
    expect(frameDefault).toContain("Allow Edit File?");
    expect(frameDefault).not.toContain(" of ");
  });

  it("shows the queue indicator on background confirmation headers", async () => {
    const frame = await renderConfirm({
      toolName: "run_background_job",
      input: { action: "start", spec: { command: "npm test", cwd: "/tmp" } },
      queueTotal: 3,
    });
    expect(frame).toContain("? (1 of 3)");
  });
});
