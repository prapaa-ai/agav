import { prepareSandboxWorkspace } from "./sandbox-workspace.js";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isWithinRoot } from "./path-guard.js";
import { discoverSandboxProtectedPaths, resolveSandboxPath, type SandboxPathPolicy } from "./sandbox-protected-paths.js";
import {
  isWindowsSandboxEnabled,
  isWindowsSandboxHelperAvailable,
  prepareWindowsSandboxRun,
  windowsArgvInvocation,
  windowsShellInvocation,
  WINDOWS_SANDBOX_NETWORK_DENY_MESSAGE,
  WINDOWS_SANDBOX_UNAVAILABLE_MESSAGE,
} from "./windows-sandbox.js";

export { setWindowsSandboxEnabled, isWindowsSandboxEnabled } from "./windows-sandbox.js";

const activeCommands = new Set<() => void>();
let exitCleanupInstalled = false;

type ProcessOutcome = { exitCode: number | null; timedOut: boolean };

/** Run argv with process-tree cleanup and bounded capture for each output stream. */
export function executeBufferedCommand(
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; cwd?: string; env?: Record<string, string>; windowsVerbatimArguments?: boolean },
  callback: (error: Error | null, stdout: string, stderr: string, outcome: ProcessOutcome) => void,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) {
    callback(new Error("Command cancelled."), "", "", { exitCode: null, timedOut: false });
    return;
  }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const bytes = { stdout: 0, stderr: 0 };
  // Share process ownership, graceful termination and pipe drainage with the
  // streaming runner; only output retention differs.
  executeProcess(file, args, options, (chunk, stream) => {
    const remaining = Math.max(0, options.maxBuffer - bytes[stream]);
    (stream === "stdout" ? stdout : stderr).push(chunk.subarray(0, remaining));
    bytes[stream] += chunk.length;
    if (chunk.length > remaining) throw new Error("Command output exceeded maxBuffer.");
  }, (error, _stdout, _stderr, outcome) => {
    callback(error, Buffer.concat(stdout).toString(), Buffer.concat(stderr).toString(), outcome);
  }, signal);
}
import { platform } from "node:os";
import { writeFileSync, unlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { tmpdir, userInfo } from "node:os";

export type SandboxBackend = "seatbelt" | "bubblewrap" | "docker" | "windows" | "none";

const SANDBOX_BACKENDS: readonly SandboxBackend[] = ["seatbelt", "bubblewrap", "docker", "windows", "none"];

/**
 * Network policy for sandboxed commands.
 * - "allow" (default): sandboxed commands inherit host networking.
 * - "deny" (explicit opt-in): blocks direct off-host networking. On Linux, a fresh
 *   network namespace exposes only loopback services in the same invocation,
 *   not host services or services in another invocation. On macOS, host-local TCP/IP
 *   and Unix sockets remain trusted channels; local relays can forward traffic.
 * Only enforced on the OS backends (seatbelt, bubblewrap). The Docker backend
 * already runs with --network=none, and "none" cannot confine networking.
 */
export type SandboxNetwork = "deny" | "allow";

let detectedBackend: SandboxBackend | null = null;

// Process-wide default for sandboxed command networking. "allow" is the default;
// an explicit "deny" closes the direct network exfiltration path. Deny is not an
// absolute egress guarantee: allowed local channels (including reachable Unix
// sockets) may expose relays.
let sandboxNetwork: SandboxNetwork = "allow";

/** Set at startup from config / CLI flag. Not read from model arguments. */
export function setSandboxNetwork(policy: SandboxNetwork): void {
  sandboxNetwork = policy === "allow" ? "allow" : "deny";
}

export function getSandboxNetwork(): SandboxNetwork {
  return sandboxNetwork;
}

function canExec(cmd: string): boolean {
  try {
    // Use command -v which works in sh/bash/zsh and doesn't depend on 'which' being installed
    execFileSync("/bin/sh", ["-c", `command -v ${cmd}`], { stdio: "pipe", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

let installedBackends: SandboxBackend[] | undefined;

/** Installed override executables; discovery is cached, authorization is not. */
export function getAvailableSandboxOverrides(): SandboxBackend[] {
  if (!installedBackends) {
    installedBackends = [];
    if (platform() !== "win32") {
      if (canExec("sandbox-exec")) installedBackends.push("seatbelt");
      if (canExec("bwrap")) installedBackends.push("bubblewrap");
    } else if (isWindowsSandboxHelperAvailable()) {
      installedBackends.push("windows");
    }
    let dockerInstalled = false;
    if (platform() === "win32") {
      try {
        execFileSync("docker", ["--version"], { stdio: "pipe", timeout: 3000 });
        dockerInstalled = true;
      } catch { /* Docker is optional. */ }
    } else {
      dockerInstalled = canExec("docker");
    }
    if (dockerInstalled) installedBackends.push("docker");
  }
  return process.env["AGAV_NO_SANDBOX"] === "1"
    ? [...installedBackends, "none"]
    : [...installedBackends];
}

export function detectSandboxBackend(): SandboxBackend {
  // Always respect the env var — check every call, not just first
  if (process.env["AGAV_NO_SANDBOX"] === "1") {
    return "none";
  }

  if (detectedBackend !== null) return detectedBackend;

  // Windows has no sandbox-exec or bwrap.  Attempting the `/bin/sh` probes
  // there just spawns two doomed child processes, adding to the child-process
  // count that triggers Bun's non-deterministic JSC heap-corruption segfault
  // on Windows (oven-sh/bun#23177, oven-sh/bun#30745).
  // The opt-in restricted-token backend is chosen only when the user enabled
  // `windowsSandbox` and a helper exists. The check never spawns a process and
  // is not cached, so the startup setting always applies.
  if (platform() === "win32") {
    return isWindowsSandboxEnabled() && isWindowsSandboxHelperAvailable() ? "windows" : "none";
  }

  // Check what's actually available at runtime
  if (canExec("sandbox-exec")) {
    detectedBackend = "seatbelt";
  } else if (canExec("bwrap")) {
    detectedBackend = "bubblewrap";
  } else {
    detectedBackend = "none";
  }

  return detectedBackend;
}

export function getSandboxName(): string {
  const names: Record<SandboxBackend, string> = {
    seatbelt: "macOS Seatbelt",
    bubblewrap: "Linux Bubblewrap",
    docker: "Docker",
    windows: "Windows restricted token",
    none: "none (unsandboxed)",
  };
  return names[detectSandboxBackend()];
}

function filterEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (/KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|AUTH|(?:^|_)PAT(?:$|_)|NODE_OPTIONS|LD_PRELOAD|BASH_ENV|PROMPT_COMMAND/i.test(key)) continue;
    if (typeof val === "string" && val.match(/:\/\/[^:]+:[^@]+@/)) continue;
    env[key] = val;
  }
  return env;
}

// Writes are denied by default; targeted allows restore /dev (git/tools open
// /dev/null read-write), the workspace, temp dirs, and the well-known
// cache/config directories that ordinary tooling (npm, pip, git, language
// version managers) must write to. Reads stay broadly allowed (allow default)
// except the credential directories. Under a (deny file-write*) base, a later
// (deny …) for a workspace subpath wins over the workspace allow, which lets us
// carve read-only holes for sensitive config (verified on macOS; this does NOT
// work under a plain (allow default) base). Paths are passed as resolved
// (realpath) params so the /var→/private/var firmlink does not defeat matching.
const SEATBELT_PROFILE_BASE = `
(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath "/dev"))
(allow file-write* (subpath (param "TMPDIR")))
(allow file-write* (subpath "/tmp"))
(allow file-write* (subpath "/private/tmp"))
; HOME may be nested in temporary storage. Re-establish its boundary before
; restoring the explicit workspace and tooling-cache exceptions.
(deny file-write* (subpath (param "HOME")))
(allow file-write* (subpath (param "CWD")))
(allow file-write* (subpath (param "HOME_CACHE")))
(allow file-write* (subpath (param "HOME_CONFIG")))
(allow file-write* (subpath (param "HOME_LOCAL")))
(allow file-write* (subpath (param "HOME_NPM")))
(allow file-write* (subpath (param "HOME_CARGO")))
(deny file-write* (subpath (param "HOME_SSH")))
(deny file-write* (subpath (param "HOME_AWS")))
(deny file-write* (subpath (param "HOME_GPG")))
(deny file-read* (subpath (param "HOME_SSH")))
(deny file-read* (subpath (param "HOME_AWS")))
(deny file-read* (subpath (param "HOME_GPG")))
(deny process-exec (subpath "/System/Library/CoreServices"))
`;

// Deny-write rules for the workspace-protected paths, parameterized so the
// resolved CWD never needs escaping in the profile. Appended after the
// workspace allow; under the (deny file-write*) base these denies win.
// Directories use `subpath`; files use `literal` (a subpath filter does not
// match a regular file, which would silently leave it writable).
function seatbeltWorkspaceProtection(policy: SandboxPathPolicy): string {
  return policy.protectedPaths.flatMap(({ kind }, i) => [
    `(deny ${kind === "ancestor" ? "file-write-unlink" : "file-write*"} (literal (param "PROTECTED_${i}")))`,
    // Protect both the directory subtree and its original name, even when it
    // is currently a symlink, a regular file, or does not exist yet.
    ...(kind === "directory" ? [`(deny file-write* (subpath (param "PROTECTED_${i}")))`] : []),
  ]).join("\n") + "\n";
}

// Network isolation (last-match-wins): deny all network, then re-allow
// host-local TCP/IP so local dev servers / language servers work, plus Unix-domain
// sockets so tooling that talks to local daemons over a socket file (not TCP)
// keeps working. These are trusted channels, not protection against local relays.
// Seatbelt localhost includes the host's non-loopback interface addresses too.
// Uses only the Seatbelt filters accepted across macOS versions.
const SEATBELT_NETWORK_DENY = `
(deny network*)
; Scope each exception to the operation's endpoint. A local-address rule on
; network* also grants outbound operations, defeating the remote restriction.
(allow network-inbound network-bind (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
(allow network-inbound (local unix-socket))
`;

function seatbeltProfile(network: SandboxNetwork, policy: SandboxPathPolicy): string {
  const gitAllows = policy.gitWritablePaths.map(({ kind }, i) =>
    `(allow file-write* (${kind === "directory" ? "subpath" : "literal"} (param "GIT_WRITE_${i}")))`,
  ).join("\n") + "\n";
  // Git allowances precede credential denies, so pointers cannot re-enable them.
  const base = SEATBELT_PROFILE_BASE.replace('(deny file-write* (subpath (param "HOME_SSH")))',
    gitAllows + '(deny file-write* (subpath (param "HOME_SSH")))') + seatbeltWorkspaceProtection(policy);
  return network === "deny" ? base + SEATBELT_NETWORK_DENY : base;
}

type OutputCallback = (chunk: Buffer, stream: "stdout" | "stderr") => void;

// Streaming callers own output capture; buffered non-Docker callers retain
// process-group ownership and cancellation through executeBufferedCommand.
function executeProcess(
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; cwd?: string; env?: Record<string, string>; windowsVerbatimArguments?: boolean },
  onOutput: OutputCallback | undefined,
  callback: (error: Error | null, stdout: string, stderr: string, outcome: ProcessOutcome) => void,
  signal?: AbortSignal,
): void {
  if (!onOutput) {
    executeBufferedCommand(file, args, options, callback, signal);
    return;
  }

  if (signal?.aborted) {
    callback(new Error("Command cancelled."), "", "", { exitCode: null, timedOut: false });
    return;
  }

  const windows = platform() === "win32";
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    // Noninteractive commands intentionally have no controlling terminal.
    // Own a Unix process group so cancellation also reaches inherited children.
    detached: !windows,
    windowsVerbatimArguments: options.windowsVerbatimArguments,
  });
  let error: Error | null = null;
  let timedOut = false;
  let completed = false;
  let stopping = false;
  let exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let drainage: ReturnType<typeof setTimeout> | undefined;
  const killTree = (force: boolean) => {
    if (windows && child.pid !== undefined) {
      // cmd.exe kill alone leaves descendants alive. taskkill /T handles the tree.
      execFile("taskkill", ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])],
        { timeout: 150 }, () => {});
    } else if (!windows && child.pid !== undefined) {
      try { process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM"); } catch {}
    } else {
      try { child.kill(force ? "SIGKILL" : "SIGTERM"); } catch {}
    }
  };
  const finish = (code: number | null, exitSignal: NodeJS.Signals | null) => {
    if (completed) return;
    completed = true;
    signal?.removeEventListener("abort", onAbort);
    activeCommands.delete(cleanup);
    if (exitStatus) { code = exitStatus.code; exitSignal = exitStatus.signal; }
    if (timer) clearTimeout(timer);
    if (escalation) clearTimeout(escalation);
    if (drainage) clearTimeout(drainage);
    if (stopping) killTree(true);
    // Bound inherited pipes without turning a successful leader into a timeout.
    const leaderSucceeded = exitStatus?.code === 0 && !exitStatus.signal;
    // Only an ordinary exit is evidence for exit-code based classification.
    const exitCode = error || timedOut || exitSignal ? null : code;
    if (timedOut && !leaderSucceeded) error = new Error(`Command timed out after ${options.timeout}ms`);
    else if (!error && (code !== 0 || exitSignal)) {
      error = new Error(exitSignal ? `Command terminated by signal ${exitSignal}` : `Command exited with code ${code}`);
    }
    // Streaming callers own output capture; do not retain a second copy here.
    callback(error, "", "", { exitCode, timedOut });
  };
  const stop = () => {
    if (stopping || completed) return;
    stopping = true;
    killTree(false);
    escalation = setTimeout(() => killTree(true), 150);
    // Escaped descendants may retain pipes even after the group is killed. Give
    // pending output a bounded chance to drain, then close our pipe handles.
    drainage = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(null, null);
    }, 300);
  };
  const cleanup = () => killTree(true);
  const onAbort = () => {
    error = new Error("Command cancelled.");
    stop();
  };
  const timer = options.timeout > 0 ? setTimeout(() => {
    if (stopping) return;
    timedOut = true;
    stop();
  }, options.timeout) : undefined;
  const emit = (chunk: Buffer, stream: "stdout" | "stderr") => {
    if (completed) return;
    try {
      onOutput(chunk, stream);
    } catch (cause) {
      error = cause instanceof Error ? cause : new Error(String(cause));
      stop();
    }
  };
  child.stdout.on("data", (chunk: Buffer) => emit(chunk, "stdout"));
  child.stderr.on("data", (chunk: Buffer) => emit(chunk, "stderr"));
  child.on("error", (cause) => { error = cause; stop(); });
  child.once("exit", (code, exitSignal) => {
    exitStatus = { code, signal: exitSignal };
    // Successful background children may still produce output. Keep the timeout
    // until close, but terminate descendants when their leader fails.
    if (code !== 0 || exitSignal) stop();
  });
  child.on("close", finish);
  activeCommands.add(cleanup);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  if (!exitCleanupInstalled) {
    exitCleanupInstalled = true;
    process.once("exit", () => { for (const stop of activeCommands) stop(); });
  }
}

