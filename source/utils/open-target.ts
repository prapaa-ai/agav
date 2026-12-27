import { access, constants, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { openExternal } from "./open-external.js";
import { checkPathBoundary } from "./path-guard.js";

const execFileAsync = promisify(execFile);

export interface OpenFileRequest {
  kind: "file";
  absPath: string;
  line?: number;
  col?: number;
}

export interface OpenUrlRequest {
  kind: "url";
  url: string;
}

export type OpenRequest = OpenFileRequest | OpenUrlRequest;

export interface OpenOutcome {
  ok: boolean;
  /** One line describing what happened, for the system-message feedback channel. */
  message: string;
}

/** Schemes ever allowed to reach an external opener. Everything else is refused outright. */
const ALLOWED_URL_SCHEMES = new Set(["http:", "https:"]);

/** VS Code family CLIs to probe, in preference order — plain `code` first since remote windows prepend their shim to PATH. */
const VSCODE_CLI_CANDIDATES = ["code", "cursor", "windsurf", "codium", "code-insiders"];

let cachedVsCodeCli: string | null | undefined;

/** Reset the memoised VS Code CLI probe (for tests). */
export function resetVsCodeCliCacheForTests(): void {
  cachedVsCodeCli = undefined;
}

async function commandExists(bin: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === "win32" ? "where" : "which", [bin], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect an available VS Code family CLI on PATH, memoised for the process
 * lifetime (the set of installed CLIs cannot change mid-session).
 */
async function findVsCodeCli(): Promise<string | null> {
  if (cachedVsCodeCli !== undefined) return cachedVsCodeCli;
  for (const bin of VSCODE_CLI_CANDIDATES) {
    if (await commandExists(bin)) {
      cachedVsCodeCli = bin;
      return bin;
    }
  }
  cachedVsCodeCli = null;
  return null;
}

/**
 * Whether we're running inside VS Code's integrated terminal (or a fork of
 * it). Every other `VSCODE_*` env var is stripped from the child process
 * environment by the shell-integration script, so `TERM_PROGRAM` is the only
 * reliable signal — and every fork (Cursor, Windsurf, VSCodium, Insiders)
 * reports the same value, so the actual editor is identified by which CLI
 * binary exists on PATH instead.
 */
function isVsCodeTerminal(): boolean {
  return process.env["TERM_PROGRAM"] === "vscode";
}

/** Whether a GUI is reachable to open something in. Refusing here avoids `xdg-open`'s TTY-browser fallback chain. */
function hasGui(): boolean {
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
}

function isCI(): boolean {
  return Boolean(process.env["CI"]) || !process.stdout.isTTY;
}

/** Split a $BROWSER command without invoking a shell; quotes group arguments and `%s` is replaced with the URL. */
function parseBrowserCommand(value: string): string[] | null {
  const args: string[] = [];
  const tokens = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([^\s"']+)/g;
  let match: RegExpExecArray | null;
  let end = 0;
  while ((match = tokens.exec(value))) {
    if (value.slice(end, match.index).trim()) return null;
    args.push((match[1] ?? match[2] ?? match[3] ?? "").replace(/\\([\\"'])/g, "$1"));
    end = tokens.lastIndex;
  }
  return args.length > 0 && !value.slice(end).trim() ? args : null;
}

/** Detect whether we're inside WSL with a reachable Windows interop layer (not an SSH session). */
async function detectWsl(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  if (process.env["SSH_CONNECTION"] || process.env["SSH_TTY"]) return false;
  if (!process.env["WSL_DISTRO_NAME"] && !process.env["WSL_INTEROP"]) return false;
  try {
    await access("/mnt/c", constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Extension allow-list before handing a local file to the OS opener — `xdg-open` dispatches on MIME and would run a `.desktop` file's `Exec=` line. */
const INERT_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".tif", ".tiff",
  ".pdf", ".txt", ".md", ".json", ".yaml", ".yml", ".csv", ".tsv", ".log",
  ".html", ".htm", ".css", ".py", ".rb", ".go", ".rs", ".java", ".c", ".cc", ".cpp", ".h", ".hpp",
  ".sh", ".bash", ".zsh", ".toml", ".ini", ".xml", ".doc", ".docx", ".ppt",
  ".pptx", ".xls", ".xlsx", ".mp3", ".mp4", ".mov", ".wav", ".zip", ".tar",
  ".gz",
]);

/**
 * Source-code extensions that must open in an editor, never via the OS
 * opener. `.ts` is the trap: the OS MIME database maps it to `video/mp2t`
 * (MPEG Transport Stream), so `xdg-open`/`open` hand it to the media player
 * instead of an editor. The same ambiguity applies to the other JS/TS
 * extensions, so all of them take the editor path.
 */
const EDITOR_EXTENSIONS = new Set([
  ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
]);

function extOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot).toLowerCase();
}

async function openWithVsCode(cli: string, absPath: string, line?: number, col?: number): Promise<boolean> {
  const target = line !== undefined
    ? `${absPath}:${line}${col !== undefined ? `:${col}` : ""}`
    : absPath;
  try {
    await execFileAsync(cli, line !== undefined ? ["-r", "-g", target] : ["-r", absPath], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function openWsl(target: string): Promise<boolean> {
  if (await commandExists("wslview")) {
    try {
      await execFileAsync("wslview", [target], { timeout: 10_000 });
      return true;
    } catch {}
  }
  try {
    const { stdout } = await execFileAsync("wslpath", ["-w", target], { timeout: 5_000 });
    const winPath = stdout.trim();
    await execFileAsync("explorer.exe", [winPath], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Open a file in an editor or the OS default app, or a URL in the browser,
 * following the open ladder from the design: `$BROWSER` (URLs only) → refuse
 * in CI/containers/non-TTY → VS Code (`code -r -g`) → WSL → platform opener →
 * refuse if there's no GUI to hand it to.
 *
 * Every branch that actually spawns something is delegated to `openExternal`,
 * which carries the Windows/no-GUI/absolute-path hardening — this function
 * only decides *what* to spawn and applies the higher-level policy (scheme
 * allow-list, extension allow-list, path boundary check).
 */
export async function openTarget(request: OpenRequest): Promise<OpenOutcome> {
  if (request.kind === "url") {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return { ok: false, message: `Cannot open: "${request.url}" is not a valid URL.` };
    }
    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
      return { ok: false, message: `Cannot open: scheme "${parsed.protocol}" is not allowed.` };
    }

    const browserOverride = process.env["BROWSER"];
    const browserCommand = browserOverride && parseBrowserCommand(browserOverride);
    if (browserCommand) {
      try {
        const hasUrlPlaceholder = browserCommand.some((argument) => argument.includes("%s"));
        const browserArgs = browserCommand.slice(1).map((argument) => argument.replaceAll("%s", request.url));
        if (!hasUrlPlaceholder) browserArgs.push(request.url);
        await execFileAsync(browserCommand[0]!, browserArgs, { timeout: 10_000 });
        return { ok: true, message: `Opened ${request.url} via $BROWSER.` };
      } catch {
        // Fall through to the platform opener.
      }
    }

    if (isCI()) {
      return { ok: false, message: `No GUI detected — copy this link: ${request.url}` };
    }

    const ok = await openExternal(request.url);
    return ok
      ? { ok: true, message: `Opened ${request.url} in your browser.` }
      : { ok: false, message: `Could not open ${request.url} — no browser available.` };
  }

  // kind === "file"
  const absPath = isAbsolute(request.absPath) ? request.absPath : resolve(request.absPath);

  const boundaryError = await checkPathBoundary(absPath, "read");
  if (boundaryError) {
    return { ok: false, message: `Cannot open: ${boundaryError}` };
  }

  let resolvedPath: string;
  try {
    // Re-resolve immediately before dispatching to an external opener so a
    // symlink swap after the policy check cannot redirect the open target.
    resolvedPath = await realpath(absPath);
  } catch {
    return { ok: false, message: `Cannot open: file no longer exists (${absPath}).` };
  }
  if (resolvedPath !== absPath) {
    const resolvedBoundaryError = await checkPathBoundary(resolvedPath, "read");
    if (resolvedBoundaryError) {
      return { ok: false, message: `Cannot open: ${resolvedBoundaryError}` };
    }
  }

  if (isCI()) {
    return { ok: false, message: `No GUI detected — copy this path manually: ${absPath}` };
  }

  const ext = extOf(resolvedPath);
  const inVsCodeTerminal = isVsCodeTerminal();
  if (inVsCodeTerminal) {
    const cli = await findVsCodeCli();
    if (cli && await openWithVsCode(cli, resolvedPath, request.line, request.col)) {
      return { ok: true, message: `Opened ${resolvedPath} in VS Code.` };
    }
  }

  // JS/TS source files go to an editor, never the OS opener: the OS MIME
  // database maps `.ts` to `video/mp2t` (MPEG Transport Stream, launching a
  // media player) and Windows maps `.js` to Windows Script Host. Try an
  // installed VS Code-family CLI when a GUI (or WSL host) is reachable;
  // otherwise refuse cleanly so callers like openFileOrPreview fall back to
  // the in-document text preview.
  if (EDITOR_EXTENSIONS.has(ext)) {
    if (!inVsCodeTerminal && (hasGui() || await detectWsl())) {
      const cli = await findVsCodeCli();
      if (cli && await openWithVsCode(cli, resolvedPath, request.line, request.col)) {
        return { ok: true, message: `Opened ${resolvedPath} in VS Code.` };
      }
    }
    return {
      ok: false,
      message: `No editor available to open ${resolvedPath} (refusing to pass "${ext}" to the OS opener).`,
    };
  }

  if (await detectWsl()) {
    if (await openWsl(resolvedPath)) {
      return { ok: true, message: `Opened ${resolvedPath}.` };
    }
  }

  if (!hasGui()) {
    return { ok: false, message: `No GUI detected — copy this path manually: ${resolvedPath}` };
  }

  if (ext && !INERT_EXTENSIONS.has(ext)) {
    return { ok: false, message: `Cannot open: "${ext}" files are not in the allow-list of safe types to hand to the OS.` };
  }

  const ok = await openExternal(resolvedPath);
  return ok
    ? { ok: true, message: `Opened ${resolvedPath}.` }
    : { ok: false, message: `Could not open ${resolvedPath} — no default app available.` };
}
