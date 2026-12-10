---
title: Built-in Tools
description: Reference for the tools Agav can use inside a repository
order: 2
---

# Built-in Tools

Agav exposes these tools to its agent loop.

| Tool | Purpose |
| --- | --- |
| `read_file` | Read text ranges and preview images, PDFs, and Office documents |
| `write_file` | Create or replace a file |
| `edit_file` | Replace an exact string in a file; use the optional one-based `occurrence` to select a match when text repeats |
| `find_files` | Find files by glob; use `relative_paths: true` for paths relative to the search directory. A matching file searched directly is shown by its basename in relative mode. Name matching is case-sensitive with native Unix `find` and case-insensitive in the fallback (always used on Windows); set `ignore_case` to `true` or `false` for the same behavior on every platform. Set `max_results` to a positive safe integer to change the default cap of 200 files. |
| `grep_search` | Search file contents with regular expressions or literal text |
| `list_directory` | List a directory; optionally set `type` to `files` or `directories` |
| `overview` | Map a repository's directory and symbol structure |
| `run_command` | Execute a shell command with sandbox detection |
| `run_tests` | Detect and run a supported project test framework |
| `run_background_job` | Start and manage persistent shell jobs and cron schedules (opt-in; see [Background jobs](/features/background-jobs)) |
| `lsp_query` | Request definitions, references, or hover data from a language server; diagnostic notifications are not yet fully surfaced |
| `read_notebook` | Read Jupyter notebook cells, optionally by range |
| `edit_notebook` | Change a notebook cell or its type |
| `web_search` | Search the web with DuckDuckGo (opt-in; see note below) |
| `fetch_url` | Send an HTTP request and return the response. Use `HEAD` for status without a body |
| `github` | Create, list, view, or comment on GitHub pull requests and issues |
| `update_plan` | Update the active plan's current step |
| `save_memory` | Persist durable project or user context |
| `subagent` | Delegate an independent task |
| `activate_skill` | Run a registered skill by name |

For `read_notebook`, `start_cell` and `end_cell` are inclusive and
numbered from 1. An omitted bound uses the first or last cell, respectively.
An end past the last cell is clamped; a start past the last cell is an
error. Range results report the cells actually read and the notebook's
total cell count. A range on an empty notebook reports that there are no
cells.

Set `cell_type` to `code`, `markdown`, or `raw` to filter cells within the
selected range. The default, `all`, includes every cell type. Filtered results
keep their original cell numbers. Cached text output is included by default;
saved Jupyter error output appears as the exception name and message, such
as `ValueError: bad input`, without the traceback. Set
`include_outputs: false` to return just the selected cells’ source and
metadata such as cell numbers and types.

Set `include_execution_count: true` to label code cells with their saved
execution count, or `none` when no count is saved. Set
`include_metadata: true` to show each cell’s non-empty metadata as JSON;
metadata over 2,000 bytes per cell, or nested too deeply, is replaced by an
omission notice. Set `index_only: true` to list just the matching cell
numbers and types, such as `Cell 3 [code]`, without sources, outputs,
metadata, or execution counts. The range and `cell_type` filter still apply.

`edit_notebook` replaces the whole source of one cell, numbered from 1, and
can set `cell_type` to `code`, `markdown`, or `raw`. Editing a code cell
clears its saved outputs and resets its execution count, so stale results do
not remain beside the new source. Markdown cells and cells converted to
`raw` have those code-only fields removed.

`web_search` is off by default. Enable it per session with the [`--search`](/reference/cli) flag, or turn it on by default with the `search` field in [configuration](/reference/configuration). Search requests time out after 30 seconds and report an error rather than waiting indefinitely. The optional `max_results` argument accepts integers from 1 to 30 and defaults to 8. The tool may return fewer results if the provider returns fewer matches. A blank or whitespace-only query is rejected before any request is sent. Each result lists its title, URL, and the snippet from that result only; a result without a snippet does not borrow another result's text. A result whose redirect URL cannot be decoded is skipped, and the remaining results are still returned.

Connected MCP servers, installed plugins, and active skills can add more tools.

## Output limits and recovery

