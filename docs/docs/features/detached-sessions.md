---
title: Detached sessions
description: Leave an interactive task running locally, resume its progress, and answer pending approvals
order: 8
---

# Detached sessions

**Detach** closes the terminal UI without cancelling the interactive task that its worker is executing. The worker keeps the conversation, model loop, and pending tool approvals alive on your machine. Return later with `agav --resume <session-id>` to see progress or answer an approval.

This is different from simply saving a conversation: a saved transcript preserves history, while a detached session has a live process continuing the current turn. It is also different from a [background job](/features/background-jobs), which runs a shell command such as a dev server or watcher rather than an agent conversation.

## Enable before starting a task

Merge this setting into `~/.agav/config.json`, then start Agav:

```json
{ "backgroundJobsEnabled": true }
```

`backgroundJobsEnabled` defaults to `false` and is the only flag needed to enable worker-owned ordinary interactive turns and detaching. Enable it **before submitting the task**; `/detach` does not migrate an already-running in-process turn into a worker. See [Configuration](/reference/configuration) for config precedence and Windows paths.

With `backgroundJobsEnabled: true`, ordinary interactive prompts start execution in a supervised worker after initial preparation, even while you are still watching the terminal. Detaching disconnects that presentation; it does not restart the task or run a second copy. Initial context and plan preparation happen before worker ownership is established. **Ctrl+D** works as soon as the worker is ready. When `backgroundJobsEnabled` is enabled, randomized status-bar tips can include a detach hint using your configured shortcut; you do not need to wait for that hint.

## Detach and return

1. Start `agav` in your project and submit an ordinary task, for example: “Investigate the failing build and propose a fix.”
2. Once the worker is ready, type `/detach`, or press **Ctrl+D**. Agav exits the UI and prints:

   ```text
   Session <session-id> is running in the background. Resume with: agav --resume <session-id>
   ```

3. Keep that ID. From your shell, return with the printed command, replacing `YOUR_SESSION_ID` below with the actual ID:

   ```sh
   agav --resume YOUR_SESSION_ID
   ```

   In Windows PowerShell, use the same command with the actual ID and no angle brackets:

   ```powershell
   agav --resume YOUR_SESSION_ID
   ```

You can also run `agav --resume` to open the picker at startup, or `/resume` inside Agav. `/resume <id>` selects a session directly; ID prefixes are supported, but the full printed ID avoids choosing the wrong session.

**The detach shortcut works at a live worker’s approval prompt too.** It leaves the request pending; it is not Yes, No, or Always. Use it when the confirmation owns input and you cannot type `/detach`. The configurable `detachSession` action defaults to **Ctrl+D**. **Ctrl+X is not detach**: at an approval prompt it cuts selected feedback text, and in the composer it starts the Ctrl+X Ctrl+E editor chord. **Ctrl+Q is not detach**: it opens the request queue when requests are queued, or exits while idle with an empty prompt.

Detaching continues the **current worker-owned turn**, not an unattended stream of future chat requests. Unsent drafts and requests in the terminal queue are not handed off to the worker. A draft left in the composer is saved with the session's history, when the session has saved history, and restored in the composer when you resume. The UI’s `/loop`, `/watch`, and `/schedule` triggers do not continue after it closes.

## Status and session management

The resume picker includes live runtimes as well as saved conversations, even before their first completed-turn history save. Runtime rows display the state and pending approval count, for example `[needs-approval · 1 pending]`.

| State | Meaning |
| --- | --- |
| `starting` | Worker execution is being established. |
| `running` | The worker is executing the turn. |
| `needs-approval` | One or more operations are waiting for your decision. |
| `completed` | The turn finished. Resume to review it or submit another prompt. |
| `failed` | Execution failed; resume to inspect the recorded conversation and error. |
| `interrupted` | Execution ended without recording normal completion. |
| `cancelled` | A terminal cancellation state, if present. |

