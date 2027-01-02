---
title: Slash Commands
description: Complete reference for Agav interactive commands
order: 3
---

# Slash Commands

Type `/` in an interactive session to autocomplete commands. Commands with a fixed set of values or subcommands, such as `/effort`, `/permission` and `/plan`, list them once the name is followed by a space: Tab completes the highlighted one without running the command, and so does Enter after you type part of it or move the highlight. Run `/help` to see the commands loaded in the current session, or `/help <command>` for detailed usage. Skills and MCP servers can add commands at runtime, so they are not listed individually here.

## Dispatch while busy

Built-in commands are grouped by when they dispatch while Agav is streaming, executing tools, or otherwise doing in-flight work:

| Behavior | Commands |
| --- | --- |
| Immediate | `/help`, `/keys`, `/exit`, `/detach`, `/loop`, `/steer`, `/context`, `/usage`, `/status`, `/name`, `/copy`, `/export`, `/open`, `/debug`, `/changelog`, `/remember`, `/forget` |
| Deferred until idle | `/clear`, `/new`, `/model`, `/effort`, `/permission`, `/resume`, `/history`, `/search`, `/search-history`, `/watch`, `/branch`, `/compact`, `/memory`, `/fast`, `/deep`, `/undo`, `/plan`, `/schedule`, `/job`, `/workflows`, `/skills`, `/agents`, `/agent`, `/mcp`, `/customize`, `/login`, `/logout` |
| Rejected while busy (never queued) | `/voice` |
| Immediate app handlers (outside the registry) | `/ps <question>`, `/queue`, `/queue retry` |

Deferral is **command-level, not argument-aware**: every form of a deferred command, including read-only subcommands or help arguments, waits until idle. For example, `/memory list` and `/memory path` defer just like `/memory add`; `/remember` and `/forget` remain immediate. Deferred commands enter the FIFO request queue for automatic execution when idle, even if generation is paused; they are not treated as direction for the paused turn. Use `/queue` to manage queued requests.

Ordinary immediate slash dispatch requires **no pending attachments**. With attachments, the command follows normal request serialization instead. `/voice` requires an idle prompt without attachments and rejects busy submissions rather than opening the microphone later.

`/exit` works mid-turn: it cancels a foreground in-process turn, requests durable, generation-bound cancellation of a worker-owned turn, and stops the repeating `/loop` before closing the terminal UI. Worker cancellation is asynchronous and does not undo side effects. Only `/detach` or the configured detach shortcut intentionally exits while leaving the worker running. See [Detached sessions](/features/detached-sessions). For a foreground in-process turn, use **Esc** to cancel without leaving Agav instead. **Ctrl+C** exits unless an Agav text selection is active, in which case it copies the selection.

## Chat and models