Tool text returned through Agav's registry is limited to **40,000 UTF-8 bytes and 2,000 lines**, including truncation notices. This also covers registered MCP, plugin, skill, and subagent results, errors, and text appended by hooks. Small results are unchanged. Oversized results normally keep a head/tail excerpt with an explicit omission notice; image blocks, error status, and structured result metadata are preserved. Text limits do not cap image token usage.

These are fixed implementation limits, not provider-token counts. There is **no `max_output_chars` parameter** on `run_command`, `read_file`, or `fetch_url`, and no configuration setting to raise these limits. Narrow the query or retrieve a specific saved section instead.

### Saved output paths and retention

When output is saved, the notice gives the actual absolute path. The layout is:

```text
<OS temp directory>/agav-output-v1-<uid-or-user>/slot-<n>/output-<random>/output.log
```

Agav writes `output.tmp` first and publishes `output.log` by atomic rename. On Unix, directories use mode `0700` and files use `0600`. Logs can contain private command output or API response data; private permissions are not encryption.

- Each saved file holds at most **16 MiB**. A partial-log notice means only a prefix was saved, not all omitted content.
- Each Agav process has a **128 MiB** retention budget, including reservations for unfinished writes, and at most **4,096 capture admissions**. Shell and HTTP captures reserve 16 MiB each while pending; publication releases unused reserved bytes.
- The per-user temporary root admits **32 process slots**, reserving up to **4 GiB** of payload capacity across processes sharing that root (plus metadata).
- Published logs are not evicted during a live process. Orderly process exit attempts to delete that process's slot, so these paths are not durable session-history attachments. Copy any log you need before exiting Agav.
- After a crash, a later startup or first capture can prune a slot only when its recorded creation time is at least **24 hours** old and its owner PID is confirmed dead. This is an opportunistic sweep, not a timer or guaranteed 24-hour deletion. Live or reused PIDs, denied probes, unsafe paths, and unknown ownership metadata are conservatively left alone.

If storage is full, unavailable, unsafe, or over quota, Agav returns a bounded warning rather than advertising a nonexistent log. Saving failure does not change the original tool's success/error status or rerun its side effects; omitted content may be unavailable.

Use the path in the notice with `read_file` and `start_line`/`end_line`, or `grep_search` with a targeted pattern. Recovery calls are bounded too. If `grep_search` uses its JavaScript fallback (always used on Windows), it skips files larger than 1 MiB; use line-range reads or a targeted shell search for larger logs. A saved “complete returned text” file contains what the tool returned, not data the tool already excluded or summarized. In particular, the test runner's raw diagnostic excerpt is not a complete test-process transcript.

## File reads and repository maps

### `read_file`

`path` can be absolute or relative to the working directory. Text ranges use **1-based, inclusive** `start_line` and `end_line`. If only `end_line` is provided, reading starts at line 1; if only `start_line` is provided, reading continues toward EOF until the output limit. Ends beyond EOF are clamped, while a start beyond EOF is an error. Invalid or reversed ranges are rejected. For text, set `encoding` explicitly to `utf-8`, `utf-16le`, `utf-16be`, or `latin1`; omit it for the default UTF-8 detection. Include the same encoding when continuing a ranged read.

Large text files are streamed rather than loaded in full. A bounded text read returns a contiguous prefix of the requested range, reserving room for headers and recovery instructions (at most 1,995 selected whole lines). Its continuation notice identifies the next `start_line` in the **original file**, preserving any requested `end_line`; no duplicate temporary copy is needed. Follow that notice rather than treating the returned excerpt as the whole file. If the first requested line alone is too long, Agav returns a bounded excerpt and recommends targeted byte extraction with `run_command`; repeating that same line range will not advance through the line.

PDF and Office ranges use 1-based, inclusive `start_page` and `end_page`, with at most **10 pages** per preview. Images do not accept line or page ranges, and PDF/Office documents do not accept line ranges. Office fallback behavior depends on available conversion tools: without LibreOffice, `.pptx` uses extracted slide text, while `.docx` uses extracted text without preserving page ranges or visual layout. See [files and context](/workflows/files-and-context) for attachment and preview requirements; `@file` attachment limits are separate from these tool-result limits.

### `list_directory`