Select with **↑/↓**, **j/k**, the mouse wheel, or a click; press **Enter** to resume. **M** or **R** renames both active and terminal sessions. Enter saves the new name; Esc cancels renaming. **D** deletes saved conversations and terminal runtimes only; deletion is unavailable for `starting`, `running`, and `needs-approval` sessions. Deleting history is not a way to stop a worker. Press `/` or click the search bar to filter by session name, **Tab** to cycle project scope, **s** to toggle updated/created sorting, and **a** to cycle all/running/needs-approval filters. The running filter includes workers waiting for approval. An approval banner highlights sessions needing a decision. While search is focused, **Enter** or **Esc** leaves search editing without resuming or closing the picker.

The worker checkpoints conversation progress and token usage, making recorded messages and usage visible when you resume, including through saved history. Live and saved session totals include subagent and skill usage. The UI observes those checkpoints rather than writing over the worker’s transcript.

Successive ordinary turns keep the same session ID. A new turn has a new internal execution generation; you do not need to track that value or change the resume command. While the current worker is active, wait for completion or answer its approval rather than trying to start a competing turn in the same conversation.

## Approvals while detached

In `ask` mode, an operation that needs confirmation waits for a **durable approval**. Closing the UI neither approves nor denies it. Resume the session, review the displayed tool name, inputs, diff, and warnings, and choose Yes or No in the confirmation UI. The live worker then continues the same pending invocation; it does not replay the task from the beginning.

This applies to ordinary tools and to tools used by model-delegated subagents, skills, and service agents. Background-job actions requested by the model also keep their separate approval requirements. A detached session can therefore be alive but waiting rather than making progress.

Detaching does **not** change the permission mode, widen tool access, or bypass an organization permission floor. `deny-writes` remains restrictive; `auto-accept` remains subject to policy. An Always choice cannot loosen an organization floor, and it does not turn the separate background-job policy into blanket consent. Explicit-approval-only operations still require explicit approval.

## Security and process lifetime

- **Local, not cloud execution.** The worker runs as a local process under your OS account. Closing the Agav UI is supported; laptop sleep, logout, reboot, power loss, process cleanup, or losing provider/network access are not guarantees of continued execution. Suspension can pause work and disrupt connections.
- **Supervisor isolation is not tool isolation.** The background-job supervisor launches the session worker outside the shell sandbox (`isolation: none`). Inside the worker, tool execution still enforces its permission and sandbox requirements, including required-sandbox policy. Detaching is not a sandbox bypass. A shell command explicitly launched through `run_background_job` is a separate, unsandboxed background job.
- **Credentials and overrides use a private launch path.** Workers reload trusted configuration and selected provider environment variables. Registered `-c`/`--config` overrides also propagate through a private launch environment, using effective values so dedicated flags still take precedence. The override payload is not stored in command arguments or durable runtime metadata and is consumed before tools launch; organization policy still applies. Unregistered transient credential changes that differ from reloadable credentials remain refused. Stored endpoint choices cannot silently redirect current credentials after routing policy changes.
- **Durable state is not a replay engine.** Runtime state, events, and approvals live under `~/.agav/session-runtimes`, with supervisor state under `~/.agav/background-jobs`. A dead worker cannot resume its JavaScript promises. Agav does not automatically replay uncertain tool calls or restart that execution when you reopen the session. When a cancellation is pending and the owner is confirmed dead, Agav can mark the turn interrupted; it does not overwrite a recorded completion or assume death when owner identity cannot be verified.

## Supported paths and limitations

Detaching is for **worker-owned ordinary interactive turns**. It is unavailable while disabled, before worker preparation finishes, or after the turn is terminal. Direct slash-command skill invocations and direct named/service-agent submissions use different execution paths and are not made detachable by this flag. This differs from a normal prompt whose model delegates to a skill, subagent, or service agent inside its worker.

