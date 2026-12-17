import { DEFAULT_KEYBINDINGS, formatKeybinding, formatUsableKeybinding, type Keybindings } from "../config/keybindings.js";
import { agavHomePath } from "./shell-hints.js";
import { formatKeys, getKeyLabelStyle } from "./key-labels.js";
import { detectSandboxBackend, getSandboxName } from "./sandbox.js";

const HINTS = [
  "/undo reverts the last file change",
  "/fast switches to a lightweight model",
  "/deep switches to a powerful model",
  "/branch forks a new session from the current session",
  "/export json saves structured chat; add sanitize for best-effort redaction",
  "/watch auto-runs commands on file changes",
  "/compact frees up context space",
  "/remember saves notes across sessions",
  "/resume loads a previous session",
  "{key:tab} auto-completes slash commands",
  "--auto-accept skips all confirmations",
  "--deny-writes blocks file changes",
  "--resume picks up a previous session",
  "--name <title> names a new session at startup",
  "--search enables the web search tool for the session",
  "{key:backspace} removes pasted attachments",
  "!command runs a shell command and adds output to context",
  "AGAV.md in your project adds custom instructions",
  "{agavHome}plugins loads custom tools",
  "{agavHome}config.json stores your settings",
  "Press [A]lways during confirmation to auto-accept all",
  "/model shows or changes the current model",
  "/status shows session, model, permissions, directory, and usage at a glance",
  "/keys lists keyboard shortcuts — /keys <text> filters them",
  "/permission switches between ask, auto-accept, and deny-writes — it sticks on resume",
  "/customize shows, hides, and reorders footer segments",
  "/voice dictates an editable prompt with offline transcription",
  "/branch lists conversation forks or creates one with a name",
  "/forget removes a saved memory",
  "Web search runs without confirmation",
  "Edit diffs show before you approve",
  "Sessions auto-save after each exchange",
  "/ps asks a side question while the agent is working",
  "/plan shows progress on the current task plan",
  "/debug shows internal state, sandbox, and diagnostics",
  "/skills lists installed skills — /skills marketplace to browse more",
  "/skills info <name> shows skill usage stats and traces",
  "/skills disable <name> turns off a skill — even bundled ones",
  "/loop 5m <prompt> repeats a prompt on an interval",
  "/loop stop cancels the active loop",
  "/schedule add \"0 9 * * *\" <prompt> creates a persistent cron task",
  "/schedule list shows all scheduled tasks",
  "/job manages long-running background jobs (enable backgroundJobsEnabled)",
  "/effort minimal|low|medium|high|max controls reasoning depth",
  "Agav saves memories automatically when you share preferences or corrections",
  "Destructive commands (rm -rf, git push --force) are always blocked",
  "API keys are encrypted at rest in {agavHome}config.json",
  "{agavHome}skills stores installed skills — add your own SKILL.md",
  "/security-scan runs a security audit on the codebase",
  "/explain <file> explains code in plain language",
  "/diagnose helps find and fix bugs",
  "/steer <directive> nudges the agent with new context mid-session",
  "/steer list shows active steering directives",
  "/steer clear removes all steers",
  "/model opens an interactive model picker with live API fetch",
  "/git-commit generates a commit message from staged changes",
  "/open lists every attachment in the session and opens or previews one",
];

let lastIndex = -1;

export function getRandomHint(keybindings: Keybindings = DEFAULT_KEYBINDINGS, enhancedKeyboard = false, backgroundJobsEnabled = false): string {
  // An unbound action formats as "", and its hint is left out.
  const keyHint = (key: string, text: string) => (key ? [`${key} ${text}`] : []);
  const historyUp = formatKeybinding(keybindings, "historyUp");
  const historyDown = formatKeybinding(keybindings, "historyDown");
  const dynamicHints = [
    // Detaching a running turn to the background requires the background-jobs
    // subsystem, so only advertise it when that is enabled.
    ...(backgroundJobsEnabled
      ? keyHint(formatKeybinding(keybindings, "detachSession"), "detaches a running turn — the worker continues; resume with /resume")
      : []),
    // Terminals without an enhanced keyboard protocol cannot send Shift+Enter, so
    // hinting it there would send the user chasing a key that does nothing.
    ...keyHint(formatUsableKeybinding(keybindings, "newline", enhancedKeyboard), "for multiline input"),
    ...keyHint(historyUp && historyDown && `${historyUp}/${historyDown}`, "to recall previous messages"),
    ...keyHint(formatKeybinding(keybindings, "toggleToolDetail"), "expands tool output details"),
    ...keyHint(formatKeybinding(keybindings, "togglePlanDetail"), "shows the full plan while it runs"),
    ...keyHint(formatKeybinding(keybindings, "cancel"), "cancels a streaming response"),
    ...keyHint(formatKeybinding(keybindings, "retryLastTurn"), "retries the last prompt"),
    ...keyHint(formatKeybinding(keybindings, "toggleThinking"), "toggles thinking text visibility"),
    ...keyHint(formatKeybinding(keybindings, "togglePause"), "pauses or resumes streaming output"),
    // Seatbelt and Bubblewrap are POSIX-only, so Windows resolves to "none".
    // Stating the sandbox unconditionally would promise isolation we do not have.
    detectSandboxBackend() === "none"
      ? "No OS sandbox detected - shell commands run unsandboxed"
      : `Shell commands run inside an OS sandbox (${getSandboxName()})`,
  ];
  const mac = getKeyLabelStyle().platform === "mac";
  const platformHints = [
    // Cmd+V only reaches Agav in some macOS terminals; elsewhere Cmd does not exist.
    `${formatKeys("ctrl+v")} pastes an image from clipboard${mac ? ` (${formatKeys("cmd+v")} works in some terminals)` : ""}`,
    mac
      ? `${formatKeys("cmd+click")} (or ${formatKeys("ctrl+click")}) opens a file path, URL, or attachment tile`
      : `${formatKeys("ctrl+click")} opens a file path, URL, or attachment tile`,
  ];
  const hints = [
    ...HINTS.map((hint) => hint
      .replaceAll("{agavHome}", agavHomePath(""))
      .replace(/\{key:([^}]+)\}/g, (_match, key: string) => formatKeys(key))),
    ...platformHints,
    ...dynamicHints,
  ];
  let idx: number;
  do {
    idx = Math.floor(Math.random() * hints.length);
  } while (idx === lastIndex && hints.length > 1);
  lastIndex = idx;
  return hints[idx]!;
}

export interface RetryEligibility {
  isLoading: boolean;
  hasPendingConfirmation: boolean;
  hasPendingRequest: boolean;
  hasActiveWorkflow: boolean;
  hasActiveShell: boolean;
  queueLength: number;
  promptLength: number;
  hasLastUserPrompt?: boolean;
}

export function canRetryLastTurn(state: RetryEligibility): boolean {
  return (
    !state.isLoading &&
    !state.hasPendingConfirmation &&
    !state.hasPendingRequest &&
    !state.hasActiveWorkflow &&
    !state.hasActiveShell &&
    state.queueLength === 0 &&
    state.promptLength === 0 &&
    (state.hasLastUserPrompt ?? true)
  );
}

export function formatRetryErrorHint(keybindings: Keybindings = DEFAULT_KEYBINDINGS): string {
  const key = formatKeybinding(keybindings, "retryLastTurn");
  return key ? `${key} to retry` : "";
}