/** Write the Seatbelt profile to a temp file; caller must call cleanup(). */
function createSeatbeltProfile(network: SandboxNetwork, cwd: string): { path: string; policy: SandboxPathPolicy; cleanup: () => void } {
  const policy = discoverSandboxProtectedPaths(cwd);
  const path = join(tmpdir(), `agav-sandbox-${process.pid}-${randomUUID()}.sb`);
  try { writeFileSync(path, seatbeltProfile(network, policy), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    // Never remove someone else's file on an exclusive-create collision.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") { try { unlinkSync(path); } catch {} }
    throw error;
  }
  return { path, policy, cleanup: () => { try { unlinkSync(path); } catch {} } };
}

function resolvePath(p: string): string {
  return resolveSandboxPath(p).path;
}

/** `sandbox-exec` argv that runs `inner` (file + its args) under the profile. */
/** `cwd` is always the writable workspace root; the command's start directory is set by the caller's spawn. */
export function seatbeltArgv(profilePath: string, cwd: string, inner: string[], policy: SandboxPathPolicy): { file: string; args: string[] } {
  const home = resolvePath(process.env.HOME ?? "/tmp");
  const resolvedCwd = resolvePath(cwd);
  const tmp = resolvePath((process.env.TMPDIR ?? "/tmp").replace(/\/+$/, "") || "/tmp");
  const protectedParams = policy.protectedPaths.flatMap(({ path }, i) => ["-D", `PROTECTED_${i}=${path}`]);
  const gitParams = policy.gitWritablePaths.flatMap(({ path }, i) => ["-D", `GIT_WRITE_${i}=${path}`]);
  return {
    file: "sandbox-exec",
    args: [
      "-f", profilePath,
      "-D", `HOME=${home}`,
      "-D", `CWD=${resolvedCwd}`,
      "-D", `TMPDIR=${tmp}`,
      "-D", `HOME_CACHE=${home}/.cache`,
      "-D", `HOME_CONFIG=${home}/.config`,
      "-D", `HOME_LOCAL=${home}/.local`,
      "-D", `HOME_NPM=${home}/.npm`,
      "-D", `HOME_CARGO=${home}/.cargo`,
      "-D", `HOME_SSH=${home}/.ssh`,
      "-D", `HOME_AWS=${home}/.aws`,
      "-D", `HOME_GPG=${home}/.gnupg`,
      ...protectedParams,
      ...gitParams,
      ...inner,
    ],
  };
}

/**
 * `bwrap` argv that runs `inner` (file + its args) under the workspace policy.
 * `cwd` is the writable workspace root; `workdir` is only the start directory
 * and may be read-only (outside the workspace) without changing write access.
 */
/** Scratch directories that bubblewrap replaces with empty tmpfs mounts outside the workspace. */
function bubblewrapScratchPaths(): string[] {
  const home = process.env.HOME ?? "/tmp";
  return ["/tmp", ...[".cache", ".config", ".npm", ".cargo"].map(dir => home + "/" + dir)];
}

/**
 * The scratch directory that hides `workdir` inside the bubblewrap namespace, or
 * null when the start directory stays visible. Scratch paths outside the
 * workspace are mounted before the workspace bind, and scratch paths inside it
 * after, so a workdir outside the workspace is hidden by any scratch path that
 * contains it, while a workdir inside the workspace is hidden only by a scratch
 * path inside the workspace.
 */
export function bubblewrapHiddenScratch(cwd: string, workdir: string): string | null {
  // The default start directory is the workspace itself; its mounts are unchanged.
  if (workdir === cwd) return null;
  const workdirInside = isWithinRoot(cwd, workdir);
  return bubblewrapScratchPaths().find(path => isWithinRoot(path, workdir) && (isWithinRoot(cwd, path) || !workdirInside)) ?? null;
}

export function bubblewrapArgv(cwd: string, inner: string[], network: SandboxNetwork, workspace: string, metadata: Array<{ source: string; target: string }> = [], workdir: string = cwd): { file: string; args: string[] } {
  const home = process.env.HOME ?? "/tmp";
  const scratch = bubblewrapScratchPaths();
  const scratchMounts = (paths: string[]) => paths.flatMap(path => [
    "--tmpfs", path,
    // Restore only installed Cargo executables, never registry credentials.
    ...(path === home + "/.cargo" ? ["--ro-bind-try", path + "/bin", path + "/bin"] : []),
  ]);
  return {
    file: "bwrap",
    args: [
      // A private network namespace with no route out. bwrap brings up the
      // loopback interface for services started within this same invocation.
      // Host loopback and other invocations are unreachable; no forwarding
      // is provided. Reachable filesystem Unix sockets are not isolated by this.
      ...(network === "deny" ? ["--unshare-net"] : []),
      "--unshare-pid",
      "--ro-bind", "/", "/",
      // Restore nested checkouts after their enclosing scratch mount. Masks
      // inside (or equal to) the workspace must instead follow its bind, so a
      // HOME workspace cannot expose host config/credentials or persist caches.
      ...scratchMounts(scratch.filter(path => !isWithinRoot(cwd, path))),
      "--bind", workspace, cwd,
      ...scratchMounts(scratch.filter(path => isWithinRoot(cwd, path))),
      // External gitdir/commondir snapshots are mounted at their original
      // paths so gitfiles need no rewriting. Never bind host metadata writable.
      ...metadata.flatMap(({ source, target }) => ["--bind", source, target]),
      ...metadata.flatMap(({ source }) => ["--tmpfs", join(source, "..")]),
      // Only the snapshot is writable. Hide its original pathname (and its
      // private parent) even when TMPDIR is outside the usual /tmp scratch.
      "--tmpfs", join(workspace, ".."),
      "--dev", "/dev",
      "--proc", "/proc",
      // ~/.local and ~/.rustup remain visible through the root read-only bind.
      // Credential masks must win even when the workspace contains (or is
      // nested within) one of these directories. Such nested workspaces stay
      // hidden; do not restore them after these mounts.
      "--tmpfs", home + "/.ssh",
      "--tmpfs", home + "/.aws",
      "--tmpfs", home + "/.gnupg",
      "--die-with-parent",
      "--chdir", workdir,
      ...inner,
    ],
  };
}

function runSeatbelt(
  command: string,
  cwd: string,
  workdir: string,
  timeout: number,
  maxBuffer: number,
  onOutput?: OutputCallback,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; error: Error | null }> {
  const profile = createSeatbeltProfile(sandboxNetwork, cwd);
  let wrapped: { file: string; args: string[] };
  try { wrapped = seatbeltArgv(profile.path, cwd, ["/bin/sh", "-c", command], profile.policy); }
  catch (error) { profile.cleanup(); throw error; }
  const { file, args } = wrapped;

  return new Promise((resolve) => {
    try { executeProcess(
      file,
      args,
      { timeout, maxBuffer, cwd: workdir, env: filterEnv() },
      onOutput,
      (error, stdout, stderr) => {
        profile.cleanup();
        resolve({ stdout, stderr, error });
      },
      signal,
    ); } catch (cause) {
      profile.cleanup();
      resolve({ stdout: "", stderr: "", error: cause instanceof Error ? cause : new Error(String(cause)) });
    }
  });
}

function runBubblewrap(
  command: string,
  cwd: string,
  workdir: string,
  timeout: number,
  maxBuffer: number,
  onOutput?: OutputCallback,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; error: Error | null }> {
  const hidden = bubblewrapHiddenScratch(cwd, workdir);
  if (hidden) {
    return Promise.resolve({
      stdout: "", stderr: "",
      error: new Error(`Invalid cwd: ${workdir} is not visible inside the bubblewrap sandbox (${hidden} is replaced by an empty directory). Use a directory outside it or another sandbox backend.`),
    });
  }
  let workspace: ReturnType<typeof prepareSandboxWorkspace>;
  try { workspace = prepareSandboxWorkspace(cwd, true); }
  catch (cause) { return Promise.resolve({ stdout: "", stderr: "", error: cause instanceof Error ? cause : new Error(String(cause)) }); }
  const { file, args } = bubblewrapArgv(cwd, ["/bin/sh", "-c", command], sandboxNetwork, workspace.path, workspace.mounts, workdir);
  return new Promise((resolve) => {
    const finish = (error: Error | null, stdout: string, stderr: string) => {
      try {
        // The private PID namespace tears down descendants before bwrap exits.
        // Failed/cancelled commands publish nothing; never retry on the host.
        if (!error && !signal?.aborted) workspace.publish();
      } catch (cause) { error = cause instanceof Error ? cause : new Error(String(cause)); }
      finally {
        try { workspace.cleanup(); }
        catch (cause) { error ??= cause instanceof Error ? cause : new Error(String(cause)); }
      }
      resolve({ stdout, stderr, error });
    };
    try {
      executeProcess(file, args, { timeout, maxBuffer, env: filterEnv() }, onOutput, finish, signal);
    } catch (cause) { finish(cause instanceof Error ? cause : new Error(String(cause)), "", ""); }
  });
}

interface DockerSecurity {
  isRootless: boolean;
  isUserns: boolean;
}

let dockerSecurity: DockerSecurity | null = null;

function checkDockerSecurity(): Promise<DockerSecurity> {
  if (dockerSecurity !== null) return Promise.resolve(dockerSecurity);
  return new Promise((resolve) => {
    execFile(
      "docker",
      ["info", "--format", "{{.SecurityOptions}}"],
      { timeout: 2000 },
      (err, stdout) => {
        dockerSecurity = {
          isRootless: stdout ? stdout.includes("name=rootless") : false,
          isUserns: stdout ? stdout.includes("name=userns") : false,
        };
        resolve(dockerSecurity);
      }
    );
  });
}

function runDocker(
  command: string,
  cwd: string,
  workdir: string,
  timeout: number,
  maxBuffer: number,
  onOutput?: OutputCallback,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; error: Error | null }> {
  // Docker mounts only the workspace, so a start directory outside it cannot exist in the container.
  if (!isWithinRoot(cwd, workdir)) {
    return Promise.resolve({
      stdout: "", stderr: "",
      error: new Error(`Docker sandbox can only run commands inside the workspace (${cwd}); use another sandbox backend for ${workdir}.`),
    });
  }
  const containerWorkdir = ["/workspace", ...relative(cwd, workdir).split(sep).filter(Boolean)].join("/");
  let uid = 1000;
  let gid = 1000;
  try {
    const info = userInfo();
    uid = info.uid >= 0 ? info.uid : 1000;
    gid = info.gid >= 0 ? info.gid : 1000;
  } catch {}

  return new Promise((resolve) => {
    checkDockerSecurity().then((security) => {
      if (signal?.aborted) {
        resolve({ stdout: "", stderr: "", error: new Error("Command cancelled.") });
        return;
      }
      const dockerArgs = [
        "run", "--rm",
        "--network=none",
        "--memory=512m",
        "--cpus=1",
        "-e", "HOME=/workspace",
        "-e", "USER=agav",
      ];

      // If daemon-level userns-remap is active (and not rootless), we must explicitly
      // bypass user namespaces to allow -u uid:gid to map to the real host user 
      // instead of a subordinate host UID.
      if (security.isUserns && !security.isRootless) {
        dockerArgs.push("--userns=host");
      }

      // Omit UID mapping only if true rootless Docker is handling user namespaces
      if (!security.isRootless) {
        dockerArgs.push("-u", `${uid}:${gid}`);
      }

      dockerArgs.push(
        "-v", `${cwd}:/workspace`,
        "-w", containerWorkdir,
        "node:22-slim",
        "/bin/sh", "-c", command
      );

      const callback = (error: Error | null, stdout: string, stderr: string) => {
        resolve({ stdout, stderr, error });
      };
      const options = { timeout: timeout + 10_000, maxBuffer };
      if (onOutput) {
        executeProcess("docker", dockerArgs, options, onOutput, callback, signal);
      } else {
        // Abort the local CLI promptly. Docker daemon-side/container cleanup is
        // not guaranteed by killing the CLI (including the streaming path).
        execFile("docker", dockerArgs, { ...options, signal }, callback);
      }
    });
  });
}

function runUnsandboxed(
  command: string,
  cwd: string,
  timeout: number,
  maxBuffer: number,
  onOutput?: OutputCallback,
  signal?: AbortSignal,
  inheritEnv = false,
): Promise<{ stdout: string; stderr: string; error: Error | null }> {
  const isWindows = platform() === "win32";
  const shell = isWindows ? "cmd.exe" : "/bin/sh";
  // Match Node's cmd.exe shell invocation: cmd parses the quoted command tail
  // itself, so ordinary Windows argv escaping would corrupt embedded quotes.
  // /s strips only this outer quote pair.
  const shellArgs = isWindows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command];
  return new Promise((resolve) => {
    executeProcess(
      shell,
      shellArgs,
      { timeout, maxBuffer, cwd, env: inheritEnv ? undefined : filterEnv(),
        ...(isWindows ? { windowsVerbatimArguments: true } : {}),
      },
      onOutput,
      (error, stdout, stderr) => {
        resolve({ stdout, stderr, error });
      },
      signal,
    );
  });
}