**Steering is supported while attached to a live worker, including after resuming.** Use `/steer <directive>` to redirect the main agent at its next safe step within the same turn. In a live subagent inspector, it targets only that child; main-agent directives are not inherited by children. Worker delivery uses a durable inbox bound to the current execution and recipient, unlike the foreground in-memory directive list. Bare `/steer`, `list`, `remove`, and `clear` are unavailable while worker-attached or in a subagent inspector. See [Planning and Steering](/workflows/planning-and-steering#steering).

**Pause remains unsupported for worker-owned turns.** Foreground in-process turns retain pause controls. Steering does not interrupt an already-running tool or undo its effects.

Use the documented `--resume` and `/resume` entry points to observe and answer a session. There is no separate public session `attach`, `approve`, `list`, or `stop` command to substitute for this flow. To interrupt a worker, resume it and use the ordinary interrupt controls described below.

## Detach versus cancellation

Only `/detach` or the configured `detachSession` shortcut intentionally exits the UI while leaving the worker running. Ordinary `/exit` and Ctrl+C exit **request cancellation** of the selected worker-owned turn; the cancel action (Esc by default) requests cancellation while keeping Agav open. Ctrl+C still copies an active Agav text selection instead of exiting. Esc can instead dismiss an overlay, deny a tool confirmation, or target a focused subagent; return to the overview to cancel the parent turn.

The cancellation request is durable and bound to the current execution generation, so it cannot cancel a later turn in the same session. It is **not synchronous termination**: the worker must observe the request and settle its tools. Do not treat an exit, acknowledgement, or terminal status as proof that every process or external effect stopped. Already-applied edits are not rolled back; inspect the workspace and remote services before retrying.

Switching sessions or unmounting the presentation only disconnects observation; neither requests cancellation nor answers pending approvals. These presentation changes are not substitutes for an explicit interrupt.

If launch admission is uncertain (for example, a response was lost), Agav retains worker ownership fail-safe rather than starting a competing local loop. Resume to inspect the same execution; do not delete ownership records to force a retry. A definite launch failure is recorded as terminal and leaves the terminal UI usable for another prompt rather than permanently busy.

## Do and don't

**Do:**

- Enable `backgroundJobsEnabled: true` and configure credentials before the task starts.
- Detach once the worker is ready, save the exact resume command, and check the picker for pending approvals.
- Review each approval and inspect the workspace before asking for follow-up work after an interruption.
- Keep the machine awake, connected, and running if you need uninterrupted local execution.

**Don't:**

- Switch to `auto-accept` merely to make detaching work; `ask` is supported.
- Treat disconnecting, renaming, or deleting a session as approval or cancellation.
- Delete `~/.agav` runtime files, edit approval JSON, or kill supervisor/worker processes as a normal management workflow. That can destroy ownership evidence or interrupt work without knowing which side effects completed.
- Assume sleep/reboot recovery will safely replay a partially executed tool call.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Detach is disabled | Set `backgroundJobsEnabled: true` in global config, restart Agav, and start a new ordinary task. It cannot retrofit the current in-process execution. |
| “The current task is not owned by a background worker yet” | Wait for worker preparation to finish; a status-bar hint is not required. If detaching remains unavailable, check whether you invoked a skill or service agent directly. |
| “This session is no longer running” | The turn may have finished while you were detaching. Use `/resume` or `agav --resume` to inspect its terminal state. |
| Session appears stuck | Look for `needs-approval` and its pending count. Resume and explicitly approve or deny the displayed request. |
| “Background execution cannot reload this transient credential override” | Use the matching provider environment variable, global config, or a registered `-c` credential override, then start a new task. Unregistered transient credential changes cannot be transferred. |
| Worker failed or was interrupted | Resume to inspect the transcript/error and check the actual files or external effects before submitting follow-up instructions. Reopening observes recorded state; it does not resurrect a dead worker. |
| “Session execution changed” or a stale approval error | Select the session again in `/resume` to refresh its current execution and approval. Do not edit state files to force an old decision. |

See [Sessions and Memory](/workflows/sessions-and-memory) for saved history, naming, and exports, and [Background jobs](/features/background-jobs) for shell jobs and cron schedules.
