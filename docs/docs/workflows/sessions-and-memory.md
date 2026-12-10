---
title: Sessions and Memory
description: Resume conversations, branch investigations, compact context, and preserve project knowledge
order: 3
---

# Sessions and Memory

## Saved sessions

| Command | Intent |
| --- | --- |
| `agav --resume` | Open an interactive picker for a saved session at startup. |
| `agav --resume <id>` | Resume a saved session by exact ID or unique prefix. An ambiguous prefix is rejected; use a longer ID or open the picker. |
| `agav --name <title>` | Start a new interactive session with an initial name. |
| `agav sessions show <id-or-prefix>` | Show saved session metadata without resuming it. |
| `agav sessions export <id-or-prefix\|--all> [-o <path>] [--sanitize] [--format jsonl\|openai]` | Export saved sessions as distillation JSONL or strict OpenAI SFT JSONL. |
| `agav sessions delete <id>` | Delete a saved session by ID or unique prefix (alias: `rm`). |
| `/resume [id]` | List saved sessions, or resume one by ID or prefix match. |
| `/history [list]` | Browse saved sessions; use `list` for plain text. |
| `/history list --limit <count>` | Limit the plain-text list (most recently updated first) to a positive integer count. |
| `/history list --provider <name> --model <id>` | Filter saved sessions by exact provider and full model ID (case-insensitive for the model). Combine either filter with `--limit` to cap results after filtering. |
| `/history list --full-ids` | Show complete session IDs instead of the first eight characters. Combines with `--limit`, `--provider` and `--model`. |
| `/search <query>` | Find saved sessions that match `<query>`. |
| `/name <name>` | Give the active session a recognizable name. |
| `/clear` or `/new` | Start a clean chat while keeping saved sessions. |
| `/export [json\|jsonl\|openai\|--full] [sanitize\|--sanitize] [--branch-only]` | Export the conversation as Markdown, JSON, or tool-calling JSONL, optionally limited to the active branch or with best-effort redaction. |
| `/exit` | Save the current session and exit. |

Agav auto-saves interactive conversations after each completed turn under `~/.agav/history`. To keep a task executing after closing the UI, set `backgroundJobsEnabled: true` in global config before submitting it and use `/detach` or the configurable `detachSession` shortcut (default Ctrl+D); see [Detached sessions](/features/detached-sessions). The resume picker also includes live runtimes and their pending approval counts. Workers checkpoint visible conversation history and token usage; live and saved session totals include subagent and skill usage. Resuming observes that progress without replaying the task.

Ordinary `/exit` or Ctrl+C requests durable, generation-bound cancellation of a selected worker; Esc requests cancellation without leaving Agav when no focused UI consumes it. Cancellation is asynchronous, not proof that all effects stopped. Switching sessions or unmounting the presentation does not cancel execution or answer approvals. There is no separate public session stop command; resume and interrupt instead.