function runWindows(
  command: string,
  cwd: string,
  workdir: string,
  timeout: number,
  maxBuffer: number,
  onOutput?: OutputCallback,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; error: Error | null }> {
  // Every refusal returns an error without launching anything; this backend
  // never falls back to unsandboxed execution.
  const refuse = (cause: unknown) => Promise.resolve({
    stdout: "", stderr: "", error: cause instanceof Error ? cause : new Error(String(cause)),
  });
  if (platform() !== "win32") return refuse("The Windows sandbox backend is only available on Windows.");
  if (sandboxNetwork === "deny") return refuse(WINDOWS_SANDBOX_NETWORK_DENY_MESSAGE);
  if (!isWindowsSandboxHelperAvailable()) return refuse(WINDOWS_SANDBOX_UNAVAILABLE_MESSAGE);
  let prepared: ReturnType<typeof prepareWindowsSandboxRun>;
  try { prepared = prepareWindowsSandboxRun({ cwd, workdir, invocation: windowsShellInvocation(command), env: filterEnv() }); }
  catch (cause) { return refuse(cause); }
  return new Promise((resolve) => {
    try {
      executeProcess(prepared.file, prepared.args, { timeout, maxBuffer, cwd: workdir, env: prepared.env }, onOutput,
        (error, stdout, stderr) => { prepared.cleanup(); resolve({ stdout, stderr, error }); }, signal);
    } catch (cause) {
      prepared.cleanup();
      resolve({ stdout: "", stderr: "", error: cause instanceof Error ? cause : new Error(String(cause)) });
    }
  });
}

