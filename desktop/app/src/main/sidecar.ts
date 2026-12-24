import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { app } from "electron";
import type { PromptStreamEvent, RuntimeInfo, SidecarMode } from "../shared/ipc";

interface ResolvedEngine {
  command: string;
  baseArgs: string[];
  envOverlay: Record<string, string>;
  displayPath: string;
  mode: SidecarMode;
  available: boolean;
  error: string | null;
}

interface ActiveRun {
  child: ChildProcess;
  aborted: boolean;
  startedAt: number;
}

function sidecarBinaryName(): string {
  return process.platform === "win32" ? "agav.exe" : "agav";
}

function findRepoRoot(): string {
  // desktop/app/out/main -> repo root is 4 levels up; fall back to cwd.
  const candidates = [
    path.resolve(__dirname, "../../../.."),
    path.resolve(app.getAppPath(), "../.."),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "build", "cli.js"))) {
      return candidate;
    }
  }
  return process.cwd();
}

export function resolveEngine(): ResolvedEngine {
  const binName = sidecarBinaryName();

  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, "bin", binName);
    const exists = fs.existsSync(bundled);
    return {
      command: bundled,
      baseArgs: [],
      envOverlay: {},
      displayPath: bundled,
      mode: "bundled",
      available: exists,
      error: exists ? null : `Bundled sidecar missing at ${bundled}`,
    };
  }

  const override = process.env.AGAV_BIN?.trim();
  if (override) {
    const exists = fs.existsSync(override);
    return {
      command: override,
      baseArgs: [],
      envOverlay: {},
      displayPath: override,
      mode: "override",
      available: exists,
      error: exists ? null : `AGAV_BIN does not exist: ${override}`,
    };
  }

  const devStaged = path.join(app.getAppPath(), "resources", "bin", binName);
  if (fs.existsSync(devStaged)) {
    return {
      command: devStaged,
      baseArgs: [],
      envOverlay: {},
      displayPath: devStaged,
      mode: "bundled",
      available: true,
      error: null,
    };
  }

  const repoRoot = findRepoRoot();
  const cliJs = path.join(repoRoot, "build", "cli.js");
  if (fs.existsSync(cliJs)) {
    // Run the compiled CLI JS directly with Electron's bundled Node runtime in dev
    // when no Bun-compiled sidecar binary is staged yet.
    return {
      command: process.execPath,
      baseArgs: [cliJs],
      envOverlay: { ELECTRON_RUN_AS_NODE: "1" },
      displayPath: cliJs,
      mode: "dev-js",
      available: true,
      error: null,
    };
  }

  return {
    command: devStaged,
    baseArgs: [],
    envOverlay: {},
    displayPath: devStaged,
    mode: "dev-js",
    available: false,
    error: `No sidecar binary (${devStaged}) or built CLI (${cliJs}) found. Run \`pnpm build\` at repo root or \`pnpm run stage:sidecar\`.`,
  };
}

const POSIX_SIGKILL_FALLBACK_MS = 2_000;

function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    // Process group already exited (ESRCH) or cannot be signaled.
    return false;
  }
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;

  if (process.platform === "win32") {
    if (child.killed) return;
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.unref();
    return;
  }

  if (!signalProcessGroup(pid, "SIGTERM")) {
    return;
  }

  const killTimer = setTimeout(() => {
    signalProcessGroup(pid, "SIGKILL");
  }, POSIX_SIGKILL_FALLBACK_MS);
  killTimer.unref();

  child.once("close", () => {
    clearTimeout(killTimer);
  });
}

export class SidecarManager {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private cachedEngineVersion: string | null | undefined;

  getDefaultCwd(): string {
    if (app.isPackaged) {
      return app.getPath("home");
    }
    return findRepoRoot();
  }

  async getRuntimeInfo(): Promise<RuntimeInfo> {
    const engine = resolveEngine();
    if (this.cachedEngineVersion === undefined) {
      this.cachedEngineVersion = engine.available ? await this.probeVersion(engine) : null;
    }

    return {
      shellVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      engineVersion: this.cachedEngineVersion,
      enginePath: engine.displayPath,
      engineMode: engine.mode,
      engineAvailable: engine.available,
      engineError: engine.error,
      defaultCwd: this.getDefaultCwd(),
    };
  }

  private probeVersion(engine: ResolvedEngine): Promise<string | null> {
    return new Promise((resolve) => {
      const child = spawn(engine.command, [...engine.baseArgs, "--version"], {
        env: { ...process.env, AGAV_NO_UPDATE: "1", ...engine.envOverlay },
        stdio: ["ignore", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
      });

      const decoder = new StringDecoder("utf8");
      let out = "";
      const timer = setTimeout(() => {
        killProcessTree(child);
        resolve(null);
      }, 8_000);

      child.stdout?.on("data", (chunk: Buffer) => {
        out += decoder.write(chunk);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        out += decoder.end();
        if (code !== 0) {
          resolve(null);
          return;
        }
        const trimmed = out.trim().split(/\r?\n/).pop()?.trim() ?? "";
        resolve(trimmed || null);
      });
    });
  }

  startPrompt(
    prompt: string,
    cwd: string | undefined,
    emit: (event: PromptStreamEvent) => void,
    requestedRunId?: string,
  ): string {
    const runId = requestedRunId || randomUUID();
    if (this.activeRuns.has(runId)) {
      throw new Error(`A run with id ${runId} is already active.`);
    }
    const engine = resolveEngine();
    const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : this.getDefaultCwd();
    const startedAt = Date.now();

    if (!engine.available) {
      queueMicrotask(() => {
        emit({ runId, type: "error", message: engine.error ?? "Agav engine is unavailable." });
        emit({ runId, type: "exit", code: 1, signal: null, durationMs: 0, aborted: false });
      });
      return runId;
    }

    const args = [...engine.baseArgs, "--print", "--stream", "--", prompt];
    const displayCommand = `agav --print --stream -- ${JSON.stringify(prompt)}`;

    const child = spawn(engine.command, args, {
      cwd: effectiveCwd,
      env: { ...process.env, AGAV_NO_UPDATE: "1", ...engine.envOverlay },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const active: ActiveRun = { child, aborted: false, startedAt };
    this.activeRuns.set(runId, active);

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    emit({ runId, type: "start", command: displayCommand, cwd: effectiveCwd, startedAt });

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk);
      if (text) emit({ runId, type: "stdout", chunk: text });
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      if (text) emit({ runId, type: "stderr", chunk: text });
    });

    child.on("error", (err) => {
      emit({ runId, type: "error", message: err.message });
    });

    child.on("close", (code, signal) => {
      const tailOut = stdoutDecoder.end();
      const tailErr = stderrDecoder.end();
      if (tailOut) emit({ runId, type: "stdout", chunk: tailOut });
      if (tailErr) emit({ runId, type: "stderr", chunk: tailErr });

      this.activeRuns.delete(runId);
      emit({
        runId,
        type: "exit",
        code,
        signal,
        durationMs: Date.now() - startedAt,
        aborted: active.aborted,
      });
    });

    return runId;
  }

  abort(runId: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active) return false;
    if (active.aborted) return true;
    active.aborted = true;
    killProcessTree(active.child);
    return true;
  }

  abortAll(): void {
    for (const [runId] of this.activeRuns) {
      this.abort(runId);
    }
  }
}
