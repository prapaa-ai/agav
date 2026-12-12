import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalArgv = process.argv;

describe("main.tsx lazy startup imports", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.restoreAllMocks();
  });

  it("does not load Ink, App, providers, or agent loop when importing main.tsx or handling --version / --help", async () => {
    const inkLoaded = vi.fn();
    const appLoaded = vi.fn();
    const providersLoaded = vi.fn();
    const loopLoaded = vi.fn();

    vi.doMock("../ink/index.js", () => {
      inkLoaded();
      return { render: vi.fn() };
    });
    vi.doMock("../app.js", () => {
      appLoaded();
      return { default: vi.fn() };
    });
    vi.doMock("../providers/registry.js", () => {
      providersLoaded();
      return { createProvider: vi.fn() };
    });
    vi.doMock("../agent/loop.js", () => {
      loopLoaded();
      return { runAgentLoop: vi.fn() };
    });

    const exited = new Error("process exited");
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw exited;
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const { main } = await import("../main.js");
    expect(inkLoaded).not.toHaveBeenCalled();
    expect(appLoaded).not.toHaveBeenCalled();
    expect(providersLoaded).not.toHaveBeenCalled();
    expect(loopLoaded).not.toHaveBeenCalled();

    process.argv = [process.execPath, "agav", "--version"];
    await expect(main()).rejects.toBe(exited);
    expect(logSpy).toHaveBeenCalled();

    process.argv = [process.execPath, "agav", "--help"];
    await expect(main()).rejects.toBe(exited);

    expect(inkLoaded).not.toHaveBeenCalled();
    expect(appLoaded).not.toHaveBeenCalled();
    expect(providersLoaded).not.toHaveBeenCalled();
    expect(loopLoaded).not.toHaveBeenCalled();
  });
});
