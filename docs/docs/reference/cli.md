---
title: CLI Reference
description: Startup modes, options, environment variables, and update commands
order: 2
---

# CLI Reference

## Modes

```bash
agav                         # Interactive terminal UI
agav run "prompt"            # Non-interactive agent mode with dynamic context
agav -P "prompt"             # Print one final response and exit
agav app-server --stdio      # Long-lived JSON-RPC 2.0 server over stdio
agav update [version]        # Update the installed release
```

### --max-turns

`--max-turns <number>` caps agent iterations **per prompt** across interactive, print (`-P`), and run (`run`) modes.

- Interactive: the cap applies to each user turn in the session. The budget resets for every new prompt and is shared with subagents, skills, and tool calls.
- Print mode: a single prompt runs with the cap; when reached the agent summarizes its work and stops.
- Run mode: the cap limits internal model/tool iterations for the task prompt.

The value must contain decimal digits only and be between 1 and 9007199254740991; signs, fractions, scientific notation, and hexadecimal notation are rejected. Both `--max-turns 20` and `--max-turns=20` are accepted.

The flag overrides `maxIterations` in configuration for the current session only. On resume, the session history is kept but the cap is reapplied to new prompts.

### --config, -c

`-c key=value` (long form `--config key=value`) overrides a single configuration value for the current session, layered on top of the config files and environment — tweak one setting for one run without editing `~/.agav/config.json`.

```bash
agav -c effort=low -c maxIterations=200
agav -P -c provider=ollama "summarize this repo"
```

- Repeatable; when the same key is given twice, the later one wins.
- Dotted paths set one nested value without touching its siblings: `-c theme.promptColor=blue`. Scalars take a whole value (`-c maxTokens.foo=1` is rejected) and arrays are edited by index (`-c statusBar.0.enabled=false`).
- `true`/`false` and numbers are coerced; object and array values are JSON: `-c 'hooks={"afterEdit":"npm test"}'`. Under a dotted path, a JSON string literal keeps the value a string: `-c 'theme.promptColor="false"'`. Any dotted value starting with `"` is parsed as JSON, so a command that begins with a quoted path must be wrapped as a JSON string: `-c 'hooks.afterEdit="\"/opt/my tools/lint\" --fix"'`.
- Unknown keys, malformed entries, or invalid values fail fast with a clear error, including a "did you mean" hint for typos.
- Dedicated flags still win on conflict (`-c effort=low --effort high` → `high`), and overrides are never written back to `config.json`.
- `agav login`, `agav logout`, `agav job`, `agav cloud`, `agav mcp`, `agav workflows`, and `agav app-server` reject `-c` outright: they dispatch before any session exists, so an override would be silently dropped. Use `agav login --control-plane <url>` (or `agav cloud --server <url>`) to point at a server.
- Organization-managed policy outranks `-c` on every field it enforces; enforcement keys such as `orgManagedProvider` or `orgPermissionFloor` are rejected outright.