> **Windows:** `~/.agav/` paths resolve to `%USERPROFILE%\.agav\`.

`agav --resume` opens a picker listing all saved sessions, with the total count shown in the header. You can move the selection with `↑/↓`, `j/k`, or the mouse wheel, or click a row to resume it. Press `Enter` to resume the selected session, `D` to delete saved or terminal sessions (not active workers), `M` or `R` to rename active or terminal sessions, `N` to start a new session instead of resuming one (`Ctrl+N` also works while typing in the search bar), and `Esc` or `q` to cancel. When the terminal is tall enough, a preview below the list shows the highlighted session's last prompt and the start of its last reply, each cut to two lines. In the rename view, type the new name and press `Enter` to save, or press `Esc` to cancel and return to the list without renaming.

Filter the picker by session name with `/` or a click in its search bar. While search is focused, `Enter` or `Esc` finishes editing the search without resuming a session or closing the picker. Outside search, `Tab` cycles project scope, `s` toggles updated/created sorting, and `a` cycles all/running/needs-approval status filters. The running filter includes workers waiting for approval; an approval banner highlights sessions needing a decision. This name filter is separate from `/search`, which searches saved messages, names, and titles.

Note: resuming a session created with `--max-turns` keeps the session's own history but the turn cap is reapplied to each new prompt.

A session also remembers its permission mode. If you changed the mode mid-session with [`/permission`](/reference/slash-commands) (for example escalating to `auto-accept` or tightening to `deny-writes`), resuming restores that saved mode rather than the configured launch default. An explicit `-c permissionMode=...` (or `--config permissionMode=...`) at startup overrides the saved mode. Dedicated `--auto-accept` (`-y`) or `--deny-writes` flags take precedence over `-c`, regardless of argument order, and an organization minimum is always enforced. See [Security → Changing the mode during a session](/reference/security#changing-the-mode-during-a-session).

Unsent composer text is saved with the session too. If you exit, detach, or switch sessions with a draft in the composer, resuming that session restores the draft with the caret at its end. Only sessions that already have saved history keep a draft. Attachment labels are dropped from the saved draft, text carrying an Agav API key is never saved, and the saved draft is cleared once you send or empty it.

`/resume` opens the same interactive picker in newest-first order. If a prefix matches multiple sessions, `/resume <prefix>` lists up to 10 full IDs and titles so you can choose one without loading a session. `/search` performs a case-insensitive substring search across saved names, titles, message text, and string tool results. It returns up to 10 matching sessions and up to 3 snippets per session, with each match highlighted (bracketed when color is off). Each result ends with a `/resume <id-prefix>` line using the shortest prefix of at least eight characters that is unambiguous among resumable sessions; run it inside Agav, or use the prefix with `agav --resume <id-prefix>` from your shell.

The footer shows the saved session name when set. Run `/status` for the full session ID and available saved title.

## Export a conversation

```text
/export                  Markdown preview
/export --full           Markdown with complete retained tool text
/export --full --sanitize Complete retained tool text with best-effort redaction
/export json             Structured JSON
/export jsonl            Distillation JSONL with available reasoning
/export openai           Strict OpenAI SFT JSONL without reasoning
/export sanitize         Markdown with best-effort redaction
/export json sanitize    JSON with best-effort redaction
/export jsonl sanitize   JSONL with best-effort redaction
/export --branch-only    Markdown of messages added to the active branch
/export json --branch-only JSON of messages added to the active branch
/export jsonl --branch-only JSONL of messages added to the active branch
```

You can also export saved sessions in batch or headless runs directly from the CLI:

```text
agav sessions export <id-or-prefix>                 # Print distillation JSONL to stdout
agav sessions export --all -o dataset.jsonl         # Export all saved sessions (1 per line)
agav sessions export --all -o upload.jsonl --sanitize --format openai
agav run "Fix tests" --export-jsonl run.jsonl       # Distillation format
agav run "Fix tests" --export-openai upload.jsonl   # Strict OpenAI SFT format
```

`sanitize` and `json`/`jsonl`/`openai` work in either order; `--sanitize` is an alias for `sanitize`.
`--full` is for Markdown only. It includes complete retained tool input and result text, but not images or opaque provider metadata. JSON and JSONL already retain tool text and do not accept `--full`.

Use `/help export` or `/export --help` for usage. Unknown options produce an error
without creating a file. `/export` can run while Agav is working (with no pending
attachments). It exports a snapshot of the committed, retained conversation at
dispatch time, excluding in-flight streaming output and tool results not yet
committed. It does not wait for the active turn to finish.

Interactive exports are saved in the working directory with the extension `.md`, `.json`, or `.jsonl`.
Sanitized filenames include `-sanitized`. Existing files are never overwritten;
collisions get a numeric suffix. The command reports the saved path or a useful
failure message. New files request owner-only read/write permissions on POSIX;
this does not configure Windows ACLs. Empty or internal-only conversations do not
create files. Export never changes the active conversation or saved history.

By default, Markdown retains the existing readable layout, with previews of tool inputs
(200 characters) and results (500 characters). JSON preserves the full retained
message structure, text, and tool activity without those additional preview limits.
Both exclude agent-injected internal prompts while preserving actual user messages.

`--branch-only` skips messages copied into the active branch by `/branch`.
It works with Markdown, JSON, `--full` Markdown, and `--sanitize`. Markdown includes
the branch session ID in the header. JSON sets `scope` to `"branch-only"` and includes
`sessionId`. Root sessions, older branches without recorded fork metadata, and
branches with no new retained messages produce a message instead of a file.
Review exports before sharing because new replies can still quote earlier context.

Markdown and JSON exports cover the **retained conversation**, not a complete session archive. For a one-shot CLI run instead, see [Trajectory export](/workflows/non-interactive#trajectory-export).
Context management may already have trimmed tool results or replaced old messages
with a summary. Export cannot recover discarded content; a known compaction is
reported in command feedback and JSON metadata. Expanded file attachments and
per-turn environment context may be present in JSON, even when the terminal shows
only a shorter display label.

### JSON format

The UTF-8 file is indented JSON with a trailing newline:

```json
{
  "schemaVersion": 1,
  "model": "example-model",
  "provider": "openai",
  "exportedAt": "2026-10-25T06:00:00.000Z",
  "scope": "retained-conversation",
  "compacted": false,
  "sanitized": false,
  "tokenUsage": {
    "inputTokens": 120,
    "outputTokens": 30,
    "cacheReadTokens": 10,
    "cacheWriteTokens": 2
  },
  "omissions": { "imagePayloads": 0, "providerMetadata": 0 },
  "messages": [
    { "role": "user", "content": [{ "type": "text", "text": "Hello" }] }
  ]
}
```

- `model` and `provider` identify the current selection. `tokenUsage`, when
  available, contains tracked session totals, potentially spanning model switches
  and messages no longer retained. It is not usage per exported message. Missing
  usage is omitted, not estimated.
- `compacted` records known conversation compaction. `false` does not guarantee
  that no tool results have been trimmed.
- `messages` preserve order and roles, with `content` blocks for text, tool calls,
  tool results, and images. Tool call/result IDs, names, structured inputs, error
  flags, and nested `toolResultContent` are retained. Optional `displayText`,
  `sourceText`, and `invocationReason` describe presentation and invocation.
- Unsanitized JSON includes available base64 `imageData` and media/dimension
  metadata; image-heavy exports can be large. Sanitized JSON replaces image bytes
  with `imageDataOmitted: true`, retains media/dimension metadata, and reports the
  omitted payload count. Images are not reopened, uploaded or analyzed.
- Opaque provider replay metadata is excluded in either mode; `omissions.providerMetadata`
  counts blocks where it was removed. The file is for reading and processing, not
  a provider replay checkpoint or an import/resume guarantee.

### Training JSONL: distillation vs. OpenAI SFT

Both formats write one record per session and skip sessions with no trainable assistant turn. With `--all`, skipped sessions are reported on stderr. Headless runs without a target leave the destination unchanged.

- **Distillation** (`/export jsonl`, `--format jsonl`, or `--export-jsonl`) uses OpenAI-style tool calls and adds `reasoning_content` when available. This extended format is **not** the upload format for OpenAI supervised fine-tuning.
- **OpenAI SFT** (`/export openai`, `--format openai`, or `--export-openai`) omits reasoning and tool-message names, and ends at the last assistant target. A final observed tool call can itself be the target. Choose this format for an OpenAI upload.

Example distillation record:

```json
{"messages":[{"role":"system","content":"You are Agav..."},{"role":"user","content":"Inspect a.ts"},{"role":"assistant","reasoning_content":"Let me read a.ts first.","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"a.ts\"}"}}]},{"role":"tool","tool_call_id":"call_1","name":"read_file","content":"export const x = 1;"},{"role":"assistant","reasoning_content":"Looks clear.","content":"a.ts exports x = 1."}],"tools":[{"type":"function","function":{"name":"read_file","description":"Read a file","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}}]}
```

- Both include the recorded system prompt and tool definitions when available. Distillation includes only reasoning text or summaries the provider actually returned; hidden reasoning cannot be recovered.
- JSONL uses the recorded pre-compaction transcript, including for worker-backed and resumed sessions. Older sessions saved before transcript checkpoints were introduced can contain only retained messages.
- Dangling unanswered `tool_calls` and orphaned `tool_result` blocks are dropped automatically before generating training targets. Reused call IDs are matched to their own turn.
- With `sanitize` / `--sanitize`, best-effort redaction runs across system prompt, tool schemas, user text, `reasoning_content`, assistant text, tool arguments, and tool results, and base64 image payloads are omitted.

### Sanitization limits

Sanitization runs locally before writing, across message text, display/source
text, nested tool inputs/results, and included textual metadata. The original
conversation remains unchanged, and no raw intermediate export is written.
The same rules apply to Markdown and JSON; Markdown redaction happens before
preview truncation.

Supported rules mask recognizable `sk-`, GitHub `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`
and `github_pat_` tokens (at least eight token characters after the prefix), bearer
credentials, and string values assigned to recognizable credential names such as
`apiKey`, `api_key`, `access_token`, `refresh_token`, `auth_token`, `token`, `password`,
`client_secret`, and `Authorization`. Common underscore-prefixed environment names
such as `OPENAI_API_KEY` are recognized too. The replacement is `***REDACTED***`.
Terminal presentation controls are removed before matching, and the current
user's home path is shortened to `~` at path boundaries, including Windows
separator and case variants. Ordinary long strings and hashes are not automatically
treated as secrets.

**Review before sharing.** This is a best-effort aid, not a guarantee: arbitrary
secrets, PII, encoded credentials, unsupported formats, secrets in object keys,
and other users' paths can remain. Object keys and non-string values are preserved.
Image contents cannot be inspected by text redaction, so image payloads are omitted
from sanitized JSON. A successful sanitized export does not certify that it is
safe to publish.

## Fork a conversation with `/branch`

| Command | Intent |
| --- | --- |
| `/branch` | List branches in the active conversation's lineage. |
| `/branch <name>` | Fork the active conversation, save the fork as `<name>`, and switch to it. |

Use a branch when you want to explore a different solution without losing the current conversation. The new conversation keeps the context up to the fork point, then develops independently.

```text
/branch try-postgres
```

`/branch <name>` saves a fork from the active conversation and switches to it. Run bare `/branch` to list branches in the current conversation lineage. Unrelated saved sessions are not included; use `/resume` for those.

A practical pattern is to branch before a risky refactor, compare the result with the original approach, and resume whichever conversation you want to continue.

## Context compaction

| Command | Intent |
| --- | --- |
| `/compact [instructions]` | Summarize older conversation context now to make room for continued work. Optional instructions say what the summary must keep, e.g. `/compact keep the API design decisions`. |
| `/context` | Show the estimated current context-window occupancy: system prompt, tools, skills, MCP, and messages. |
| `/context --json` | Return numeric context-window totals and component counts, without cumulative session totals. |
| `/usage` | Show the session's recorded token totals and estimated cumulative input by component across its requests. |

Agav automatically compacts long histories and preserves a summary of important decisions, paths, bugs, and preferences. Run `/compact` to force compaction. Use `/context` to see what the context window currently holds. Its Used and Free rows are an estimate of current occupancy, not cumulative token usage. The session totals it also lists add up every request in the session, so they can exceed the context window. While a turn is running, `/context` is a snapshot of committed messages and excludes the output still being generated. When a compaction summary exists, press `Ctrl+O` in the UI to show or hide it.

Switching models with `/model`, `/fast`, or `/deep` warns when the conversation already fills 80% or more of the new model's known context window, and suggests `/compact`.

`/context` answers what the window holds now; `/usage` answers where the session's tokens went. Below the recorded totals, `/usage` estimates cumulative input by component from the content Agav sent with each request, so a tool result resent on three requests counts three times, even after compaction removes it from view. The breakdown is saved with the session as numbers only. A session saved before `/usage` existed reports its breakdown as unavailable, or as incomplete once new requests are added, rather than reconstructing it from the current transcript.

If Agav asks for the context window of an unlisted model, enter the known count in tokens. You can paste a comma-grouped count such as `32,768`, or press Esc to use the displayed default.

## Project memory

| Command | Intent |
| --- | --- |
| `/remember <text>` | Save `<text>` as a durable project memory. |
| `/memory list [--type user\|feedback\|project\|reference]` | List the project's saved memories, optionally filtered by type. |
| `/memory add <text>` | Save `<text>` as a project memory. |
| `/memory search <query>` | Find saved memories whose name, description, or content contains `<query>`, ignoring case. |
| `/memory show <name>` | Print one memory in full by exact name. |
| `/memory rename <old-name> <new-name>` | Change the stored name without changing the type, description, or content. |
| `/memory delete <memory name>` | Remove the saved memory named `<memory name>`. |
| `/memory path` | Show the active project's memory directory. |
| `/forget` | List the saved memories. |
| `/forget <memory name>` | Remove the saved memory named `<memory name>`. |
| `/memory clear` | Remove every memory for the active project. |

Memories persist facts that should survive sessions, such as user preferences, corrections, project decisions, and references. They are scoped by Git repository root when available, otherwise by the current working directory. Agav stores them under `~/.agav/projects/<hash>/memory/` and injects them into the system prompt on later turns. `/status` shows how many memories are saved and lists the global and project instruction files in use, with their paths and sizes, without printing their contents.

```text
/remember Use pnpm for this repository.
/memory list
/memory add The API response shape is externally versioned.
/forget
/forget <memory name>
```

The model can also call `save_memory` when it detects durable context. Replace `<memory name>` with the name shown by `/forget` or `/memory list`; for example, `/forget prefer-pnpm`. Use `/memory clear` only when you intend to remove all memories for the project.
