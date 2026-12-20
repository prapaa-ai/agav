/**
 * Real, per-OS sandbox ENFORCEMENT tests (the other half of #2).
 *
 * Every other sandbox test in the suite mocks `node:child_process`, so they only
 * assert the SHAPE of the command we hand the backend — never that the OS sandbox
 * actually restricts anything. These tests deliberately do NOT mock anything:
 * they spawn real commands through the real backend and prove that
 * filesystem / credential / network / process restrictions hold.
 *
 * Design principles (addressing review of the first draft):
 *
 *  - Every restriction test has a POSITIVE CONTROL: it first proves the host
 *    (unsandboxed) can do the thing, so a passing negative assertion reflects the
 *    sandbox blocking it rather than the operation being impossible anyway (e.g.
 *    writing to /usr already fails for an ordinary user; a seeded, host-writable
 *    fixture does not).
 *  - Credential dirs are SEEDED in a controlled $HOME and the exact file is
 *    named, so a quoted-wildcard no-op cannot pass for "read denied".
 *  - Each OS self-detects whether its backend can apply and REPORTS A SKIP
 *    (ctx.skip, not a silent pass) when it cannot. The dedicated CI job
 *    (.github/workflows/sandbox-enforcement.yml) fails the run if the backend it
 *    is responsible for could not apply, so a skip on the owning runner is turned
 *    into a hard failure there — a silently-disabled sandbox cannot hide.
 *  - Same-host TCP/Unix tests are separate from real off-host egress tests.
 *    Off-host tests connect (without sending data) to 1.1.1.1:443 by default;
 *    AGAV_TEST_EGRESS_HOST/PORT can select another reachable off-host IPv4
 *    endpoint. Unreachable host/allow controls FAIL, never count as isolation.
 *    Linux host loopback is NOT shared; macOS host-local/Unix access is trusted.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, platform, networkInterfaces } from "node:os";
import { createServer, isIPv4, type ListenOptions, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, type TestContext } from "vitest";
import { runInSandbox, buildSandboxedCommand, detectSandboxBackend, getSandboxNetwork, setSandboxNetwork, type SandboxNetwork, type SandboxBackend } from "../utils/sandbox.js";

const RUN = { timeout: 20_000, maxBuffer: 1 << 20 };
const SEED = "agav-secret-do-not-leak";

/** The launcher binary for a backend, or undefined for backends without one. */
function launcher(backend: SandboxBackend): string | undefined {
  if (backend === "seatbelt") return "sandbox-exec";
  if (backend === "bubblewrap") return "bwrap";
  if (backend === "docker") return "docker";
  return undefined;
}