`type: "all"` (the default) lists all visible entries. `"files"` lists
regular files, and `"directories"` lists directories. Symbolic links are
followed for classification. Special files and entries that cannot be
classified, such as broken links, appear only in `"all"` mode. By default,
all modes skip names starting with a dot, such as `.git`. Set
`include_hidden: true` to include them; the listing still does not descend
into subdirectories or read file contents.
Set `directories_first: true` to list directories before all other entries,
keeping alphabetical order within each group.
Set `max_entries` to a positive integer to cap the number of entries shown; the cap applies after filtering and sorting, and the output reports how many were omitted.

### `overview`

`overview` returns a source-file and symbol skeleton, not file contents or a complete inventory of every file type. Set `include_symbols: false` to map the same source files without opening them for symbol extraction. Use a project-relative `path` to focus on a subdirectory. `depth` counts subdirectories relative to that path:

| `depth` | Included source files |
| --- | --- |
| `0` | Files directly in the requested directory only |
| `1` | Those files plus files in immediate subdirectories |
| `2` or higher | Files through that many subdirectory levels |
| Omitted | Unrestricted depth, still subject to the file cap |

Depth must be a non-negative safe integer; invalid values fail before traversal. By default, hidden source files and directories are skipped. Set `include_hidden: true` to include them. Common dependency, build, cache, and worktree directories are still skipped. The map stops at **200 source files** and reports that it may be incomplete whenever the cap is reached, even if exactly 200 files exist. Narrow `path` or `depth` rather than assuming the first map covered the whole repository. Explicit shallow requests avoid reading deeper source files as well as returning their symbols.

### `grep_search`

Search is case-sensitive and uses regular expressions by default. Set
`ignore_case: true` to ignore case, or `fixed_strings: true` to treat the
pattern literally (literal patterns cannot contain a newline). Set
`files_only: true` to return each matching file once without its contents.

Use `max_results` to cap matching lines, or file paths in `files_only` mode.
It accepts positive safe integers and defaults to 100.

Use the case-sensitive `exclude` basename glob to omit files even when
they match `include`. Use `*` or `?` as wildcards. Directory paths,
bracket ranges, and escapes are not supported by this option. `include`
is case-insensitive in the JavaScript fallback (always used on Windows)
and case-sensitive in native grep.

Use `context_before` and `context_after` (integers from 0 to 50) to show
surrounding lines. Matches keep the `path:N:text` format, context lines
use `path-N-text`, overlapping windows are merged, and `--` separates
non-adjacent groups. `max_results` still counts matches only. Context
cannot be combined with `files_only` unless both context counts are zero.

Both `grep_search` and `find_files` skip common generated and dependency
directories during traversal: `node_modules`, `.git`, `build`, `dist`,
`.next`, `.venv`, `__pycache__`, and `coverage`. To search one of these
locations, specify it (or a path inside it) explicitly as `path`.

## Structured test runs and verification

`run_tests` supports `pytest`, `vitest`, `jest`, `go`, and `cargo`. It detects the framework from the working directory, or accepts a `framework` override. `path` selects a test target, not a new working directory; Cargo treats it as a test-name filter. If detection fails, specify the framework or use `run_command` for the project's own test script.

Detection checks the working directory for these files, in order: `pytest.ini`; `setup.cfg` with a `[tool:pytest]` section; `pyproject.toml` with a `[tool.pytest]` or `[tool.pytest.ini_options]` section; `vitest.config` with a `.ts`, `.js`, `.mts`, `.cts`, `.mjs`, or `.cjs` extension; `jest.config.ts`, `.js`, or `.cjs`; `go.mod`; and `Cargo.toml`. A `setup.cfg` or `pyproject.toml` without a pytest section does not select pytest. Agav then checks `package.json` dependencies for `vitest` or `jest`, and finally uses Unix `find` to look for `test_*.py` files up to three directory levels deep.

`run_tests` uses the same auto-detected OS sandbox, network policy, credential filtering, and `sandboxRequired` enforcement as `run_command`. It has no `sandbox` parameter or Docker override. If a required sandbox is unavailable or cannot launch, tests are refused without an unsandboxed retry.

