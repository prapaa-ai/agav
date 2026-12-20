---
title: Cloud sessions
description: Run remote coding tasks on Agav Cloud, stream SSE progress, approve tool calls, and apply unified diffs locally
order: 10
---

# Cloud sessions

`agav cloud` runs coding tasks on a hosted or self-hosted **Agav Cloud** server (`/api/v1/*`) instead of your local machine. It packs your current working tree into a `.tar.gz` archive (respecting `.gitignore`), streams live SSE output, prompts inline for tool approvals, and lets you inspect or apply the resulting unified diff locally with `git apply`.

This is distinct from [Detached sessions](/features/detached-sessions), which run in a local worker process on your own machine.

## Authentication and server resolution

`agav cloud` reuses your enterprise sign-in automatically — no separate login command is needed:

```bash
agav login --control-plane https://cloud.yourcorp.com --auth-code
```

`agav login` stores the OIDC or SAML-brokered identity token encrypted at rest in `~/.agav/enterprise/policy.json` (and removes it on `agav logout`).

- **Server URL precedence**: `--server <url>` &rarr; `AGAV_CONTROL_PLANE` &rarr; enrolled `controlPlane` &rarr; built-in hosted default. HTTPS is required outside loopback (`http://127.0.0.1`, `http://localhost`).
- **Bearer token precedence**: `AGAV_CLOUD_TOKEN` environment variable (useful for CI/scripts) &rarr; encrypted `idToken` from `~/.agav/enterprise/policy.json`. Passing `--token` on the command line is rejected so credentials never enter shell history.

## Start a remote task

```bash
agav cloud run "Fix the failing auth tests and explain the root cause"
```

What `agav cloud run` does:

1. Resolves your target project (`--project <slug|id>`, or auto-selected when you belong to a single project) and active agent (`--agent <slug|id>`, or the first active agent).
2. Creates a remote session via `POST /api/v1/projects/{project_id}/sessions`.
3. Unless `--no-sync` is passed, packs the current directory into a POSIX USTAR `.tar.gz` archive (max 20 MiB):
   - Inside a Git repository, uses `git ls-files --cached --others --exclude-standard` so `.gitignore` rules are respected and untracked source files are included.
   - Outside a Git repository, walks files while skipping `.git`, `node_modules`, `.venv`, `dist`, `build`, and similar generated directories.
   - Excludes `.git/` and symlinks automatically to match server-side archive validation.
   - Uploads via `POST /api/v1/projects/{project_id}/sessions/{session_id}/workspace/sync`. If the server runs with `SANDBOX_BACKEND=none` (`404`), Agav logs a note and continues without workspace sync.
4. Streams live `text/event-stream` events from `POST /api/v1/projects/{project_id}/sessions/{session_id}/messages`:
   - `assistant.delta` streams directly to stdout.
   - `tool.started`, `tool.completed`, and `tool.denied` print concise status lines to stderr.
   - `interrupt.requested` pauses and prompts inline on an interactive TTY (`Approve? [y/N]:`), sending your decision via `POST /api/v1/projects/{project_id}/runs/{run_id}/interrupts/{interrupt_id}/respond` and resuming the SSE stream.
5. Prints the session ID, run ID, and follow-up `diff` / `apply` commands.

### Non-interactive (CI / headless) approvals

If a mutating tool triggers `interrupt.requested` when stdin is not a TTY, `agav cloud run` prints the `run` and `interrupt` IDs and exits with code **`2`** so a human can review and approve the pending tool call in the server's `/console` Approvals Inbox.

## Inspect and apply remote changes

```bash
# Show changed files and unified git diff from the session's sandbox
agav cloud diff <session-id>

# Fetch the unified diff and apply it atomically to your local repo (git apply)
agav cloud apply <session-id>
```

`agav cloud diff` prints changed file statuses to stderr and the raw unified patch to stdout, so you can pipe or redirect it cleanly (`agav cloud diff <session-id> > changes.patch`).

## Manage sessions, approvals, and runs

```bash
agav cloud sessions              # List remote sessions in the project
agav cloud approvals             # List pending tool-approval interrupts in the project
agav cloud cancel <run-id>       # Cancel an active remote run
```

## Options

| Option | Description |
| --- | --- |
| `--server <url>` | Agav Cloud base URL override |
| `--project <slug\|id>` | Target project slug or UUID (optional when you have one project) |
| `--agent <slug\|id>` | Target agent slug or UUID (`run` only) |
| `--title <text>` | Optional remote session title (`run` only) |
| `--no-sync` | Skip packing and uploading the local workspace archive (`run` only) |
| `-h`, `--help` | Show `agav cloud` usage help |

All `agav cloud` commands reject `-c`/`--config` session overrides and enforce `redirect: "error"` on every HTTP request.