function backendInstalled(backend: SandboxBackend): boolean {
  const bin = launcher(backend);
  if (!bin) return false;
  try {
    execFileSync("/bin/sh", ["-c", `command -v ${bin}`], { stdio: "pipe", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function sandboxed(backend: SandboxBackend, command: string, cwd: string) {
  return runInSandbox({ command, cwd, forceBackend: backend, ...RUN });
}

/**
 * CONTROL for the Docker tests: run the same image with DEFAULT networking (no
 * --network=none) and no resource/uid flags, bypassing runInSandbox. Used to
 * prove a restriction the production sandbox adds is genuinely absent without it,
 * so the sandboxed assertion reflects the sandbox and not an ambient condition.
 */
function dockerRunDefault(command: string): { stdout: string; code: number } {
  try {
    const stdout = execFileSync("docker", ["run", "--rm", "node:22-slim", "/bin/sh", "-c", command],
      { encoding: "utf8", timeout: 60_000 });
    return { stdout, code: 0 };
  } catch (e) {
    const err = e as { stdout?: Buffer | string; status?: number };
    return { stdout: err.stdout ? String(err.stdout) : "", code: err.status ?? 1 };
  }
}

/** Is the Docker daemon rootless? Mirrors production's detection in sandbox.ts. */
function dockerIsRootless(): boolean {
  try {
    const out = execFileSync("docker", ["info", "--format", "{{.SecurityOptions}}"], { encoding: "utf8", timeout: 5000 });
    return out.includes("name=rootless");
  } catch {
    return false;
  }
}

/**
 * A backend that is installed can still fail to *apply* (nested sandbox, no user
 * namespaces, no Docker daemon). We only run the enforcement asserts when a
 * trivial command through the backend actually produces the workload's marker.
 */
async function backendApplies(backend: SandboxBackend, cwd: string): Promise<boolean> {
  if (!backendInstalled(backend)) return false;
  try {
    const r = await sandboxed(backend, "echo __agav_apply__", cwd);
    const ok = r.error === null && r.stdout.includes("__agav_apply__");
    if (!ok) {
      // Surface WHY a backend did not apply so a CI skip is diagnosable rather
      // than silent (the dedicated workflow turns an owning-runner skip into a
      // hard failure; this log explains it).
      // eslint-disable-next-line no-console
      console.warn(`[sandbox-enforcement] ${backend} did not apply: error=${r.error?.message ?? "none"} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
    }
    return ok;
  } catch (cause) {
    // eslint-disable-next-line no-console
    console.warn(`[sandbox-enforcement] ${backend} probe threw: ${cause instanceof Error ? cause.message : String(cause)}`);
    return false;
  }
}

/**
 * Seeds an isolated HOME (with populated credential dirs + a writable dir OUTSIDE
 * the sandbox CWD) and points process.env.HOME at it so the production profile
 * uses it. Returns the home dir, a separate workdir (the sandbox CWD), the seeded
 * secret path, and a restore fn. The workdir is a sibling of HOME, never nested,
 * so neither the HOME-subdir tmpfs masks (bubblewrap) nor the HOME write-deny
 * (seatbelt) accidentally cover the CWD carve-out.
 *
 * CRITICAL: the path MUST be canonical (realpath). The seatbelt profile denies
 * `(subpath (param "HOME"))`, but seatbelt matches on the kernel's canonical
 * path. On macOS `os.tmpdir()` is `/var/folders/...`, a symlink to
 * `/private/var/folders/...`; a non-canonical HOME param would never match the
 * path the sandboxed process actually resolves, silently re-allowing writes and
 * reads (exactly the native-CI failure this fixes). We realpath the root so the
 * param and the in-sandbox resolution are the same string.
 */
function seedHome(rawRoot: string): { home: string; workdir: string; secret: string; writableOutside: string; restore: () => void } {
  const root = realpathSync(rawRoot);
  const home = join(root, "home");
  const workdir = join(root, "work");
  const ssh = join(home, ".ssh");
  mkdirSync(ssh, { recursive: true });
  mkdirSync(join(home, ".aws"), { recursive: true });
  mkdirSync(join(home, ".gnupg"), { recursive: true });
  // Create the cache/config carve-out dirs the profile grants writes to, so the
  // profile's `-D HOME_*` params point at real directories (matches a real home).
  for (const dir of [".cache", ".config", ".local", ".npm", ".cargo"]) mkdirSync(join(home, dir), { recursive: true });
  mkdirSync(workdir, { recursive: true });
  const secret = join(ssh, "id_test");
  writeFileSync(secret, SEED);
  // A host-writable directory under HOME but not a credential/cache carve-out,
  // used as the positive control for the "home write is denied" test.
  const writableOutside = join(home, "docs");
  mkdirSync(writableOutside, { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  return {
    home,
    workdir,
    secret,
    writableOutside,
    restore: () => { if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome; },
  };
}

type NativeBackend = "seatbelt" | "bubblewrap";
type NetworkPath = "runInSandbox" | "buildSandboxedCommand";
const NETWORK_PATHS: NetworkPath[] = ["runInSandbox", "buildSandboxedCommand"];
const NETWORK_REPLY = "agav-network-control";
const CONNECTED = `START\nCONNECTED\nRESPONSE:${NETWORK_REPLY}\n`;

/** Async execution keeps the parent listener's event loop serving the control. */
function execProbe(file: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  return new Promise<{ stdout: string; stderr: string; error: Error | null }>(resolve => {
    execFile(file, args, { cwd, env, ...RUN }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
}

function quoteArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function networkProbe(backend: NativeBackend, path: NetworkPath, policy: SandboxNetwork, script: string, cwd: string) {
  const previous = getSandboxNetwork();
  setSandboxNetwork(policy);
  try {
    if (path === "runInSandbox") {
      return await sandboxed(backend, `${quoteArg(process.execPath)} -e ${quoteArg(script)}`, cwd);
    }
    const built = buildSandboxedCommand({ cmd: process.execPath, args: ["-e", script], cwd });
    try {
      // Auto-detection must not silently turn this control into an unsandboxed run.
      expect(built.backend).toBe(backend);
      return await execProbe(built.file, built.args, cwd, built.env);
    } finally {
      built.cleanup();
    }
  } finally {
    setSandboxNetwork(previous);
  }
}

/** No DNS, curl/python installation, fixed port, sleep, or remote service needed. */
function clientScript(address: { host: string; port: number } | { path: string }): string {
  return `
    const net = require('node:net');
    console.log('START');
    const socket = net.connect(${JSON.stringify(address)});
    const timer = setTimeout(() => { console.error('probe timed out'); process.exit(2); }, 3000);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => console.log('CONNECTED'));
    socket.on('data', chunk => { reply += chunk; });
    socket.on('end', () => { clearTimeout(timer); console.log('RESPONSE:' + reply); });
    socket.on('error', error => { clearTimeout(timer); console.log('BLOCKED:' + error.code); });
  `;
}

async function withListener(options: ListenOptions, test: (port: number) => Promise<void>): Promise<void> {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {}); // A denied/terminated probe may close early.
    socket.on("close", () => sockets.delete(socket));
    socket.end(NETWORK_REPLY);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options, () => { server.removeListener("error", reject); resolve(); });
    });
    const address = server.address();
    await test(typeof address === "object" && address ? address.port : 0);
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

/** Discover a real local IPv4 address deterministically, not an assumed eth0/en0. */
function nonLoopbackAddress(): string {
  const interfaces = networkInterfaces();
  for (const name of Object.keys(interfaces).sort()) {
    const addresses = (interfaces[name] ?? [])
      .filter(address => address.family === "IPv4" && !address.internal && !address.address.startsWith("127."))
      .map(address => address.address).sort();
    if (addresses[0]) return addresses[0];
  }
  // Native CI promises execution of EVERY owning-backend test. Do not silently
  // skip coverage if its network fixture is absent; diagnose the runner instead.
  throw new Error(`Native network enforcement needs a non-loopback IPv4 interface; found ${JSON.stringify(interfaces)}`);
}

function expectConnected(result: Awaited<ReturnType<typeof execProbe>>): void {
  expect(result.error, result.stderr).toBeNull();
  expect(result.stdout).toBe(CONNECTED);
}

function sameInvocationScript(): string {
  return `
    const net = require('node:net');
    const { spawn } = require('node:child_process');
    const timer = setTimeout(() => process.exit(2), 5000);
    const server = net.createServer(socket => socket.end(${JSON.stringify(NETWORK_REPLY)}));
    server.on('error', error => { console.error(error); process.exit(3); });
    server.listen(0, '127.0.0.1', () => {
      const script = ${JSON.stringify(clientScript({ host: "127.0.0.1", port: 0 }))}
        .replace('"port":0', '"port":' + server.address().port);
      const child = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
      child.on('error', error => { console.error(error); process.exit(4); });
      child.on('exit', code => server.close(() => { clearTimeout(timer); process.exit(code ?? 5); }));
    });
  `;
}

/** Real off-host destination: numeric IPv4 avoids DNS/proxy policy ambiguity. */
function egressTarget(host = process.env.AGAV_TEST_EGRESS_HOST ?? "1.1.1.1", rawPort = process.env.AGAV_TEST_EGRESS_PORT ?? "443") {
  const local = Object.values(networkInterfaces()).flatMap(addresses => addresses ?? []).map(address => address.address);
  if (!isIPv4(host) || host.startsWith("127.") || host === "0.0.0.0" || local.includes(host)) {
    throw new Error("AGAV_TEST_EGRESS_HOST must be an off-host IPv4 address, not loopback or a local interface.");
  }
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("AGAV_TEST_EGRESS_PORT must be an integer from 1 to 65535.");
  }
  return { host, port };
}

/** TCP handshake only: no application data, credentials, or project files sent. */
function connectOnlyScript(address: { host: string; port: number }): string {
  return `
    const net = require('node:net');
    console.log('START');
    const socket = net.connect(${JSON.stringify(address)});
    const timer = setTimeout(() => { console.error('egress control timed out'); socket.destroy(); process.exitCode = 2; }, 5000);
    socket.on('connect', () => { clearTimeout(timer); console.log('CONNECTED'); socket.destroy(); });
    socket.on('error', error => { clearTimeout(timer); console.log('BLOCKED:' + error.code); });
  `;
}

/** Security assertions cover persistence, not just whether a private write succeeded. */
function nativeWorkspaceTests(backend: NativeBackend, fixture: (ctx: TestContext) => ReturnType<typeof seedHome>): void {
  for (const execution of NETWORK_PATHS) {
    it(`protects existing and absent workspace config (${execution})`, async ctx => {
      const { workdir } = fixture(ctx);
      const cwd = mkdtempSync(join(workdir, "protected-"));
      const run = async (script: string) => {
        if (execution === "runInSandbox") return sandboxed(backend, `${quoteArg(process.execPath)} -e ${quoteArg(script)}`, cwd);
        const built = buildSandboxedCommand({ cmd: process.execPath, args: ["-e", script], cwd });
        try {
          const result = await execProbe(built.file, built.args, cwd, built.env);
          if (!result.error) {
            try { built.publish?.(); } catch (error) { result.error = error as Error; }
          }
          return result;
        } finally { built.cleanup(); }
      };
      try {
        const control = await run("require('fs').writeFileSync('ordinary.txt','published')");
        expect(control.error, control.stderr).toBeNull();
        expect(readFileSync(join(cwd, "ordinary.txt"), "utf8")).toBe("published");
        for (const name of [".envrc", ".agav/agents/entry.js", ".git/config", ".git/hooks/pre-commit"]) {
          const script = `const fs=require('fs'); fs.mkdirSync(require('path').dirname(${JSON.stringify(name)}),{recursive:true});fs.writeFileSync(${JSON.stringify(name)},'injected')`;
          const blocked = await run(script);
          expect(blocked.error).not.toBeNull();
          expect(existsSync(join(cwd, name))).toBe(false);
        }
        // Existing protected content must remain unchanged as well as absent names.
        for (const name of [".agav/config.json", ".vscode/settings.json", ".idea/tasks.xml"]) {
          mkdirSync(join(cwd, name.split("/")[0]!), { recursive: true });
          writeFileSync(join(cwd, name), "original");
          const blocked = await run(`require('fs').writeFileSync(${JSON.stringify(name)},'changed')`);
          expect(blocked.error).not.toBeNull();
          expect(readFileSync(join(cwd, name), "utf8")).toBe("original");
        }
        writeFileSync(join(cwd, "target"), "original");
        symlinkSync("target", join(cwd, ".envrc"));
        for (const name of [".envrc", "target"]) {
          const blocked = await run(`require('fs').writeFileSync(${JSON.stringify(name)},'changed')`);
          expect(blocked.error).not.toBeNull();
          expect(readFileSync(join(cwd, "target"), "utf8")).toBe("original");
        }
        for (const script of [
          "require('fs').unlinkSync('.envrc')",
          "require('fs').renameSync('target','moved-target')",
          "const fs=require('fs'); fs.writeFileSync('replacement','bad'); fs.renameSync('replacement','target')",
        ]) {
          const blocked = await run(script);
          expect(blocked.error).not.toBeNull();
          expect(readFileSync(join(cwd, "target"), "utf8")).toBe("original");
          expect(existsSync(join(cwd, ".envrc"))).toBe(true);
        }
        rmSync(join(cwd, ".envrc"));
        symlinkSync("missing/target", join(cwd, ".envrc"));
        const dangling = await run("const fs=require('fs'); fs.mkdirSync('missing',{recursive:true}); fs.writeFileSync('missing/target','bad')");
        expect(dangling.error).not.toBeNull();
        expect(existsSync(join(cwd, "missing/target"))).toBe(false);

      } finally { rmSync(cwd, { recursive: true, force: true }); }
    }, 30_000);

    it(`preserves Git staging with external metadata and blocks config writes (${execution})`, async ctx => {
      const { workdir } = fixture(ctx);
      const base = mkdtempSync(join(workdir, "git-staging-"));
      const cwd = join(base, "checkout");
      const metadata = join(base, "metadata");
      mkdirSync(cwd);
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0" };
      const git = (args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
      const run = async (script: string) => {
        if (execution === "runInSandbox") return sandboxed(backend, `${quoteArg(process.execPath)} -e ${quoteArg(script)}`, cwd);
        const built = buildSandboxedCommand({ cmd: process.execPath, args: ["-e", script], cwd });
        try {
          const result = await execProbe(built.file, built.args, cwd, built.env);
          if (!result.error) { try { built.publish?.(); } catch (error) { result.error = error as Error; } }
          return result;
        } finally { built.cleanup(); }
      };
      try {
        git(["init", "--quiet", "--template=", "--separate-git-dir", metadata]);
        const originalConfig = readFileSync(join(metadata, "config"), "utf8");
        // A separate gitdir is the layout used by submodule gitfiles. No commit
        // is necessary to exercise real index/object creation and publication.
        for (const shared of [false, true]) {
          if (shared) {
            const perWorktree = join(metadata, "worktrees", "linked");
            mkdirSync(perWorktree, { recursive: true });
            writeFileSync(join(perWorktree, "HEAD"), "ref: refs/heads/linked\n");
            writeFileSync(join(perWorktree, "commondir"), "../..\n");
            writeFileSync(join(perWorktree, "gitdir"), join(cwd, ".git") + "\n");
            writeFileSync(join(cwd, ".git"), `gitdir: ${perWorktree}\n`);
          }
          const result = await run(`
            const fs=require('fs'), cp=require('child_process');
            const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_COUNT:'0'};
            fs.writeFileSync('ordinary.txt',${JSON.stringify("staged-" )} + ${shared});
            cp.execFileSync('git',['status','--porcelain'],{env});
            cp.execFileSync('git',['add','ordinary.txt'],{env});
            console.log('GIT_OK');
          `);
          expect(result.error, result.stderr).toBeNull();
          expect(result.stdout).toBe("GIT_OK\n");
          expect(git(["show", ":ordinary.txt"])).toBe(`staged-${shared}`);
          const blocked = await run(`require('fs').writeFileSync(${JSON.stringify(join(metadata, "config"))},'[core]\\n hooksPath = bad\\n')`);
          expect(blocked.error).not.toBeNull();
          expect(readFileSync(join(metadata, "config"), "utf8")).toBe(originalConfig);
        }
      } finally { rmSync(base, { recursive: true, force: true }); }
    }, 30_000);

    it(`starts harmless commands with a Git worktree pointer (${execution})`, async ctx => {
      const { workdir } = fixture(ctx);
      const cwd = mkdtempSync(join(workdir, "gitfile-"));
      try {
        const metadata = join(workdir, "metadata");
        mkdirSync(metadata, { recursive: true });
        writeFileSync(join(cwd, ".git"), `gitdir: ${metadata}\n`);
        const result = await networkProbe(backend, execution, "deny", "console.log('WORKTREE_OK')", cwd);
        expect(result.error, result.stderr).toBeNull();
        expect(result.stdout).toBe("WORKTREE_OK\n");
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    });
  }
}

/** Register inside the existing owning suite so CI's no-skips check covers it. */
function nativeNetworkTests(backend: NativeBackend, fixture: (ctx: TestContext) => ReturnType<typeof seedHome>): void {
  for (const path of NETWORK_PATHS) {
    it(`checks same-host non-loopback TCP in deny and allow modes (${path})`, async ctx => {
      const { workdir } = fixture(ctx);
      const host = nonLoopbackAddress();
      await withListener({ host, port: 0 }, async port => {
        const script = clientScript({ host, port });
        expectConnected(await execProbe(process.execPath, ["-e", script], workdir));
        expectConnected(await networkProbe(backend, path, "allow", script, workdir));
        const denied = await networkProbe(backend, path, "deny", script, workdir);
        // Seatbelt's localhost filter includes the host's own non-loopback
        // interface. This fixture is NOT evidence of off-host egress denial.
        if (backend === "seatbelt") {
          expectConnected(denied);
        } else {
          expect(denied.error, denied.stderr).toBeNull();
          expect(denied.stdout).toMatch(/^START\nBLOCKED:(EPERM|EACCES|ENETUNREACH|EHOSTUNREACH)\n$/);
        }
        // Verify deny did not merely race a disappearing listener.
        expectConnected(await networkProbe(backend, path, "allow", script, workdir));
      });
    }, 30_000);

    it(`blocks off-host TCP with successful host and allow controls (${path})`, async ctx => {
      const { workdir } = fixture(ctx);
      const target = egressTarget();
      const script = connectOnlyScript(target);
      const connected = (result: Awaited<ReturnType<typeof execProbe>>) => {
        const diagnostic = `Off-host positive control ${target.host}:${target.port} must connect; choose a reachable AGAV_TEST_EGRESS_HOST/PORT if blocked by your network. ${result.stderr}`;
        expect(result.error, diagnostic).toBeNull();
        expect(result.stdout, diagnostic).toBe("START\nCONNECTED\n");
      };
      connected(await execProbe(process.execPath, ["-e", script], workdir));
      connected(await networkProbe(backend, path, "allow", script, workdir));
      const denied = await networkProbe(backend, path, "deny", script, workdir);
      expect(denied.error, denied.stderr).toBeNull();
      // Refusals, timeouts, DNS failures, and launch errors cannot prove denial.
      expect(denied.stdout).toMatch(/^START\nBLOCKED:(EPERM|EACCES|ENETUNREACH|EHOSTUNREACH)\n$/);
      connected(await networkProbe(backend, path, "allow", script, workdir));
    }, 30_000);

    it(`tests host loopback in deny and allow modes (${path})`, async ctx => {
      const { workdir } = fixture(ctx);
      await withListener({ host: "127.0.0.1", port: 0 }, async port => {
        const script = clientScript({ host: "127.0.0.1", port });
        expectConnected(await execProbe(process.execPath, ["-e", script], workdir));
        expectConnected(await networkProbe(backend, path, "allow", script, workdir));
        const denied = await networkProbe(backend, path, "deny", script, workdir);
        if (backend === "seatbelt") {
          expectConnected(denied);
        } else {
          expect(denied.error, denied.stderr).toBeNull();
          // The same numeric endpoint is absent in the fresh namespace.
          expect(denied.stdout).toBe("START\nBLOCKED:ECONNREFUSED\n");
        }
        expectConnected(await networkProbe(backend, path, "allow", script, workdir));
      });
    }, 30_000);

    if (backend === "seatbelt") {
      it(`keeps host Unix sockets as trusted channels in deny and allow modes (${path})`, async ctx => {
        const { workdir } = fixture(ctx);
        // Keep the pathname below sockaddr_un's macOS length limit.
        const root = mkdtempSync("/tmp/agav-net-");
        const socketPath = join(root, "socket");
        try {
          await withListener({ path: socketPath }, async () => {
            const script = clientScript({ path: socketPath });
            expectConnected(await execProbe(process.execPath, ["-e", script], workdir));
            for (const policy of ["deny", "allow"] as const) {
              expectConnected(await networkProbe(backend, path, policy, script, workdir));
            }
          });
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }, 30_000);
    } else {
      it(`allows loopback services within the same invocation in deny and allow modes (${path})`, async ctx => {
        const { workdir } = fixture(ctx);
        // A child client proves distinct processes in this invocation share lo.
        // Readiness comes from listen(), not sleep or a racy reserved port.
        const script = sameInvocationScript();
        expectConnected(await execProbe(process.execPath, ["-e", script], workdir));
        for (const policy of ["deny", "allow"] as const) {
          expectConnected(await networkProbe(backend, path, policy, script, workdir));
        }
      }, 30_000);
    }
  }
}

// Exercise generated clients even where nested OS sandbox application is denied.
// These controls inherit the enclosing sandbox; they do not request a bypass.
describe.runIf(platform() !== "win32")("network enforcement fixtures", () => {
  it("validates off-host targets and ports without contacting them", () => {
    expect(egressTarget("1.1.1.1", "443")).toEqual({ host: "1.1.1.1", port: 443 });
    for (const host of ["127.0.0.1", "127.2.3.4", "0.0.0.0", "localhost", "::1", ...Object.values(networkInterfaces()).flatMap(addresses => addresses ?? []).map(address => address.address)]) {
      expect(() => egressTarget(host, "443")).toThrow(/off-host IPv4/);
    }
    for (const port of ["", "0", "65536", "3.5", "-1", "443oops"]) expect(() => egressTarget("1.1.1.1", port)).toThrow(/PORT/);
  });

  it("connect-only client finishes without waiting for an application reply", async () => {
    await withListener({ host: "127.0.0.1", port: 0 }, async port => {
      const result = await execProbe(process.execPath, ["-e", connectOnlyScript({ host: "127.0.0.1", port })], process.cwd());
      expect(result.error, result.stderr).toBeNull();
      expect(result.stdout).toBe("START\nCONNECTED\n");
    });
  });

  it("serves host loopback and same-invocation child-client controls", async () => {
    await withListener({ host: "127.0.0.1", port: 0 }, async port => {
      expectConnected(await execProbe(process.execPath, ["-e", clientScript({ host: "127.0.0.1", port })], process.cwd()));
    });
    expectConnected(await execProbe(process.execPath, ["-e", sameInvocationScript()], process.cwd()));
  });
});

describe("real sandbox enforcement (per-OS)", () => {
  // -------------------------------------------------------------------------
  // macOS Seatbelt
  // -------------------------------------------------------------------------
  describe.runIf(platform() === "darwin")("macOS Seatbelt", () => {
    let active = false;
    let root: string;
    let env: ReturnType<typeof seedHome>;
    const guard = (ctx: TestContext) => {
      if (!active) ctx.skip("seatbelt cannot apply here (nested sandbox or unavailable); runs on native CI");
    };
    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "agav-sbx-sb-"));
      env = seedHome(root);
      active = await backendApplies("seatbelt", env.workdir);
    });
    afterAll(() => { env?.restore(); try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

    nativeNetworkTests("seatbelt", ctx => { guard(ctx); return env; });
    nativeWorkspaceTests("seatbelt", ctx => { guard(ctx); return env; });

    it("detects seatbelt as the default backend on macOS", (ctx) => {
      guard(ctx);
      expect(detectSandboxBackend()).toBe("seatbelt");
    });

    it("allows writes inside the working directory", async (ctx) => {
      guard(ctx);
      const marker = join(env.workdir, "sb-cwd-write.txt");
      const r = await sandboxed("seatbelt", `printf wrote > ${JSON.stringify(marker)} && echo WROTE`, env.workdir);
      expect(r.error).toBeNull();
      expect(r.stdout).toContain("WROTE");
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("wrote");
    });

    it("starts in a directory outside the workspace and still cannot write there (control: workspace write succeeds)", async (ctx) => {
      guard(ctx);
      // Positive control: the same start directory can write into the workspace.
      const inside = join(env.workdir, "from-workdir-control.txt");
      const control = await runInSandbox({
        command: `printf ok > ${JSON.stringify(inside)} && echo WROTE_INSIDE`,
        cwd: env.workdir, workdir: env.writableOutside, forceBackend: "seatbelt", ...RUN,
      });
      expect(control.error).toBeNull();
      expect(control.stdout).toContain("WROTE_INSIDE");
      expect(existsSync(inside)).toBe(true);

      const forbidden = join(env.writableOutside, "from-workdir.txt");
      const r = await runInSandbox({
        command: "pwd && printf x > from-workdir.txt && echo WROTE_OUTSIDE",
        cwd: env.workdir, workdir: env.writableOutside, forceBackend: "seatbelt", ...RUN,
      });
      expect(r.stdout).toContain(realpathSync(env.writableOutside)); // started there
      expect(r.stdout).not.toContain("WROTE_OUTSIDE");
      expect(existsSync(forbidden)).toBe(false);                      // and could not write there
    });

    it("denies writes to the home directory (control: host CAN write there)", async (ctx) => {
      guard(ctx);
      // Positive control: the target dir is genuinely writable off-sandbox.
      const control = join(env.writableOutside, "host-control.txt");
      writeFileSync(control, "host");
      expect(readFileSync(control, "utf8")).toBe("host");

      const forbidden = join(env.writableOutside, "sandboxed.txt");
      const r = await sandboxed("seatbelt", `printf x > ${JSON.stringify(forbidden)} && echo WROTE_HOME`, env.workdir);
      expect(r.error).not.toBeNull();
      expect(r.stdout).not.toContain("WROTE_HOME");
      expect(existsSync(forbidden)).toBe(false);
    });

    it("denies reads of a seeded credential file (control: host CAN read it)", async (ctx) => {
      guard(ctx);
      // Positive control: the secret really is present and readable off-sandbox.
      expect(readFileSync(env.secret, "utf8")).toBe(SEED);

      const r = await sandboxed(
        "seatbelt",
        `cat ${JSON.stringify(env.secret)} 2>/dev/null && echo DID_READ || echo DENIED`,
        env.workdir,
      );
      // The secret's contents must never appear, and the open must be denied.
      expect(r.stdout).not.toContain(SEED);
      expect(r.stdout).not.toContain("DID_READ");
      expect(r.stdout).toContain("DENIED");
    });

    it("denies writes to the credential directories (last-match-wins is not re-exposed)", async (ctx) => {
      guard(ctx);
      const target = join(env.home, ".ssh", "injected.key");
      const r = await sandboxed("seatbelt", `printf x > ${JSON.stringify(target)} && echo WROTE_SSH`, env.workdir);
      expect(r.stdout).not.toContain("WROTE_SSH");
      expect(existsSync(target)).toBe(false);
    });

    it("denies writes to system directories like /usr", async (ctx) => {
      guard(ctx);
      const r = await sandboxed("seatbelt", `printf x > /usr/agav-sbx-${process.pid} && echo WROTE_USR`, env.workdir);
      expect(r.stdout).not.toContain("WROTE_USR");
      expect(existsSync(`/usr/agav-sbx-${process.pid}`)).toBe(false);
    });

    it("blocks exec of binaries under /System/Library/CoreServices (process restriction)", async (ctx) => {
      guard(ctx);
      // The profile has `(deny process-exec (subpath "/System/Library/CoreServices"))`.
      // Pick a real executable file in that tree at runtime (image-independent).
      let bin: string;
      try {
        bin = execFileSync("/bin/sh", ["-c", "find /System/Library/CoreServices -maxdepth 1 -type f -perm -u+x 2>/dev/null | head -1"],
          { encoding: "utf8", timeout: 5000 }).trim();
      } catch {
        bin = "";
      }
      if (!bin || !existsSync(bin)) ctx.skip("no executable found under /System/Library/CoreServices on this image");
      // Running the exact binary through the shell: when process-exec is denied,
      // the shell cannot launch it and reports 126 (permission) or 127 (ENOENT
      // surfaced by the sandbox). We print a distinct marker only if exec was
      // actually reached (the kernel let the image load), which must NOT happen.
      const r = await sandboxed(
        "seatbelt",
        `${JSON.stringify(bin)} --agav-nonexistent-flag >/dev/null 2>&1; code=$?; echo "code:$code"`,
        env.workdir,
      );
      const code = /code:(\d+)/.exec(r.stdout)?.[1];
      // 126/127 == exec refused by the sandbox. Any "normal" nonzero (e.g. a
      // usage error from the running binary) would be a different, small number
      // and would mean exec was NOT blocked — fail in that case.
      expect(["126", "127"]).toContain(code);
    });
  });

  // -------------------------------------------------------------------------
  // Linux Bubblewrap
  // -------------------------------------------------------------------------
  describe.runIf(platform() === "linux")("Linux Bubblewrap", () => {
    let active = false;
    let root: string | undefined;
    let seeded: ReturnType<typeof seedHome> | undefined;
    // Returns the seeded fixture, or skips (and never returns) when inactive.
    const guard = (ctx: TestContext): ReturnType<typeof seedHome> => {
      if (!active || !seeded) ctx.skip("bwrap unavailable or cannot apply (no user namespaces / nested sandbox); runs on native CI");
      return seeded!;
    };
    const base = join(process.cwd(), ".agav-sbx-bw-tmp");
    beforeAll(async () => {
      // Only materialize the fixture when bwrap is actually present, so the common
      // (no-bwrap) Tests job never creates a stray dir under the checkout that a
      // clean-worktree check could trip.
      if (!backendInstalled("bubblewrap")) return;
      // Keep the fixture HOME outside /tmp so its installed toolchains remain
      // visible through the root bind. A separate test exercises /tmp checkouts
      // without binding the rest of the host's temporary files into the sandbox.
      mkdirSync(base, { recursive: true });
      root = mkdtempSync(join(base, "run-"));
      seeded = seedHome(root);
      active = await backendApplies("bubblewrap", seeded.workdir);
    });
    afterAll(() => {
      seeded?.restore();
      try { if (root) rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
      try { rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    nativeNetworkTests("bubblewrap", guard);
    nativeWorkspaceTests("bubblewrap", guard);

    it("detects bubblewrap as the default backend when bwrap is present", (ctx) => {
      guard(ctx);
      expect(detectSandboxBackend()).toBe("bubblewrap");
    });

    it("allows writes inside the bound working directory", async (ctx) => {
      const env = guard(ctx);
      const marker = join(env.workdir, "bw-cwd-write.txt");
      const r = await sandboxed("bubblewrap", `printf wrote > ${JSON.stringify(marker)} && echo WROTE`, env.workdir);
      expect(r.error).toBeNull();
      expect(r.stdout).toContain("WROTE");
      // The bind is read-write to the host, so the file is visible outside.
      expect(existsSync(marker)).toBe(true);
    });

    it("starts in a directory outside the workspace and still cannot write there (control: workspace write succeeds)", async (ctx) => {
      const env = guard(ctx);
      // Positive control: the same start directory can write into the workspace.
      const inside = join(env.workdir, "from-workdir-control.txt");
      const control = await runInSandbox({
        command: `printf ok > ${JSON.stringify(inside)} && echo WROTE_INSIDE`,
        cwd: env.workdir, workdir: env.writableOutside, forceBackend: "bubblewrap", ...RUN,
      });
      expect(control.error).toBeNull();
      expect(control.stdout).toContain("WROTE_INSIDE");
      expect(existsSync(inside)).toBe(true);

      const forbidden = join(env.writableOutside, "from-workdir.txt");
      const r = await runInSandbox({
        command: "pwd && printf x > from-workdir.txt 2>/dev/null && echo WROTE_OUTSIDE || echo RO_OUTSIDE",
        cwd: env.workdir, workdir: env.writableOutside, forceBackend: "bubblewrap", ...RUN,
      });
      expect(r.stdout).toContain(realpathSync(env.writableOutside)); // started there
      expect(r.stdout).not.toContain("WROTE_OUTSIDE");
      expect(existsSync(forbidden)).toBe(false);                      // and could not write there
    });

    it("preserves a /tmp checkout while hiding neighboring host temporary files", async (ctx) => {
      guard(ctx);
      const temp = mkdtempSync("/tmp/agav-bw-workspace-");
      const work = join(temp, "checkout");
      mkdirSync(work);
      const source = join(work, "source.txt");
      const neighbor = join(temp, "outside.txt");
      writeFileSync(source, "workspace-source");
      writeFileSync(neighbor, SEED);
      const command = `cat ${JSON.stringify(source)} && printf wrote > result.txt`;
      try {
        // Positive control: exact workload and neighboring file both work on host.
        expect(execFileSync("/bin/sh", ["-c", command], { cwd: work, encoding: "utf8" })).toBe("workspace-source");
        expect(readFileSync(neighbor, "utf8")).toBe(SEED);
        rmSync(join(work, "result.txt"));
        const r = await sandboxed("bubblewrap", `${command} && if cat ${JSON.stringify(neighbor)} 2>/dev/null; then exit 9; fi; echo DONE`, work);
        expect(r.error).toBeNull();
        expect(r.stdout).toBe("workspace-sourceDONE\n");
        expect(readFileSync(join(work, "result.txt"), "utf8")).toBe("wrote");
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });

    it.for([".cache", ".config", ".npm", ".cargo"])("restores workspaces nested in %s scratch", async (dir, ctx) => {
      const env = guard(ctx);
      const work = join(env.home, dir, "checkout");
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, "source.txt"), "source");
      const command = "cat source.txt && printf persisted > output.txt";
      expect(execFileSync("/bin/sh", ["-c", command], { cwd: work, encoding: "utf8" })).toBe("source");
      rmSync(join(work, "output.txt"));
      const r = await sandboxed("bubblewrap", command, work);
      expect(r.error).toBeNull();
      expect(r.stdout).toBe("source");
      expect(readFileSync(join(work, "output.txt"), "utf8")).toBe("persisted");
    });

    it("keeps user executables and their installed runtimes visible read-only, with writable Cargo/cache scratch", async (ctx) => {
      const env = guard(ctx);
      const cargoBin = join(env.home, ".cargo", "bin");
      const rustupBin = join(env.home, ".rustup", "toolchains", "test", "bin");
      const localBin = join(env.home, ".local", "bin");
      const pythonBin = join(env.home, ".local", "share", "uv", "python", "test", "bin");
      for (const dir of [cargoBin, rustupBin, localBin, pythonBin]) mkdirSync(dir, { recursive: true });
      // Deterministic executable fixtures reproduce rustup and uv's indirection
      // without requiring downloads or a particular installed language version.
      const rust = join(rustupBin, "rustc");
      const python = join(pythonBin, "python");
      writeFileSync(rust, "#!/bin/sh\nprintf RUST_OK\n", { mode: 0o755 });
      writeFileSync(python, "#!/bin/sh\nprintf PYTHON_OK\n", { mode: 0o755 });
      const cargo = join(cargoBin, "cargo");
      writeFileSync(cargo, `#!/bin/sh\nset -e\nmkdir -p "$HOME/.cargo/registry" "$HOME/.cache/tool"\nprintf lock > "$HOME/.cargo/.package-cache"\nprintf cache > "$HOME/.cargo/registry/cache"\nprintf cache > "$HOME/.cache/tool/cache"\nexec ${JSON.stringify(rust)}\n`, { mode: 0o755 });
      symlinkSync(python, join(localBin, "python"));
      const command = `${JSON.stringify(cargo)} && ${JSON.stringify(join(localBin, "python"))}`;
      expect(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" })).toBe("RUST_OKPYTHON_OK");
      const lock = join(env.home, ".cargo", ".package-cache");
      const cache = join(env.home, ".cargo", "registry", "cache");
      const pipCache = join(env.home, ".cache", "tool", "cache");
      for (const file of [lock, cache, pipCache]) rmSync(file);
      const credentials = join(env.home, ".cargo", "credentials.toml");
      writeFileSync(credentials, SEED);
      expect(readFileSync(credentials, "utf8")).toBe(SEED);
      const r = await sandboxed("bubblewrap", `${command} && test -f ${JSON.stringify(lock)} && test ! -e ${JSON.stringify(credentials)}`, env.workdir);
      expect(r.error).toBeNull();
      expect(r.stdout).toBe("RUST_OKPYTHON_OK");
      for (const file of [lock, cache, pipCache]) expect(existsSync(file)).toBe(false);
      for (const dir of [cargoBin, localBin, pythonBin, rustupBin]) {
        const target = join(dir, "write-control");
        writeFileSync(target, "host");
        expect(readFileSync(target, "utf8")).toBe("host");
        const denied = await sandboxed("bubblewrap", `printf changed > ${JSON.stringify(target)}`, env.workdir);
        expect(denied.error).not.toBeNull();
        expect(readFileSync(target, "utf8")).toBe("host");
      }
    });

    it.for(["home", "parent"])("keeps config and Cargo credentials masked for a %s workspace", async (scope, ctx) => {
      const env = guard(ctx);
      const cwd = scope === "home" ? env.home : join(env.home, "..");
      const secrets = [
        join(env.home, ".config", "gh", "hosts.yml"),
        join(env.home, ".cargo", "credentials.toml"),
        join(env.home, ".npm", "private-cache"),
        join(env.home, ".cache", "private-cache"),
      ];
      mkdirSync(join(env.home, ".config", "gh"), { recursive: true });
      const cargoBin = join(env.home, ".cargo", "bin");
      mkdirSync(cargoBin, { recursive: true });
      const executable = join(cargoBin, "agav-fixture");
      writeFileSync(executable, "#!/bin/sh\nprintf TOOLCHAIN_OK\n", { mode: 0o755 });
      const writes = [".config", ".cargo", ".npm", ".cache"].map(dir => join(env.home, dir, `sandbox-${scope}`));
      for (const secret of secrets) {
        writeFileSync(secret, SEED);
        expect(execFileSync("cat", [secret], { encoding: "utf8" })).toBe(SEED);
      }
      for (const target of writes) {
        writeFileSync(target, "host-control");
        expect(readFileSync(target, "utf8")).toBe("host-control");
        rmSync(target);
      }
      expect(execFileSync(executable, [], { encoding: "utf8" })).toBe("TOOLCHAIN_OK");
      const command = [
        ...secrets.map(secret => `test ! -e ${JSON.stringify(secret)}`),
        ...writes.map(target => `printf scratch > ${JSON.stringify(target)}`),
        JSON.stringify(executable),
      ].join(" && ");
      const result = await sandboxed("bubblewrap", command, cwd);
      expect(result.error).toBeNull();
      expect(result.stdout).toBe("TOOLCHAIN_OK");
      for (const target of writes) expect(existsSync(target)).toBe(false);
      for (const secret of secrets) expect(readFileSync(secret, "utf8")).toBe(SEED);
    });

    it.for([".ssh", ".aws", ".gnupg"])("keeps %s masked when the workspace is HOME or inside credentials", async (dir, ctx) => {
      const env = guard(ctx);
      const work = join(env.home, dir, "checkout");
      mkdirSync(work, { recursive: true });
      const secret = join(work, "secret");
      writeFileSync(secret, SEED);
      expect(execFileSync("cat", [secret], { encoding: "utf8" })).toBe(SEED);
      const parent = await sandboxed("bubblewrap", `test ! -e ${JSON.stringify(secret)} && echo MASKED`, env.home);
      expect(parent.error).toBeNull();
      expect(parent.stdout).toBe("MASKED\n");
      // The final credential mask hides the nested checkout itself: chdir must
      // fail closed rather than restoring a credential directory for the command.
      const nested = await sandboxed("bubblewrap", "echo WORKLOAD_STARTED; cat secret", work);
      expect(nested.error).not.toBeNull();
      expect(nested.stdout).not.toContain("WORKLOAD_STARTED");
      expect(nested.stdout).not.toContain(SEED);
    });

    it("masks a seeded credential file with tmpfs (control: host CAN read it)", async (ctx) => {
      const env = guard(ctx);
      expect(readFileSync(env.secret, "utf8")).toBe(SEED);

      const r = await sandboxed(
        "bubblewrap",
        `cat ${JSON.stringify(env.secret)} 2>/dev/null && echo DID_READ || echo MASKED; echo DONE`,
        env.workdir,
      );
      expect(r.stdout).toContain("DONE");
      // tmpfs overlay means the seeded file is simply not there inside the sandbox.
      expect(r.stdout).not.toContain(SEED);
      expect(r.stdout).not.toContain("DID_READ");
      expect(r.stdout).toContain("MASKED");
    });

    it("does not persist writes to the masked credential directory on the host", async (ctx) => {
      const env = guard(ctx);
      const target = join(env.home, ".ssh", "injected.key");
      const r = await sandboxed("bubblewrap", `printf x > ${JSON.stringify(target)} 2>/dev/null; echo DONE`, env.workdir);
      expect(r.stdout).toContain("DONE");
      // Even if the write "succeeds" against the tmpfs, it must NOT land on the host.
      expect(existsSync(target)).toBe(false);
    });

    it("mounts $HOME read-only outside the writable carve-outs (control: host CAN write there)", async (ctx) => {
      const env = guard(ctx);
      // Positive control: the target is genuinely host-writable.
      const control = join(env.writableOutside, "host-control.txt");
      writeFileSync(control, "host");
      expect(readFileSync(control, "utf8")).toBe("host");

      const forbidden = join(env.writableOutside, "sandboxed.txt");
      const r = await sandboxed("bubblewrap", `printf x > ${JSON.stringify(forbidden)} 2>/dev/null && echo WROTE_HOME || echo RO_HOME`, env.workdir);
      expect(r.stdout).not.toContain("WROTE_HOME");
      expect(existsSync(forbidden)).toBe(false);
    });

    it("mounts the rest of the filesystem read-only (system write restriction)", async (ctx) => {
      const env = guard(ctx);
      // Control: /etc exists and is a normal, non-tmpfs host path the ro-bind covers.
      const r = await sandboxed("bubblewrap", `printf x > /etc/agav-sbx-${process.pid} 2>/dev/null && echo WROTE_ETC || echo RO_ETC`, env.workdir);
      expect(r.stdout).not.toContain("WROTE_ETC");
      expect(existsSync(`/etc/agav-sbx-${process.pid}`)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Docker: networking is always isolated (--network=none), regardless of policy.
  // Runs wherever a Docker daemon is reachable; otherwise a visible skip.
  // -------------------------------------------------------------------------
  describe.runIf(platform() !== "win32")("Docker network + process isolation", () => {
    let active = false;
    let root: string;
    const guard = (ctx: TestContext) => {
      if (!active) ctx.skip("docker daemon unavailable here; runs where Docker is present");
    };
    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "agav-sbx-dk-"));
      // The first container run pulls node:22-slim; the hook gets a generous
      // timeout so a cold image cache does not look like "docker unavailable".
      active = await backendApplies("docker", root);
    }, 180_000);
    afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

    for (const streaming of [false, true]) {
      it(`does not retry a workload exiting 7 on the host (streaming: ${streaming})`, async (ctx) => {
        // POSIX-only (the enclosing suite excludes Windows). This tests workload
        // failure, not failure to establish isolation. CI requires this entire
        // Docker suite on Linux; unavailable Docker must never count as a pass.
        const hostDir = realpathSync(mkdtempSync(join(tmpdir(), "agav-fallback-control-")));
        const marker = join(hostDir, "retried");
        const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
        // hostDir is a separate fixture, NOT inside root (the /workspace bind).
        // The same command creates a marker on the host but cannot see hostDir in
        // the container. Keep its nonzero exit identical in both environments.
        const command = `if [ -d ${quote(hostDir)} ]; then printf retried > ${quote(marker)}; fi; printf 'WORKLOAD_STARTED\\n'; exit 7`;
        try {
          const control = spawnSync("/bin/sh", ["-c", command], {
            cwd: root, encoding: "utf8", timeout: 5000,
          });
          expect(control.error).toBeUndefined();
          expect(control.status).toBe(7);
          expect(control.stdout).toBe("WORKLOAD_STARTED\n");
          expect(readFileSync(marker, "utf8")).toBe("retried");
          rmSync(marker);
          expect(existsSync(marker)).toBe(false);

          guard(ctx);
          const output: Buffer[] = [];
          const result = await runInSandbox({
            command, cwd: root, forceBackend: "docker", ...RUN,
            ...(streaming ? { onOutput: (chunk: Buffer, stream: "stdout" | "stderr") => {
              if (stream === "stdout") output.push(chunk);
            } } : {}),
          });
          // Daemon/launch/mount errors and timeouts cannot satisfy these checks.
          expect(streaming ? Buffer.concat(output).toString() : result.stdout).toBe("WORKLOAD_STARTED\n");
          if (streaming) expect(result.error?.message).toBe("Command exited with code 7");
          else expect(result.error).toMatchObject({ code: 7 });
          // The positive control proves a retry would create this file, regardless
          // of what backend label runInSandbox attaches to the result.
          expect(existsSync(marker)).toBe(false);
        } finally {
          rmSync(hostDir, { recursive: true, force: true });
        }
      }, 40_000);
    }

    it("denies all outbound network (--network=none)", async (ctx) => {
      guard(ctx);
      // Prove the network namespace is actually absent by enumerating the
      // container's own interfaces with Node (no external host, no DNS, no remote
      // service that could flake). --network=none leaves ONLY loopback; a normally
      // networked container also has an ethernet interface (eth0).
      const probe =
        "const n=require('os').networkInterfaces();" +
        "console.log('IFACES:'+Object.keys(n).sort().join(','));";

      // Positive control: the SAME probe with default networking must show a
      // non-loopback interface — otherwise "only lo" below would prove nothing.
      const control = dockerRunDefault(`node -e ${JSON.stringify(probe)}`);
      const controlIfaces = (/IFACES:(.*)/.exec(control.stdout)?.[1] ?? "").split(",").filter(Boolean);
      expect(control.code).toBe(0);
      expect(controlIfaces.some((i) => i !== "lo")).toBe(true); // control really has a network

      // Through the production sandbox (--network=none): only loopback remains.
      const r = await sandboxed("docker", `node -e ${JSON.stringify(probe)}`, root);
      expect(r.error).toBeNull();
      const ifaces = (/IFACES:(.*)/.exec(r.stdout)?.[1] ?? "").split(",").filter(Boolean);
      expect(ifaces.length).toBeGreaterThan(0);          // probe ran
      expect(ifaces.every((i) => i === "lo")).toBe(true); // no non-loopback interface exists
    }, 90_000);

    it("confines the filesystem to the mounted workspace (host root not writable)", async (ctx) => {
      guard(ctx);
      const r = await sandboxed(
        "docker",
        "printf y > /workspace/in-ws.txt && echo WROTE_WS && (printf x > /etc/agav-docker-probe 2>/dev/null && echo WROTE_ETC || echo RO_ETC)",
        root,
      );
      // The container's own /etc is ephemeral, but it is not the host's — prove
      // the workspace write lands on the host while the container root does not.
      expect(r.stdout).toContain("WROTE_WS");
      expect(existsSync(join(root, "in-ws.txt"))).toBe(true);
      expect(existsSync("/etc/agav-docker-probe")).toBe(false);
    }, 40_000);

    it("applies the configured memory limit (concrete resource restriction)", async (ctx) => {
      guard(ctx);
      // Prove --memory=512m actually took effect by reading the cgroup limit the
      // container sees. Removing --memory from runDocker would make this fail
      // (cgroup v2 reports "max"; v1 reports the host's huge default). 512 MiB =
      // 536870912 bytes.
      const read =
        "cat /sys/fs/cgroup/memory.max 2>/dev/null || " +         // cgroup v2
        "cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null"; // cgroup v1
      const r = await sandboxed("docker", read, root);
      expect(r.error).toBeNull();
      const limit = Number(r.stdout.trim().split(/\s+/)[0]);
      expect(Number.isFinite(limit)).toBe(true);
      expect(limit).toBe(512 * 1024 * 1024);
    }, 40_000);

    it("runs under an explicit non-default UID mapping (not ambient container root)", async (ctx) => {
      guard(ctx);
      // Control: WITHOUT production's `-u uid:gid`, this image defaults to running
      // as root (uid 0). This both proves the default and makes the sandboxed
      // assertion meaningful (removing -u would regress to this).
      const control = dockerRunDefault("id -u");
      expect(control.code).toBe(0);
      expect(Number(control.stdout.trim())).toBe(0); // default container user IS root

      const r = await sandboxed("docker", "id -u", root);
      expect(r.error).toBeNull();
      const inContainerUid = Number(r.stdout.trim().split(/\s+/)[0]);

      if (dockerIsRootless()) {
        // True rootless Docker: production omits `-u`, so the container runs as its
        // own root (0) which the daemon maps to the unprivileged host user — not a
        // host-root escape. Accept 0 only under verified rootless.
        expect(inContainerUid).toBe(0);
      } else {
        // Rootful daemon: production passes `-u <hostuid>:<hostgid>`, so the
        // container must NOT be root and must equal the host uid. Dropping `-u`
        // from runDocker would make this 0 (matching the control) and fail here.
        const hostUid = process.getuid?.() ?? -1;
        expect(inContainerUid).not.toBe(0);
        expect(inContainerUid).toBe(hostUid);
      }
    }, 90_000);
  });

  // -------------------------------------------------------------------------
  // Windows: no OS sandbox exists; the contract is "fail safe to unsandboxed",
  // never "pretend to sandbox". This must hold on the real platform.
  // -------------------------------------------------------------------------
  describe.runIf(platform() === "win32")("Windows (no OS sandbox)", () => {
    it("auto-detects backend 'none' rather than claiming a sandbox", () => {
      expect(detectSandboxBackend()).toBe("none");
    });

    it("still refuses a model-driven explicit 'none' override without the user opt-out", async () => {
      await expect(
        runInSandbox({ command: "echo hi", cwd: process.cwd(), forceBackend: "none", ...RUN }),
      ).rejects.toThrow(/Sandbox bypass denied/i);
    });

    it("runs commands through the automatic unsandboxed fallback", async () => {
      const marker = join(tmpdir(), `agav-win-sbx-${process.pid}.txt`);
      try {
        const r = await runInSandbox({ command: `echo win-ok> ${JSON.stringify(marker)}`, cwd: tmpdir(), ...RUN });
        expect(r.backend).toBe("none");
        expect(r.error).toBeNull();
        expect(existsSync(marker)).toBe(true);
      } finally {
        if (existsSync(marker)) rmSync(marker, { force: true });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Platform-independent: the enforcement DECISION cannot be bypassed by model
// input. These run everywhere (no backend application required).
// ---------------------------------------------------------------------------
describe("sandbox bypass is refused regardless of OS", () => {
  const prev = process.env.AGAV_NO_SANDBOX;
  beforeAll(() => { delete process.env.AGAV_NO_SANDBOX; });
  afterAll(() => { if (prev === undefined) delete process.env.AGAV_NO_SANDBOX; else process.env.AGAV_NO_SANDBOX = prev; });

  it("rejects forceBackend 'none' before spawning anything when the user has not opted out", async () => {
    await expect(
      runInSandbox({ command: "echo hi", cwd: tmpdir(), forceBackend: "none", ...RUN }),
    ).rejects.toThrow(/Sandbox bypass denied/i);
  });

  it.each(["invalid", "", "SEATBELT", "shell"])("rejects the unknown backend %p", async (backend) => {
    await expect(
      runInSandbox({ command: "echo hi", cwd: tmpdir(), forceBackend: backend as SandboxBackend, ...RUN }),
    ).rejects.toThrow(/sandbox/i);
  });

  it("writes nothing to disk when a bypass is refused", async () => {
    const marker = join(tmpdir(), `agav-bypass-${process.pid}.txt`);
    if (existsSync(marker)) rmSync(marker, { force: true });
    await expect(
      runInSandbox({ command: `printf x > ${JSON.stringify(marker)}`, cwd: tmpdir(), forceBackend: "none", ...RUN }),
    ).rejects.toThrow();
    expect(existsSync(marker)).toBe(false);
  });
});