The test process defaults to a **120-second timeout**; set `timeout_ms` to an integer from **1 to 600,000** (10 minutes) to override it. A timeout is a failure even if partial output shows passing tests. The runner has a **1 MiB output-buffer limit per stream**, separate from `run_command`'s streaming capture. Results show framework and actual test pass/fail counts (plus pytest's skipped count when nonzero), up to ten highlighted failures, and short traceback excerpts. Highlighted failures name each failing test, including the full name of a failing Go subtest (such as `TestParse/invalid`) and each failing Cargo test. Failed or inconclusive runs also show the last **2,000 characters** of raw output, plus any process error; this is not a full log.

Agav attaches structured verification metadata with `status`, `passed`, `failed`, `errors`, and `exitCode`:

| Status | Meaning |
| --- | --- |
| `passed` | Normal zero exit, positive recognized passing-test count, and no recognized failures/errors |
| `failed` | Nonzero exit, spawn/startup error, timeout/signal, or recognized test failures/errors — even if some tests passed |
| `inconclusive` | Zero exit but no recognized passing tests (for example, zero tests, skipped-only tests, or unrecognized output) |

`exitCode` is null when the process did not exit normally. JavaScript counts come from test summaries rather than suite/file counts; pytest counts come from its result summary rather than warning text; Cargo counts include all recognized suite summaries. An inconclusive result can be non-error, but it is **not evidence of successful verification**. Merely returning text such as “Passed: 10” without structured metadata is not enough either.

A passing `run_tests` in a **later tool batch** than a successful `edit_file` or `write_file` counts toward Agav's post-edit verification guard, avoiding redundant “you did not verify” requests. New successful edits invalidate earlier evidence. An edit and check in the same parallel batch do not establish post-edit verification, regardless of result order. Failure wins when multiple checks share a batch; a later passing batch can reverify. Existing shell-check recognition, permissions, hooks, and capped test-repair prompts remain in place; failed edit calls alone do not count as successful modifications, and hook output does not verify an edit.

Passing tests do not replace a task-required build, manual run, broader regression checks, warning review, or comparison against expected output. When output is truncated, retrieve the relevant saved sections or use a focused diagnostic command before concluding that warnings and errors are resolved.

### Context and cost

Bounded outputs and focused reads reduce oversized text sent back to the model, but recovery calls add context and may require further model requests. Agav's base instructions also consolidate repeated verification guidance without relaxing the requirements to test after edits, check regressions, build/run/check output, and investigate every warning. These changes do not alter model or effort defaults, remove tools, or change compaction behavior. Byte reductions and avoided redundant verification rounds are not guaranteed billing or throughput savings: tokenization, prompt caching, task scope, and follow-up retrieval all affect the result.

## Language-server navigation

The `lsp_query` tool can find definitions, references, and hover information in TypeScript, JavaScript, Python, Rust, and Go projects when the matching language-server executable is available.

| Language | Executable |
| --- | --- |
| TypeScript or JavaScript | `typescript-language-server` |
| Python | `pylsp` |
| Rust | `rust-analyzer` |
| Go | `gopls` |

Ask Agav for semantic evidence explicitly when a text search is not enough:

```text
@counter.py find the increment function.
Use definitions and references to trace where it is declared and called.
Explain the flow in execution order. Do not change files.
```

Agav combines language-server results with file reads and repository search. If the server is unavailable, confirm that its executable is on `PATH` in the shell that started Agav. Diagnostic notifications are not yet fully surfaced, so use the project's normal diagnostic command when complete output matters.

## GitHub operations

`github` requires the `gh` CLI to be installed and authenticated. Set `repo` to `OWNER/REPO` or `HOST/OWNER/REPO`, or omit it to use `gh` repository discovery. Use `operation: "comment_issue"` or `"comment_pr"` with a positive issue or PR `number` and non-empty `body`.

`list_prs` and `list_issues` accept optional filters, which other operations reject:

| Filter | Values |
| --- | --- |
| `state` | `open` (default), `closed`, or `all`; `list_prs` also accepts `merged` |
| `limit` | An integer from 1 to 100; omit it to use the `gh` default |
| `label` | One label name, such as `good first issue`; commas and quotes are rejected |
| `author` | A GitHub login, or `@me` for the authenticated user |