Registered overrides also propagate privately to interactive session workers, using their effective values after dedicated flags and organization policy are applied. See [Detached sessions](/features/detached-sessions#security-and-process-lifetime).

### --fallback-model

`--fallback-model <model>` sets a secondary model/provider used when the active provider fails after exhausting retries with a failover-worthy error: HTTP 429 (rate limit), 529 (overload), other 5xx outages, 408 timeouts, and network failures. Validation, authentication, and `x-should-retry: false` errors stay on the normal error path.

- A bare model ID stays on the active provider: `--fallback-model claude-haiku-5-5`.
- `fast` and `deep` resolve through the active provider's `/fast` and `/deep` model settings.
- `provider:model` (for example `openai:gpt-5.4-mini`) or `provider/model` switches to another configured provider; the fallback provider must have its own credentials and satisfy organization policy. On OpenRouter and NVIDIA, vendor/model IDs such as `nvidia/nemotron-3.5-bolt-e4b` stay on that provider unless the colon form names another provider. `--fallback-model` is an explicit user choice: a repository's `.agav/config.json` cannot enable or redirect a cross-provider fallback.
- Failover activates after the failed attempt has emitted no content, sends a notification in interactive and headless modes, and stays on the fallback for the same requested model until a different model is selected. It never replays partial output or tool calls.

### --provider-idle-timeout

`--provider-idle-timeout <ms>` sets an idle timeout in milliseconds waiting for provider stream activity (positive safe integer from 1 to 2147483647, or `disabled`).

- The idle timer starts when an LLM provider stream attempt begins (bounding time to the first event) and resets on each stream event (text, thinking, tool deltas, usage, retry).
- The idle clock is stopped while tools, user confirmations, and retry backoffs run.
- On expiry, the attempt is aborted, partial text is preserved in history without dispatching incomplete tool calls, and the session remains interactive and ready for subsequent prompts.
- Overrides `providerIdleTimeout` in configuration for the current session. Pass `disabled` or `off` to disable the idle timer and retain provider SDK defaults.

## Options

| Option | Description |
| --- | --- |
| `--provider`, `-p` | `anthropic`, `openai`, `openrouter`, `nvidia`, `deepseek`, `gemini`, `vertex-ai`, or `ollama` |
| `--model`, `-m` | Provider model identifier |
| `--fallback-model <model>` | Secondary model/provider after 429, 529, 5xx, or network failures; accepts a model ID, `fast`/`deep` alias, or `provider:model` |
| `--effort` | `minimal`, `low`, `medium`, `high`, or `max` |
| `--cost-efficient` | Enable cost-efficient (Lean) mode for this invocation. Also accepted as `-c optimizationMode=lean`. Never saved. |
| `--ollama-host` | Ollama host when no complete endpoint is set |
| `--ollama-port` | Ollama port |
| `--ollama-endpoint` | Complete Ollama base URL |
| `--ollama-api-key` | Ollama bearer token |
| `--print`, `-P` | Print mode |
| `--stream` | Stream print-mode response text |
| `--output-format <format>` | Headless output format for `run` and `--print`/`-P`: `text` (default), `json`, or `stream-json` (NDJSON `v: 1` events). `stream-json` cannot be combined with `--stream` or `--output-schema`. |
| `--input-format <format>` | Headless stdin format for `run` and `--print`/`-P`: `text` (default) or `stream-json` (NDJSON `message`, `command`, and `control` events). |
| `--include-partial-messages` | Accepted with `--output-format stream-json` (`streaming_text` and `thinking` deltas are emitted by default). |
| `--replay-user-messages` | Re-emit user inputs as `{v:1, type:"message", role:"user", text}` lines in `stream-json` mode. |
| `--output-schema <json\|@file>` | Validate print-mode output against JSON Schema |
| `--permission <json>` | JSON tool policy for `agav run` (distinct from the interactive [`/permission`](/reference/slash-commands) session mode) |
| `--max-turns <number>` | Limit the number of agent iterations per prompt in interactive, print, and run modes |
| `--config`, `-c key=value` | Override one config value for the session; repeatable ([details](#--config--c)) |
| `--provider-idle-timeout <ms>` | Idle timeout in milliseconds waiting for provider stream activity (1–2147483647 or `disabled`) |
| `--resume`, `-r [id]` | Open the session picker or resume by ID prefix |
| `--name <title>` | Set the initial name for a new interactive session. Interactive mode only; rejected with `-P`/`run`. |
| `--search` | Enable the web search tool for this session |
| `--auto-accept`, `-y` | Skip normal tool confirmations |
| `--openai-api` | OpenAI API mode: `responses` (default) or `chat`. Use `chat` for OpenAI-compatible endpoints that don't support the Responses API. |
| `--deny-writes` | Block write operations |
| `--sandbox-network <deny\|allow>` | Network policy for Seatbelt and Bubblewrap shell commands; default `allow`. Aliases: `--sandbox-no-network`, `--sandbox-allow-network`. See [Network policy](/reference/security#network-policy). |
| `--sandbox-required` | Refuse `run_command` and `run_tests` execution without an OS-level sandbox; see [sandbox enforcement](/reference/security#requiring-a-sandbox). |
| `--revoke-windows-sandbox` | Windows only: remove workspace/temp ACL entries recorded by the native sandbox helper; see [Windows sandbox](/reference/security#windows). |
| `--version`, `-v` | Print the version |
| `--help`, `-h` | Print help |

Both `--option value` and `--option=value` are accepted for provider, model, fallback model, effort, Ollama values, output/input formats, output schema, permissions, max turns, and provider idle timeout.
`--config` accepts `--config key=value` and `--config=key=value`; `-c` takes its `key=value` argument as a single token.

### Streaming JSON I/O

For programmatic automation and SDK consumers, `agav -P` and `agav run` accept `--output-format` and `--input-format`:

```bash
agav -P --output-format json "summarize this repository"
agav -P --output-format stream-json "list the main modules"
agav -P --input-format stream-json --output-format stream-json < events.ndjson
```

- **`--output-format json`** writes a single versioned `result` JSON object (`{ v: 1, type: "result", status, text, usage, durationMs, error?, structuredOutput? }`) to `stdout`; composes with `--output-schema`.
- **`--output-format stream-json`** writes one versioned (`v: 1`) JSON object per line to `stdout` for each agent event (`streaming_text`, `thinking`, `tool_call_start`, `tool_call_input_delta`, `tool_output`, `tool_result` with `diffLines`, `hook_start`, `hook_end`, `usage`, `retry`, `failover`, `compacted`, `planning`, `steer_applied`, `assistant_message_complete`, `turn_complete`, `error`), ending with a `result` line. Diagnostics stay on `stderr`.
- **`--input-format stream-json`** reads NDJSON events from `stdin`: `{"type":"message","text":"..."}` (queued sequentially across turns), `{"type":"command","command":"/clear"|"/compact"}`, and `{"type":"control","action":"abort"|"shutdown"}`.

## Startup provider and model selection

When you start a plain `agav` session, the provider and model are resolved in this order:

1. **Explicit flags** — `--provider` and `--model` always win. If you pass `--provider` without `--model`, Agav reuses the saved model only when it belongs to that provider, otherwise it falls back to the provider's default model. `-c provider=` and `-c model=` pin the same way against the "last used" rule; when both forms are given, the dedicated flag wins.
2. **Resumed session** — with `--resume`, the session's own provider and model are used unless overridden by a flag.
3. **Last used** — with no flags and no resume, Agav reuses the provider and model from your most recent session, so a new session opens with the same model you last worked in.
4. **Config defaults** — if there is no prior session, the `provider`/`model` in `~/.agav/config.json` (or the built-in default) apply.

> **Windows:** `~/.agav/` paths on this page resolve to `%USERPROFILE%\.agav\`.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `ANTHROPIC_API_KEY` | Anthropic credential |
| `OPENAI_API_KEY` | OpenAI credential |
| `OPENROUTER_API_KEY` | OpenRouter credential (`sk-or-v1-...`) |
| `NVIDIA_API_KEY` | NVIDIA NIM credential (`nvapi-...`) |
| `DEEPSEEK_API_KEY` | DeepSeek credential (`sk-...`) |
| `OPENAI_BASE_URL` | Override the OpenAI base URL to target an OpenAI-compatible endpoint |
| `GEMINI_API_KEY` | Gemini credential |
| `VERTEX_AI_CREDENTIALS_PATH` | Path to a Google Cloud service-account JSON file; enables Vertex AI |
| `VERTEX_AI_LOCATION` | Vertex AI region, or `global` for the multi-region endpoint (default `global`) |
| `OLLAMA_ENDPOINT` | Complete Ollama endpoint |
| `OLLAMA_HOST` / `OLLAMA_PORT` | Ollama address components |
| `OLLAMA_API_KEY` | Ollama bearer token |
| `NO_COLOR` | Any defined value disables Agav's color helpers, taking precedence over `FORCE_COLOR`. |
| `FORCE_COLOR` | Force colored output even without a TTY or with `TERM=dumb`. Empty, `0`, or `false` disables it (case-insensitive, surrounding whitespace ignored). |
| `TERM=dumb` | Disable color unless `FORCE_COLOR` enables it. Without an override, color helpers use whether stderr is a TTY. |
| `AGAV_PERMISSION` | JSON policy used by `agav run` |
| `AGAV_NO_UPDATE=1` | Disable automatic update checks |
| `AGAV_NO_SANDBOX=1` | Disable automatic shell sandbox selection |
| `AGAV_MARKETPLACE_URL` | Override the default agent marketplace URL |
| `LIBREOFFICE_PATH` | Office document conversion executable |
| `AGAV_ORG_CONFIG` | Path to an organization-managed policy file (see [Configuration](./configuration#organization-managed-configuration)) |
| `AGAV_CONTROL_PLANE` | Default control-plane / Agav Cloud base URL for `agav login` and `agav cloud` |
| `AGAV_CLOUD_TOKEN` | Bearer token override for `agav cloud` in CI/scripts (defaults to the encrypted `idToken` saved by `agav login`) |
| `AGAV_OIDC_TOKEN` | Pre-supplied OIDC token for `agav login --oidc` in automation |
| `AGAV_AUDIT_SINK` | HTTPS endpoint that receives secret-free `agav login`/`logout` audit events (see [Audit events](#audit-events-siem)) |

## Cloud subcommands

Run remote tasks against a hosted or self-hosted Agav Cloud server (`/api/v1/*`). See [Cloud sessions](/features/cloud-sessions) for authentication, workspace archive rules, and non-TTY approval behavior.

```bash
agav cloud run "<task>"          # Pack workspace, sync, stream SSE output, prompt for approvals
agav cloud sessions              # List remote sessions in the project
agav cloud approvals             # List pending tool-approval interrupts
agav cloud diff <session-id>     # Print changed files and unified git diff
agav cloud apply <session-id>    # Apply remote unified diff locally via git apply
agav cloud cancel <run-id>       # Cancel an active remote run
```

| Option | Description |
| --- | --- |
| `--server <url>` | Agav Cloud base URL (default: `AGAV_CONTROL_PLANE` or enrolled control plane) |
| `--project <slug\|id>` | Project slug or UUID (auto-selected when only one project is accessible) |
| `--agent <slug\|id>` | Target agent slug or UUID (`run` only) |
| `--title <text>` | Optional session title (`run` only) |
| `--no-sync` | Skip uploading the local workspace archive (`run` only) |

## Background job subcommands

Unattended evaluation of [background job schedules](/features/background-jobs#when-schedules-are-evaluated). These read only the global config and require `backgroundJobsEnabled`.

```bash
agav job tick                  # Evaluate due schedules once and exit
agav job tick --install        # Register an OS entry that runs the tick every minute
agav job tick --status         # Show the entry (exit 0 installed, 3 not installed)
agav job tick --uninstall      # Remove the entry; job state is kept
agav job daemon start          # Run a foreground daemon that ticks every 15 seconds
agav job daemon stop           # Stop the running daemon
agav job daemon status         # Exit 0 if running, 3 if not
```

## Agent subcommands

```bash
agav agents                            # Alias for agav agents list
agav agents list                       # List installed agents grouped by origin
agav agents install <url|path>         # Install from URL or local directory
agav agents remove <name>              # Remove from disk
agav agents enable <name>              # Enable a disabled agent
agav agents disable <name>             # Disable without removing files
```

| Option | Description |
| --- | --- |
| `--alias <name>` | Install under an alternative name (resolves name conflicts) |
| `--destination global\|project` | Install scope; defaults to `global` |

Local paths and GitHub repository URLs are both supported for `install`. For GitHub, Agav uses sparse checkout to download only the agent directory.

## Skill subcommands

```bash
agav skills                            # Alias for agav skills list
agav skills list                       # List all skills grouped by origin, with state
agav skills list --origin project      # Only one origin: bundled, global or project
agav skills list --json                # Machine-readable: [{ slug, origin, enabled }]
agav skills add <url|path>             # Install from a URL or local path
agav skills remove <name>             # Uninstall a global skill
agav skills disable <name>            # Disable a skill (bundled skills included)
agav skills enable <name>             # Re-enable a disabled skill
agav skills info <name>               # Show a skill's details, disabled skills included
agav skills clear                     # Remove all user-installed skills
```

Bundled skills are compiled into the binary and cannot be removed, but `disable` turns them off without deleting anything. The enabled/disabled state is stored in `~/.agav/skills/registry.json`. Changes take effect on the next start.

## Session subcommands

```bash
agav sessions list                     # List saved sessions, most recent first
agav sessions list -n 5                # Only the 5 most recent (also --max-count 5)
agav sessions list --json              # Print the list as a JSON array (also --format json)
agav sessions show <id-or-prefix>      # Show saved session metadata
agav sessions show <id-or-prefix> --json  # Print the metadata as a JSON object
agav sessions rename <id-or-prefix> "New name"  # Rename a saved session
agav sessions delete <id>              # Delete a saved session by ID or unique prefix
agav sessions rm <id>                  # Alias for delete
agav sessions delete <id> --dry-run    # Show which session would be deleted without deleting it
```

`list` prints one line per saved session with a short ID, the last activity time (UTC), the model and the title. The short ID works anywhere a unique ID prefix is accepted. With `--json`, it writes a JSON array of the same objects that `show --json` prints.

`show` displays the ID, title, provider, model, creation time, and message count without resuming the session or printing its transcript. With `--json`, it writes a single JSON object (`id`, `title`, `provider`, `model`, `createdAt`, and a numeric `messageCount`) to stdout instead. It accepts an exact ID (which takes precedence) or a unique ID prefix. `rename` looks up the session the same way and sets a new title without changing the transcript; quote a name that contains spaces. `delete` (and its `rm` alias) also accept an ID or unique prefix. An unknown ID returns an error; an ambiguous prefix that matches more than one session is rejected rather than guessing. Add `--dry-run` to `delete` or `rm` to print the resolved full ID and title and confirm that nothing was removed. List session IDs with `agav sessions list`, `--resume` or the `/resume` slash command.

## Enterprise login subcommands

For organizations running an Agav control plane, `agav login` enrolls a developer: it authenticates through the organization's identity provider, retrieves the enforced [organization policy](./configuration#organization-managed-configuration), and caches it so subsequent sessions apply it.

```bash
agav login                              # Sign in; auto-selects the login flow
agav login --auth-code                  # Force Authorization Code + PKCE (browser)
agav login --device                     # Force the device flow (SSH / headless)
agav login --oidc                       # Force OIDC token exchange (CI / automation)
agav login --saml                       # Force SAML, brokered by the control plane
agav logout                             # Remove the cached organization policy
```

Options:

| Option | Purpose |
| --- | --- |
| `--control-plane <url>` | Control-plane address. See resolution order below. |
| `--issuer <url>` | Identity-provider issuer (required for `--auth-code` and `--device`). |
| `--client-id <id>` | OAuth client id registered for the Agav CLI (required for interactive flows). |

**Control-plane address resolution** (highest priority first). You do not need to set any of these for the hosted service — `agav login` works out of the box against Agav's hosted control plane:

1. `--control-plane <url>`
2. the `AGAV_CONTROL_PLANE` environment variable
3. the `controlPlane` value in the organization policy (for a self-hosted control plane, shipped via MDM or a file)
4. Agav's built-in hosted default

Flow selection when none is forced:

- A CI OIDC token source (`AGAV_OIDC_TOKEN`, or a GitHub Actions-style token endpoint) or a non-interactive shell &rarr; **OIDC token exchange**.
- An interactive terminal &rarr; **Authorization Code + PKCE**. If a browser cannot be opened (for example over SSH), rerun with `--device`.

**SAML** is never auto-selected; opt in with `--saml`. It is for organizations whose identity provider speaks SAML 2.0 rather than OIDC. The control plane acts as the SAML Service Provider: Agav opens a browser to the control plane, which runs the SAML dance with the IdP server-side and mints the same identity proof the other flows produce. The CLI never parses SAML, so `--saml` needs no `--issuer`/`--client-id`; it requires only a browser on the local machine.

The flows differ only in how the identity proof is obtained; all exchange it with the control plane for a policy and a short-lived gateway credential, then cache the result (encrypted, owner-only) under `~/.agav/enterprise/`. The control plane is never on the inference path. Restart Agav after login or logout to apply the change.

### Audit events (SIEM)

When an audit sink is configured, `agav login`/`agav logout` emit a secret-free JSON event per action (`login.attempt`, `login.success`, `login.failure`, `logout`) to the sink via `POST`. Each event carries the action, the login flow, the control-plane origin, the subject (on success), a reason **code** (on failure), an ISO-8601 timestamp, and `source: "agav-cli"` — never an `id_token`, gateway token, authorization code, or PKCE verifier. The failure `reason` is a fixed, allowlisted code (e.g. `unauthorized`, `network_error`, `timed_out`, `cancelled`, `protocol_error`, `error`), never a raw error message — so a message that happens to echo server content can never leak to the SIEM. Full error details still go to local stderr. Emission is best-effort: a slow, unreachable, or misconfigured sink never blocks or fails login.

Configure the sink (an HTTPS endpoint) by either:

- the `auditSink` field in the [organization policy](./configuration#organization-managed-configuration) (admin-shipped; preferred), or
- the `AGAV_AUDIT_SINK` environment variable (local/dev).

With no sink configured, no events are emitted.

## App server subcommand

`agav app-server --stdio` starts a long-lived JSON-RPC 2.0 server over stdin and stdout for desktop apps and other external clients. It does not load the TUI or Ink.

```bash
agav app-server --stdio
```

- **Transport:** One JSON-RPC 2.0 message per line (NDJSON; `\r\n` accepted on input). `stdout` carries only protocol responses; logs and CLI errors go to `stderr`. Blank lines are ignored.
- **Flags:** `--stdio` is required. Unknown flags, extra arguments, and `-c`/`--config` exit with status `1` and print an error to `stderr`.
- **Notifications:** Messages without an `id` field never receive a response.
- **Exit:** `shutdown` responds with `result: null`, flushes `stdout`, and exits with status `0`. Closing `stdin` (EOF) also exits with status `0`.

### Methods

| Method | When allowed | Params | Result |
| --- | --- | --- | --- |
| `initialize` | Must be the first request (calling it a second time returns `-32600`) | Optional JSON object | `{ protocolVersion: 1, agavVersion, platform, capabilities: {} }` |
| `shutdown` | After `initialize` | Optional JSON object | `null`, then exits with status `0` |

### Error codes

| Code | Meaning |
| --- | --- |
| `-32700` | Parse error — malformed JSON (`id` is `null`) |
| `-32600` | Invalid Request — non-object or batch array, missing `jsonrpc: "2.0"`, invalid `method`/`id`, or duplicate `initialize` |
| `-32601` | Method not found — unknown method after `initialize` |
| `-32602` | Invalid params — `params` provided on `initialize` or `shutdown` is not a plain object |
| `-32002` | Server not initialized — any request sent before `initialize` |

### Example session

```json
-> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}
<- {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agavVersion":"0.3.0-beta.1","platform":"linux","capabilities":{}}}
-> {"jsonrpc":"2.0","id":2,"method":"shutdown"}
<- {"jsonrpc":"2.0","id":2,"result":null}
```