const DESTRUCTIVE_PATTERNS = [
  /\brm\s+-rf\s+[/~]/,
  /\brm\s+-rf\s+\.\s*$/,
  /\bgit\s+reset\s+--hard/,
  /\bgit\s+push\s+--force/,
  /\bgit\s+push\s+-f\b/,
  /\bgit\s+clean\s+-[a-z]*f/,
  /\bgit\s+branch\s+-D\b/,
  /\bsudo\s+rm\b/,
  /\bsudo\s+dd\b/,
  /\bdd\s+if=/,
  /\bmkfs\./,
  /\bchmod\s+-R\s+777/,
  /\bchown\s+-R\b/,
  /\b>\s*\/dev\/sd/,
  /\bdropdb\b/i,
  /\bdrop\s+database\b/i,
  /\bkillall\b/,
  /\bpkill\s+-9/,
  /\bcurl\s+.*\|\s*sh\b/,
  /\bwget\s+.*\|\s*(sh|bash)\b/,
  /\btruncate\b.*--size\s+0/,
];

export function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE_PATTERNS.some((p) => p.test(command));
}

export interface SandboxOptions {
  command: string;
  timeout: number;
  maxBuffer: number;
  forceBackend?: SandboxBackend;
  /**
   * Workspace root: the writable boundary for every backend. Never widen this
   * from model input; a requested directory belongs in `workdir`.
   */
  cwd: string;
  /**
   * Directory the command starts in. Defaults to `cwd`. It may lie outside the
   * workspace: reads follow the backend's normal policy, and writes outside
   * `cwd` stay denied. Docker cannot start outside the workspace and refuses.
   */
  workdir?: string;
  /** Trusted direct user shell only; never populate from model input. */
  allowUnsandboxed?: boolean;
  /** Direct user shell inheritance; only honored with forceBackend: "none". */
  inheritEnv?: boolean;
  signal?: AbortSignal;
  /** Streams raw output in observed arrival order; stdout/stderr results are empty. */
  onOutput?: OutputCallback;
}