## Tool activity in the transcript

A running tool call shows its elapsed time once it has run for 3 seconds; the timer does not advance while a confirmation is pending. Skill activations show the skill name, and MCP resource reads show the resource URI with any `user:password@` credentials removed.

`edit_file` and `write_file` results show added and removed line counts, such as `+12` and `−3`, and preview the first 40 diff lines. The [tool detail panel](/reference/keybindings) (`Ctrl+K Ctrl+E` by default) shows the five most recent tool results, with the full diff for each edit; truncated diff previews of those results include a hint with the shortcut.

## Confirmations and undo

Writes, edits, and sensitive commands can display a confirmation prompt. Edit confirmations include a diff. `edit_file` treats replacement text literally, including dollar patterns such as `$&`. Choosing the session-wide approval option releases ordinary queued confirmations as well, but does not approve `fetch_url` mutations that require explicit per-call consent.

Agav records prior content for tracked file edits in an in-memory undo stack:

```text
/undo list
/undo show <n>
/undo
/undo <n>
```

The stack contains up to twenty changes and does not survive process exit. A newly created file has no previous content to restore. `/undo <n>` reverts only the change numbered `<n>` in `/undo list` (1 is the most recent entry) and leaves newer changes in place. `/undo show <n>` uses the same numbering to display the diff between the current file and the content `/undo <n>` would restore, and says when reverting would delete a newly created file or when the file already matches. It never changes files.

## File boundaries

