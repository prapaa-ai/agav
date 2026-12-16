---
title: Cursor Embedded Terminal and Headless Agav
description: Run interactive and headless Agav from Cursor's embedded terminal, with checks to verify
guideLevel: advanced
order: 13
---

# Cursor Embedded Terminal and Headless Agav

This guide documents a walkthrough for running Agav inside Cursor's embedded terminal pane, covering both the interactive terminal user interface (TUI) and headless CLI commands.

The interactive mouse-selection and copy/paste check was performed on Windows with Agav v0.3.0 and passed. Other interactive checks and headless execution have not been fully verified. Their individual statuses and observed results are documented below. The exact Cursor version has not yet been recorded.

## Scope and boundaries

- **Terminal compatibility:** This walkthrough covers executing Agav inside Cursor's integrated terminal window (`xterm.js` pseudoterminal).
- **Not native IDE integration:** Running Agav in the terminal is not an IDE extension, editor plugin, Codex integration, or host bridge protocol. Approval delegation, editor selection handoffs, and bidirectional IDE communication are separate architectural efforts.
- **No special flags needed:** Agav requires no special switches or modifications to run inside Cursor. Standard terminal conventions apply.

---

## 1. Prerequisites and environment setup

Before starting, ensure:
1. **Cursor installed:** Cursor IDE (based on the VS Code / `xterm.js` terminal engine).
2. **Agav installed and configured:** `agav` is available in your shell `PATH`, and your provider API key (e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) or local Ollama endpoint is configured.
3. **Repository root:** Open your project folder in Cursor so that the integrated terminal opens at the repository root.

To open Cursor's embedded terminal:
- Press <kbd>Ctrl</kbd> + <kbd>`</kbd> (Windows / Linux) or <kbd>Cmd</kbd> + <kbd>`</kbd> (macOS).
- Confirm your working directory matches the project root:
  ```bash
  pwd
  # On Windows PowerShell:
  Get-Location
  ```

---

## 2. Interactive TUI walkthrough

Run Agav interactively from the embedded terminal:

```bash
agav
```

Agav renders the Ink-based terminal user interface, including the banner, status line, and input prompt.

### Observable checks in Cursor

The table records the results of the interactive checks performed in Cursor. Checks that have not been performed are marked **UNVERIFIED**.

| Check | Procedure | What to look for | Status |
| --- | --- | --- | --- |
| **Input after idle** | Leave the terminal idle for 30–60 seconds, then type a prompt. | The terminal retains raw mode. Keystrokes register immediately without latency or duplicated characters. | **UNVERIFIED** |
| **Panel resize** | Drag the Cursor terminal pane boundary or toggle panel maximization. | Agav coalesces window resize events (`SIGWINCH`) and cleanly redraws the message list and input prompt to fit the new dimensions without overlapping lines. | **UNVERIFIED** |
| **Mouse selection** | Selected transcript text by dragging with the mouse, used Cursor's terminal context menu, and copied and pasted the selection into Notepad. | Text selection and copy/paste worked successfully in Cursor's integrated terminal. | **PASS** |
| **Turn cancellation** | While Agav is streaming a response or tool call, press <kbd>Esc</kbd>. | Agav cancels the active turn, preserves any applied changes, and restores the interactive input prompt without exiting the session. | **UNVERIFIED** |
| **Clean exit** | Type `/exit` and press <kbd>Enter</kbd> (or press <kbd>Ctrl</kbd> + <kbd>C</kbd> with no text selected). | Agav cleans up temporary session state, restores standard terminal settings (cursor visibility and raw mode), and returns you cleanly to Cursor's shell prompt. | **UNVERIFIED** |

---

## 3. Headless CLI walkthrough

Cursor's integrated terminal can also run Agav headlessly for scripting or background tasks without entering the full-screen interactive UI. Use the `agav run` allowlist below for a review-only command.

**Headless test results:** Headless execution was attempted on Windows using Agav v0.3.0 from `C:\Users\samic\Downloads\agav`, but a successful run could not be completed.

- The inline `--permission` example returned `Invalid JSON in --permission / AGAV_PERMISSION`.
- PowerShell successfully parsed the permission JSON.
- The `AGAV_PERMISSION` environment-variable attempt proceeded to model execution but returned HTTP 410 because the configured model `meta/muse-glimmer-30b` had reached end of life.
- An NVIDIA model attempt returned HTTP 400 with `DEGRADED function cannot be invoked`.
- An OpenAI model attempt returned HTTP 401 because the configured API key was rejected.

No successful headless response, tool execution, stdout/stderr capture, or successful exit status was recorded. The permission allowlist behavior remains **UNVERIFIED**.
### Review-only command (`agav run`)

Run a read-only investigation with write operations blocked:

```bash
agav run --permission '{"*":"deny","read_file":"allow","list_directory":"allow","grep_search":"allow","find_files":"allow"}' "review recent changes in the working directory"
```

- **Working directory:** The headless process runs in the directory from which its shell was launched. The directory used for this guide's checks was not recorded.
- **Permissions:** The `--permission` allowlist (`{"*":"deny","read_file":"allow","list_directory":"allow","grep_search":"allow","find_files":"allow"}`) blocks file edits and shell commands. `--deny-writes` is not currently applied in headless mode.

### Pipe mode with stdout / stderr separation (`agav -P`)

Headless pipe mode is implemented to separate output streams. The example below has not been executed in Cursor:

```bash
agav -P "summarize the README file in three bullet points" > summary.txt
```

**Not a review-only command.** `agav -P` does not enforce read-only permissions. Headless pipe mode automatically accepts tool calls by default, and it does not support `--permission` or `AGAV_PERMISSION`.

The following points describe how `agav -P` is implemented. They are not output captured from a Cursor run. No stdout, stderr, or exit status has been recorded for the example above.

- **Standard output (`stdout`):** The implementation writes only the model's textual response here, so it can be piped or redirected.
- **Standard error (`stderr`):** The implementation writes tool progress, warnings, and errors here, separate from `stdout`. Token usage is written only when `--trajectory <path>` is set.
- **Exit status:** The implementation returns `0` when the run completes successfully and a non-zero status on an execution error. That status has not been observed for this example.

### Headless execution characteristics

Keep in mind the following when running headless commands in Cursor:
- Headless mode constructs the built-in tool registry directly. It does not load the plugins, MCP servers, or named agents that interactive sessions load.
- Headless mode has no interactive UI and no approval prompts (no model picker and no session browser).
- Tool calls are automatically accepted by default. Restrict `agav run` with `--permission` or `AGAV_PERMISSION`. `agav -P` does not support these restrictions. `--deny-writes` is not currently applied in headless mode.

---

## 4. Troubleshooting in Cursor

These host behaviors have not been recorded in Cursor. Check them while running the walkthrough; do not treat them as guaranteed.

- **Terminal colors or glyphs:** **UNVERIFIED.** Confirm whether this Cursor terminal shows 24-bit color and UTF-8. If icons or braille characters in the startup banner look irregular, try a font with Unicode symbols (for example JetBrains Mono, Fira Code, or Cascadia Code).
- **Hyperlinks:** **UNVERIFIED.** Confirm whether Cursor turns visible URLs into clickable links. Agav itself formats Markdown links as `label (URL)`, as documented in [Troubleshooting](/reference/troubleshooting), so the URL text is what to open if the host does not make it a link.