export async function runInSandbox(opts: SandboxOptions): Promise<{
  stdout: string;
  stderr: string;
  error: Error | null;
  backend: SandboxBackend;
}> {
  // Runtime validation is required: tool inputs are not constrained by TS types.
  if (opts.forceBackend !== undefined && !SANDBOX_BACKENDS.includes(opts.forceBackend)) {
    throw new Error("Invalid sandbox backend. Use seatbelt, bubblewrap, docker, windows, or none.");
  }
  if (opts.forceBackend === "none" && !opts.allowUnsandboxed && process.env["AGAV_NO_SANDBOX"] !== "1") {
    throw new Error("Sandbox bypass denied. Only the user can enable unsandboxed overrides by starting Agav with AGAV_NO_SANDBOX=1. Omit sandbox to use the default backend.");
  }
  const backend = opts.forceBackend ?? detectSandboxBackend();
  if (opts.signal?.aborted) {
    return { stdout: "", stderr: "", error: new Error("Command cancelled."), backend };
  }

  const workdir = opts.workdir ?? opts.cwd;
  let result: { stdout: string; stderr: string; error: Error | null };

  switch (backend) {
    case "seatbelt":
      result = await runSeatbelt(opts.command, opts.cwd, workdir, opts.timeout, opts.maxBuffer, opts.onOutput, opts.signal);
      break;
    case "bubblewrap":
      result = await runBubblewrap(opts.command, opts.cwd, workdir, opts.timeout, opts.maxBuffer, opts.onOutput, opts.signal);
      break;
    case "docker":
      result = await runDocker(opts.command, opts.cwd, workdir, opts.timeout, opts.maxBuffer, opts.onOutput, opts.signal);
      break;
    case "windows":
      result = await runWindows(opts.command, opts.cwd, workdir, opts.timeout, opts.maxBuffer, opts.onOutput, opts.signal);
      break;
    case "none":
      result = await runUnsandboxed(opts.command, workdir, opts.timeout, opts.maxBuffer, opts.onOutput, opts.signal, opts.allowUnsandboxed && opts.forceBackend === "none" && opts.inheritEnv);
      break;
    default:
      throw new Error("Invalid sandbox backend.");
  }

  return { ...result, backend };
}