| Command | Purpose |
| --- | --- |
| `/help [command]` | List available commands or show detailed usage for one command, including `/ps`. |
| `/help --search <query>` | Find loaded commands by a literal phrase in their name or description, ignoring case. |
| `/help --category <name>` | List loaded commands in a built-in category, ignoring case. Omit the name to see available categories. |
| `/keys [filter]` | List every keyboard shortcut with its current keys and what it does, grouped by area. Bindings changed in `keybindings.json` are marked, and the file's path is shown at the end. A filter such as `/keys scroll` keeps the shortcuts whose action name, description, or keys contain it. See [Keybindings](/reference/keybindings). |
| `/clear`, `/new` | Start a clean chat without deleting saved sessions. |
| `/model [name]` | Open the model picker or switch to a specific model. In the picker, press Ctrl+Y to copy the highlighted model ID or drag to copy selected text. Each provider's model list is reused for 10 minutes within a session, also by `/model <name>`; press Ctrl+R in the picker to refetch the lists, and changed credentials or provider settings refetch automatically. Enter selects the model and switches provider when needed. If the conversation already fills 80% or more of the new model's known context window, the confirmation includes a warning to run `/compact`. |
| `/effort [minimal\|low\|medium\|high\|max]` | Show or set reasoning effort. Run bare `/effort` to open an interactive picker with the current level highlighted; without an interactive terminal it prints the current level. |
| `/cost-efficient [on\|off]` | Show, enable or disable cost-efficient (Lean) mode. `on` and `off` apply from the next turn and are saved as your default for future sessions; without a save they are session-only. The status bar shows **⚡ Lean** when on. |
| `/fast`, `/deep` | Switch to the current provider's fast or most capable model shortcut, or to the model set as `fastModel` or `deepModel` in the config. Vertex AI `/deep` requires location `global`, `us`, or `eu`; regional locations are rejected without changing the model or location. Like `/model`, warns when the conversation nearly fills or exceeds the new model's context window. |
| `/compact [instructions]` | Summarize older conversation content to free context-window space. Optional instructions say what the summary must keep, e.g. `/compact keep the API design decisions`. They only shape the summary; which messages are dropped does not change. |
| `/context` | Show the estimated current context-window occupancy: a breakdown for the system prompt, tools, MCP tools, skills, and messages, with Used and Free totals. While a turn is running, it excludes in-flight output. Session totals are cumulative across requests and can exceed the context window. |
| `/usage [--json]` | Show where this session's tokens went. Recorded provider totals for input, output, cache reads, and cache writes are listed separately, followed by an estimate of cumulative input by component: base system prompt and project instructions, skill catalog, loaded skill instructions, injected memory, built-in and MCP tool schemas, conversation text, tool results, and other. Estimates count the content Agav sent with each request, including content resent on later requests; they are not billing or cache figures. Subagents and background jobs are not included. |
| `/status` | Show session, model, permissions, working directory, and token usage at a glance. |
| `/permission [ask\|auto-accept\|deny-writes]` | Show the current permission mode, or change it for this session. Run bare `/permission` to open an interactive picker. The chosen mode persists for the session and is restored when you resume it. Organization policy may enforce a stricter minimum that cannot be loosened. Interactive sessions only. See [Security → Permission modes](/reference/security#permission-modes). |
| `/export [json\|--full] [sanitize\|--sanitize] [--branch-only]` | Write the retained conversation to a timestamped Markdown or JSON file. Add `--branch-only` to export messages added to the active conversation branch, `--full` for complete retained tool text in Markdown, or `sanitize` for best-effort redaction. See [export details](/workflows/sessions-and-memory#export-a-conversation). |
| `/copy [N]` | Copy an assistant response to the clipboard. With no argument, it copies the most recent response that contains text; `/copy 2` copies the second-most-recent. `N` must be a positive integer, and it counts only responses with text, so turns that only call tools or contain blank text are skipped. |
| `/copy prompt [N]` | Copy the Nth-most-recent user prompt (default: latest), preserving the original typed text when available. Internal and blank prompts are skipped. |
| `/copy code [N] [--response M]` | Copy a fenced code block from the latest assistant response. Defaults to its first block. `--response M` takes the block from the Mth-most-recent response instead, numbered as in `/copy M`, so `/copy code 2 --response 3` copies the second block of the third-most-recent response. |
| `/voice` | Dictate an editable prompt with offline Agav-managed native transcription; offers verified setup downloads and an idle prompt without attachments. See [Voice Input](/features/voice-input). |
| `/ps <question>` | Run a brief independent side query with read-only conversation context, without interrupting the active main task. It cannot use tools or plugins. |

## Sessions and workflow

| Command | Purpose |
| --- | --- |
| `/resume [id]` | Open the saved/live session picker or resume one by ID or prefix match, including worker progress and pending approvals. Navigate long lists with `Home`, `End`, `PgUp`, and `PgDn` (also while searching). An ambiguous prefix lists up to 10 matching IDs without loading a session. |
| `/history [list [--limit <count>]]` | Browse saved sessions, or list them in plain text with an optional limit. |
| `/detach` | Close the UI while the current worker-owned turn continues locally. Requires `backgroundJobsEnabled: true` before starting the task; the configurable `detachSession` shortcut (default Ctrl+D) also works at approval prompts. See [Detached sessions](/features/detached-sessions). |
| `/search [--limit N] [--titles-only] [--] <query>` | Search saved session messages, names, and titles. Shows up to 10 sessions by default; use `--limit` to show 1–100 (applied after filtering). `--titles-only` matches only saved names and titles without transcript snippets or message-match counts. Use `--` to treat the rest of the input as a literal query (e.g. `/search --titles-only release`, `/search --titles-only --limit 5 release`, `/search-history --limit=20 --titles-only deployment`, `/search -- --titles-only`). Alias: `/search-history`. |
| `/name <title>` | Give the current session a descriptive name. |
| `/branch [name]` | List branches in the current session lineage, or fork the current conversation into a named branch. |
| `/branch checkout <id>` | Switch to another saved branch of the current conversation by ID or unique prefix. |
| `/plan` | Show this session's plan and step progress. |
| `/plan list` | List every plan saved for the current project. |
| `/plan show <id>` | Show a saved plan's goal and steps by session ID or unambiguous prefix, without resuming that session. |
| `/plan <n> <status>` | Set step `<n>` to `pending`, `in_progress`, `done`, or `failed`. |
| `/plan clear` | Delete this session's plan. Use `no plan` in a prompt to skip automatic planning. |
| `/steer <directive>` | Redirect the main agent, or only the inspected subagent, at its next safe step in the same turn. Works while worker-attached, including after resume. Main directives are not inherited by children. Bare `/steer`, `list`, `remove <number>`, and `clear` manage foreground main directives only, not worker attachments or child inspectors. See [steering](/workflows/planning-and-steering#steering). |
| `/loop` | Show the active loop. `/loop <interval> <prompt>` repeats an agent prompt; intervals support `s`, `m`, and `h`. `/loop <prompt>` defaults to ten minutes, and `/loop stop` cancels it. |
| `/schedule`, `/schedule list` | Open the schedule manager or list saved tasks. Use `/schedule add "<five-field cron>" <prompt>` to create a task, or `enable`, `disable`, or `remove` with a task ID to manage it. |
| `/schedule update <id> [--cron "<five-field cron>"] [--prompt <text>]` | Change the cron expression, prompt, or both. At least one flag is required. Use the full ID or a unique prefix; exact matches take precedence, and ambiguous prefixes are rejected. See [Automation](/workflows/automation#schedule-persistent-tasks) for examples. |
| `/job` | Open the background-jobs manager (requires `backgroundJobsEnabled`). Subcommands: `list`, `poll <id>`, `log <id> [--stderr] [--tail N]`, `stop <id>`, `schedule list\|create\|revoke`, and `capabilities`. See [Background jobs](/features/background-jobs). |
| `/watch <path\|glob> <command>` | Run a shell command after matching files change. `/watch stop` cancels it; glob patterns are supported. |
| `/undo`, `/undo list`, `/undo show <n>` | Revert the most recent tracked file change (`write_file`, `edit_file`, or `edit_notebook`), inspect the current in-memory undo stack, or preview the diff that reverting entry `<n>` would apply. Unknown arguments show usage without changing files or consuming an undo entry. |

## Memory and skills

| Command | Purpose |
| --- | --- |
| `/memory`, `/memory list` | List project-scoped persistent memories. |
| `/memory add <text>` | Save a persistent memory. |
| `/memory search <query>` | Show memories whose name, description, or content contains the query, ignoring case, with an excerpt of each match. |
| `/memory show <name>` | Show the complete memory by its exact stored name. |
| `/memory delete <name>`, `/memory rm <name>` | Delete one memory by its listed name. |
| `/memory rename <old-name> <new-name>` | Rename one memory by its listed name, keeping its type, description, and content. |
| `/memory clear`, `/memory path` | Delete all project memories or show their storage directory. |
| `/remember <text>` | Shortcut for `/memory add <text>`. |
| `/forget [name]` | List memories when called without an argument, or delete a memory by name. |
| `/skills`, `/skills list` | List bundled, global, and project skills. |
| `/skills info <name>` | Show a skill's origin, invocation mode, tool policy, path, and usage statistics. |
| `/skills add <path\|url>` | Validate and install a skill from a local `SKILL.md` or trusted URL. Restart Agav to activate it. |
| `/skills marketplace [number]` | List available marketplace skills or install a numbered entry. |
| `/skills remove <name>`, `/skills rm <name>` | Remove an installed global skill. Bundled and project skills can't be removed — Agav points you to `/skills disable` instead. Restart Agav to apply the change. |
| `/skills disable <name>` | Turn a skill off without deleting it. Works on bundled skills, which are compiled into the binary and cannot be removed. Restart Agav to apply. |
| `/skills enable <name>` | Turn a previously disabled skill back on. Restart Agav to apply. |
| `/skills clear` | Remove all user-installed (global) skills. Bundled and project skills are unaffected. Restart Agav to apply. |
| `/<skill-name> [arguments]` | Invoke an installed user-callable skill. The exact command name comes from the skill's slug. |

## Agents

| Command | Purpose |
| --- | --- |
| `/agents` | Open the agent management TUI. `[1]` List tab shows installed agents with credentials status, enable/disable toggle, and config editor, including native-tool selection for editable native agents. `[2]` Marketplace tab browses, searches, and installs community agents. `[3]` Create tab lists user-created agents and templates, and opens a 5-step wizard to create or edit agents. |

## Appearance

| Command | Purpose |
| --- | --- |
| `/customize` | Open the customization interface to show, hide, and reorder footer (status bar) segments. Use the mouse wheel to move through entries, left-click an entry to open/select it, and left-click a checkbox to toggle it. Changes apply to the footer live and persist across sessions in the `statusBar` config field. If saving fails, a warning appears and the layout applies to this session only. Interactive terminal sessions only. |

## Integrations

| Command | Purpose |
| --- | --- |
| `/mcp`, `/mcp list` | List configured MCP servers and their connection state. |
| `/mcp tools <name>` | List the allowlist tool names and first-line descriptions for a connected MCP server (works mid-turn). |
| `/mcp reconnect <name>` | Restart a configured MCP server and refresh its live tool list. |
| `/mcp auth <name>`, `/mcp logout <name>` | Sign in to a remote MCP server in your browser or remove its cached OAuth credentials. |

## Account

| Command | Purpose |
| --- | --- |
| `/login` | Sign in to your organization (enterprise enrollment). Accepts the same flags as `agav login`: `--device`, `--oidc`, `--auth-code`, `--saml`, `--control-plane URL`, `--issuer URL`, and `--client-id ID`. Restart Agav to apply the new policy. |
| `/logout` | Sign out of your organization and clear the cached enrollment. Restart Agav to apply. |

## Diagnostics and exit

| Command | Purpose |
| --- | --- |
| `/debug` | Show conversation, plan, sandbox, token, plugin (loaded and failed/rejected), MCP, undo, and memory state. |
| `/changelog [on\|off\|status]` | Show release notes from the latest update. Agav also shows the changelog automatically once on the first launch after an update. `/changelog off` stops that automatic display and `/changelog on` restores it; the choice persists across sessions. `/changelog status` reports the current choice without changing it or fetching notes. Bare `/changelog` shows the notes either way. |
| `/exit` | Save the current session and exit Agav. |

MCP prompts appear as additional slash commands supplied by their connected server. Project skills and user-installed skills likewise add commands after Agav restarts; use `/help` or type `/` to see what is available in the current session.