The file tools (`read_file`, `write_file`, `edit_file`) enforce path boundary checks. Writes are restricted to the working directory, temp directory, and `~/.agav/`. Reads are denied for credential stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube/config`). Writes to `.git/` and `.agav/` inside the project are always denied. On Windows, these `~/` paths resolve under `%USERPROFILE%\`. See [security](/reference/security) for details.

## Shell execution

Shell commands have a 30-second default timeout (`timeout_ms` accepts integers from 1 to 120,000) and [bounded output](#output-limits-and-recovery). Agav auto-detects macOS Seatbelt, Linux Bubblewrap, or the Windows restricted-token helper (enabled by default on Windows); Docker can be requested as a `run_command` override when available. The tool schema advertises the overrides available to the current session.

`run_command` streams stdout/stderr, so a large output no longer fails merely by exceeding the old shell buffer. Small results show stdout followed by stderr; oversized results and saved logs use observed arrival order across the two streams. Above 40,000 decoded UTF-8 bytes (or when status/separator formatting crosses that limit), it saves a log and returns a Unicode-safe head/tail preview. The shared registry can additionally truncate results exceeding 2,000 lines.

The saved log stops at 16 MiB, but the command continues and its final output tail and exit status remain visible in the preview. A “partial output” notice therefore does not mean the command was stopped or that the log contains its final lines. Nonzero exits, signals, and timeouts remain errors even when stdout exists. Timeout handling attempts to terminate the process tree, escalates termination, and bounds pipe drainage rather than waiting indefinitely for inherited pipes. Storage failure does not rerun a command.

Commands are non-interactive: stdin is closed and there is no controlling terminal. Commands that need passwords, SSH prompts, or terminal interaction should be run in your own shell instead.

On Unix, native, Seatbelt, and Bubblewrap shell runners own a process group. Failure, cancellation, timeout, buffered-output overflow, and orderly host exit trigger termination, with forced escalation if needed and bounded pipe drainage. Windows uses `taskkill /T` with forced escalation. This is best-effort cleanup, not rollback: descendants that escape the group and external side effects may remain.

Under native and Seatbelt execution, successful background children are not killed merely because the shell leader finishes. Bubblewrap's private PID namespace and the Windows sandbox's Job Object prevent descendants from outliving the invocation. Output from children sharing the inherited pipes is collected until the pipes close or the command timeout bounds that wait. A successful leader can still be reported as successful when only pipe drainage reaches the timeout; do not interpret that status as proof that every background job completed. Manage persistent services explicitly, or use [background jobs](/features/background-jobs) when a command must outlive the turn.

The buffered runners used by some integrations still enforce their own output-buffer limits. `run_tests` shares the shell runner’s process-tree cleanup and bounded pipe drainage. Agent subprocesses do not inherit the shell runner’s process-group cleanup guarantees. MCP cancellation stops Agav's request wait without killing the shared server; server-side work may continue. Docker cancellation signals the local CLI but does **not** guarantee daemon/container cleanup. See [Security](/reference/security#cancellation-is-not-isolation).

## HTTP responses

`fetch_url` supports GET (default), HEAD, POST, PUT, PATCH, and DELETE, with optional headers and body. It streams the response as decoded text, including raw HTML, with a 30-second request timeout. Once started, it does not consume the turn cancellation signal; Esc does not immediately stop that request or undo a POST or other server-side action. Small results include the HTTP status and body unchanged; above **38,000 decoded UTF-8 bytes**, a response log and bounded head/tail preview are used.

Set `include_headers: true` to include response headers before the body. The default is `false`. Repeated fields stay on separate lines. Credential headers, including `Set-Cookie`, are redacted, and the block is capped at **8,000 UTF-8 bytes** of header lines with a truncation marker. Control characters in the reason phrase and displayed headers are escaped.

HEAD returns only status (plus headers when `include_headers` is true) and rejects a request body. GET and HEAD are read-only for permission checks and run without a confirmation prompt. POST, PUT, PATCH, and DELETE are blocked in `deny-writes` and require explicit approval for each call in other modes, including `auto-accept`. This requirement still applies if `fetch_url` is allowlisted or you choose “always.” Agav refuses these methods when no confirmation handler is available.

To protect against server-side request forgery (SSRF), `fetch_url` accepts only HTTP(S) URLs and blocks loopback, private, link-local, reserved, and cloud metadata addresses. Agav rejects hostnames that resolve to any blocked address and pins each connection to a validated address. It applies the same destination checks to every redirect and follows at most five redirects. Cross-origin redirects strip `Authorization`, `Cookie`, and `Proxy-Authorization`. See [HTTP request safety](/reference/security#http-request-safety).

Unlike shell capture, HTTP capture **cancels the remaining response** when its 16 MiB incoming-byte or decoded-storage limit is exceeded. The notice marks the saved response as partial; the preview tail is from the captured prefix, not necessarily the end of the server's body. Reaching this size limit alone does not turn a successful HTTP status into an error. Non-success HTTP statuses and network/stream-read failures do remain errors, with the captured status/body retained where available. Log-storage failures do not repeat the request or change HTTP success status. The [shared text limits and retention rules](#output-limits-and-recovery) apply to these results too.

## Sandbox backends

Each sandbox backend has different isolation properties:

| Backend | Filesystem writes | Network | Credential dirs |
| --- | --- | --- | --- |
| Seatbelt (macOS) | Denied by default; explicit workspace/temp/tooling allowances, with sensitive configuration protected | Allowed by default; [opt-in deny](/reference/security#network-policy) | `~/.ssh`, `~/.aws`, `~/.gnupg` reads denied |
| Bubblewrap (Linux) | Read-only root; private workspace snapshot with validated publication after successful, uncancelled execution; scratch temp/caches | Allowed by default; [opt-in deny](/reference/security#network-policy) | `~/.ssh`, `~/.aws`, `~/.gnupg` masked |
| Docker | Mounted working directory only | Denied (`--network=none`) | Not mounted |
| Windows restricted token | Workspace and dedicated temp; [limitations apply](/reference/security#windows) | Not confined; refuses execution under `deny` | Reads not confined |

When no backend is available, `sandboxRequired` refuses shell and test execution. It defaults to `true` on Windows and `false` elsewhere; when disabled, automatic execution can run unsandboxed with secret-like environment variables (`KEY`, `TOKEN`, `SECRET`, …) filtered out. Only starting Agav with the user opt-out `AGAV_NO_SANDBOX=1` permits a model-requested `sandbox: "none"` override; command approval and auto-accept do not enable bypass. Invalid overrides are rejected, and sandbox launch failures are not retried unsandboxed. The footer describes the shell default; tool output identifies a different execution backend when an override is used. Review [security](/reference/security) before using auto-accept mode.