let sandboxRequired = false;

/**
 * Process-wide `sandboxRequired` policy, set once at startup from config or
 * `--sandbox-required`. Enforced per `run_command` invocation.
 */
export function setSandboxRequired(required: boolean): void {
  sandboxRequired = required;
}

export function isSandboxRequired(): boolean {
  return sandboxRequired;
}

/**
 * Throw if the effective sandbox backend (`forceBackend` when given, otherwise
 * the auto-detected one) is `"none"`. Used when `sandboxRequired` is enabled
 * in config or via `--sandbox-required`.
 */
export function requireSandbox(forceBackend?: SandboxBackend): void {
  if (forceBackend === "none") {
    throw new Error(
      "Sandbox required: the unsandboxed override (sandbox: none) is not allowed " +
      "while the sandboxRequired setting is enabled. Omit sandbox to use the default backend.",
    );
  }
  const backend = forceBackend ?? detectSandboxBackend();
  if (backend === "none") {
    throw new Error(
      "Sandbox required but no sandbox backend is available. " +
      "Install sandbox-exec (macOS) or bubblewrap (Linux), enable windowsSandbox (Windows), " +
      "use --sandbox docker, or remove the sandboxRequired setting to run without a sandbox.",
    );
  }
}

export interface SandboxedCommand {
  /** Executable to spawn (the sandbox wrapper, or the original command when unsandboxed). */
  file: string;
  /** Arguments for `file`; the original `cmd`/`args` are nested inside the wrapper. */
  args: string[];
  /** Credential-filtered environment matching the shell sandbox. */
  env: Record<string, string>;
  /** Backend actually applied. */
  backend: SandboxBackend;
  /** Releases any temp resources (e.g. the Seatbelt profile); always safe to call. */
  cleanup: () => void;
  /** Publish validated isolated changes after successful process completion, before cleanup. */
  publish?: () => void;
}

/**
 * Wrap an explicit `cmd` + `args` argv so it runs under the auto-detected OS
 * sandbox, without going through a shell. Returns the executable, arguments,
 * credential-filtered env, and a cleanup handle. `run_tests` uses the
 * buffered runner's structured outcome to classify runner-startup failures.
 *
 * Only the auto-detectable backends are wrapped: `seatbelt`, `bubblewrap`,
 * `windows` (opt-in), and `none` (no wrapping). The `docker` backend is not applied here because it is
 * never the auto-detected default and expects a shell-string workload.
 */
export function buildSandboxedCommand(opts: {
  cmd: string;
  args: string[];
  cwd: string;
}): SandboxedCommand {
  const backend = detectSandboxBackend();
  const env = filterEnv();
  const inner = [opts.cmd, ...opts.args];

  switch (backend) {
    case "seatbelt": {
      const profile = createSeatbeltProfile(sandboxNetwork, opts.cwd);
      let wrapped: { file: string; args: string[] };
      try { wrapped = seatbeltArgv(profile.path, opts.cwd, inner, profile.policy); }
      catch (error) { profile.cleanup(); throw error; }
      const { file, args } = wrapped;
      return { file, args, env, backend, cleanup: profile.cleanup };
    }
    case "bubblewrap": {
      const workspace = prepareSandboxWorkspace(opts.cwd, true);
      try {
        const { file, args } = bubblewrapArgv(opts.cwd, inner, sandboxNetwork, workspace.path, workspace.mounts);
        return { file, args, env, backend, publish: workspace.publish, cleanup: workspace.cleanup };
      } catch (cause) { workspace.cleanup(); throw cause; }
    }
    case "windows": {
      // Fail closed: never run the argv unsandboxed when the backend cannot apply.
      if (sandboxNetwork === "deny") throw new Error(WINDOWS_SANDBOX_NETWORK_DENY_MESSAGE);
      const prepared = prepareWindowsSandboxRun({ cwd: opts.cwd, invocation: windowsArgvInvocation(inner), env });
      return { file: prepared.file, args: prepared.args, env: prepared.env, backend, cleanup: prepared.cleanup };
    }
    default:
      // "none" (unavailable/unsupported) and "docker": run the argv directly.
      return { file: opts.cmd, args: opts.args, env, backend: "none", cleanup: () => {} };
  }
}
