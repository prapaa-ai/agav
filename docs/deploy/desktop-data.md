# Desktop app data location and CLI migration

Status: Proposed (decision record for [#1435](https://github.com/prapaa-ai/agav/issues/1435), part of [#1419](https://github.com/prapaa-ai/agav/issues/1419)).

## Decision

The desktop app uses its **own OS-standard data directory** instead of sharing `~/.agav` with the standalone CLI, and offers an **opt-in, copy-based import** from `~/.agav` during onboarding (and later from Settings).

- **Project-level `.agav/`** (inside each repository) remains shared automatically between the CLI and desktop app because both open the same workspace directory.
- **Global CLI state (`~/.agav`)** is never modified by onboarding or import; the desktop app reads from it as a source and copies selected items into its own data directory.
- **Shell-only UI state** (window geometry, update channel, sidebar layout) lives alongside the desktop app's OS data folder rather than inside `~/.agav`.

## Data locations by OS

The desktop shell sets an `AGAV_HOME` override when spawning its bundled `agav` engine so the engine stores all global state under the desktop app's data root (reusing the `AGAV_HOME` environment variable name already used by `scripts/install.sh`).

| OS | Desktop data root (`AGAV_HOME` passed to bundled engine) | Standalone CLI root  |
| --- | --- | --- |
| macOS | `~/Library/Application Support/Agav` | `~/.agav` |
| Windows | `%APPDATA%\Agav` | `%USERPROFILE%\.agav` |
| Linux | `$XDG_DATA_HOME/agav` (defaults to `~/.local/share/agav`) | `~/.agav` |

> **Note:** On Linux, if `XDG_DATA_HOME` is unset or empty, fall back to `~/.local/share/agav` per the XDG Base Directory specification.

### Required engine prerequisite

Today, `getAgavDir()` in `source/config/config.ts` hardcodes `join(homedir(), ".agav")` with no override, and several modules construct `~/.agav` paths directly via `homedir()` (for example `source/mcp/oauth.ts`, global `keybindings.json`, and `prompt-history.json`). Before the desktop app can rely on a separate root:

- `getAgavDir()` must honor `AGAV_HOME` when set (falling back to `~/.agav` when unset).
- Every hardcoded `join(homedir(), ".agav", ...)` call site in `source/` must route through `getAgavDir()` so desktop runs never read or write `~/.agav` implicitly.

## Data inventory and classification

During onboarding and Settings re-import, local CLI data falls into three categories.

### Portable (copy / import by selection)

| Path / item | Action | Notes |
| --- | --- | --- |
| `history/` | Imported (optional) | Saved session transcripts. Legacy records without `version` or `updatedAt` are supported; newer-version records are reported as requiring an update (see [Version skew](#version-skew)). |
| `session-runtimes/` | Imported (optional) | Runtime records and `.transcripts/`. Active sessions detected via `#1440` are skipped or require user confirmation/wait so in-flight state is not copied mid-write. |
| `projects/*/memory` (+ `project.json`) | Imported (optional) | Per-project memories (`MEMORY.md` and note files). `project.json` helps map hashes back to real repo paths (`#1437`); entries for deleted repos are still preserved and labeled clearly. |
| `config.json` | Imported (merged, optional) | User settings, provider/model defaults, and `mcpServers` definitions. Non-portable keys or paths are validated; existing desktop values are never silently overwritten. |
| `AGAV.md` | Imported (optional) | Global user instructions. |
| `keybindings.json` | Imported (optional) | Global keybindings. |
| `recent-models.json` | Imported (optional) | Recent model selections. |
| `prompt-history.json` | Imported (optional) | Prompt recall history. |
| `skills/` | Imported (optional) | User-installed global skills. |
| `agents/` | Imported (optional) | User-installed global agents and `registry.json`. |
| `plugins/` | Imported (optional) | User-installed global plugins. |
| `workflows/` | Imported (optional) | User-defined workflows. |
| `scheduled-tasks.json` | Imported **disabled** (optional) | Copied with tasks disabled by default so the same schedule cannot fire twice across both the standalone CLI and desktop app. Users explicitly enable the tasks they want the desktop app to own. |

### User-bound secrets

| Path / item | Action | Notes |
| --- | --- | --- |
| Encrypted keys in `config.json` | Imported with `config.json` (opt-in) | `source/utils/encrypt.ts` derives its AES-256-GCM key from `${homedir()}:${userInfo().username}:agav-keyring`, not the data directory path. Copied keys remain decryptable on the same machine and OS user without re-entry. |
| `account/` | **Skipped by default** (re-sign-in) | Avoids duplicating session/refresh tokens across two independent runtimes. Users sign in once in the desktop app. |
| `mcp-auth/` | **Skipped by default** (re-authenticate) | MCP server *definitions* (`mcpServers` in `config.json`) are imported, but OAuth tokens in `mcp-auth/` are skipped by default because rotating refresh tokens copied into two stores can invalidate one another. Users re-authenticate MCP servers from the desktop app when first used (or opt in explicitly if a future flag supports it). |

> **Environment variable API keys on macOS/Linux:** While `source/config/config.ts` reads `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc. from `process.env`, GUI apps launched from Finder, the Dock, or desktop menus on macOS and Linux do **not** automatically inherit variables exported in `~/.zshrc` or `~/.bashrc`. On Windows, User/System environment variables are inherited normally. The desktop shell should document this clearly (and optionally resolve login-shell env in a follow-up) rather than assuming shell exports are available.

### Never migrated (machine-specific / ephemeral)

| Path / item | Action | Reason |
| --- | --- | --- |
| `packages/` | Skipped | Installed standalone CLI binaries and release links; desktop bundles its own pinned engine. |
| `background-jobs/` | Skipped | Runtime job queue tied to CLI processes and PIDs. |
| `sandbox/` | Skipped | Runtime sandbox state and temp artifacts. |
| `voice/` | Skipped | Downloaded local voice model binaries (large, re-downloaded on demand). |
| `update-state.json` | Skipped | CLI self-updater state; desktop uses its own app updater (`docs/deploy/desktop-versioning.md`). |
| `launch-state.json` | Skipped | Per-installation launch bookkeeping. |
| `session-state.json` | Skipped | Ephemeral interactive session pointer. |
| `locks/` | Skipped | Process-local lock files. |

### Shared without copying

- **Project-level `.agav/`** inside any opened repository (project `config.json`, `AGAV.md`, `keybindings.json`, project skills/agents/workflows) is read directly from the workspace by both the CLI and the desktop app.

## CLI `--uninstall --purge` behavior

Because the desktop app stores its data outside `~/.agav` (`%USERPROFILE%\.agav`):

- `scripts/install.sh --uninstall --purge` and `scripts/install.ps1 --purge` **continue to delete only the standalone CLI's `~/.agav` (or `%USERPROFILE%\.agav`) directory** and will not affect desktop app data.
- Both scripts' uninstall output should note (when relevant) that purging the CLI removes only CLI data and leaves desktop app data untouched.
- Removing desktop app data is handled independently by the desktop app's own Settings / uninstaller flow.

## Re-running migration from Settings

Yes — migration is **re-runnable later from Settings** as a **one-way CLI → Desktop** import:

- Always runs a dry-run preview first (via `agav data import --dry-run` / `agav data inventory --json`).
- Creates a verified snapshot backup of the desktop data root before applying changes (`agav data backup`, `#1439`).
- Uses merge/skip semantics by default: new items are imported, while existing desktop items are **never silently overwritten** (conflicts are shown and skipped unless explicitly selected).
- Does **not** perform automatic two-way sync or push desktop changes back into `~/.agav`.

After onboarding, sessions, memories, and global settings in the standalone CLI and desktop app evolve independently unless the user re-runs import. Cross-surface continuity (CLI ↔ desktop ↔ mobile) is left for future cloud/account sync rather than shared local files.

## Version skew

Per [desktop-versioning.md](./desktop-versioning.md) (from [#1422](https://github.com/prapaa-ai/agav/issues/1422)), the desktop app bundles a pinned `agav` engine that can lag behind (or differ from) a separately installed standalone CLI.

- **At runtime:** Separate folders prevent the standalone CLI and the bundled engine from writing conflicting schemas, lock files, or scheduled jobs into each other's state.
- **During import / rollback:** A user may still import from a `~/.agav` written by a newer CLI, or roll back the desktop app to an older bundled engine. Therefore [#1432](https://github.com/prapaa-ai/agav/issues/1432) remains required: records whose schema `version` is higher than the engine supports must surface an *"update required"* message rather than being reported as corrupt, and must never be overwritten.

## Why not share `~/.agav`?

Sharing `~/.agav` (Option 1) would give dual CLI + desktop users immediate session continuity with no copying, and requires less upfront path refactoring. However, it was rejected because:

1. **Version skew and concurrent writes:** Two independently updated engines (weekly CLI vs pinned desktop bundle) sharing one folder risk schema mismatches, race conditions on `config.json`/`locks/`, and duplicate execution of `scheduled-tasks.json` or `background-jobs/`.
2. **Uninstall blast radius:** Existing CLI `--uninstall --purge` scripts (and user habit of deleting `~/.agav`) wipe the entire folder, which would destroy desktop app data.
3. **OS and distribution fit:** macOS App Sandbox/notarization, Windows installers, OS backups, and enterprise/MDM policies all expect desktop apps to store data in OS-standard app data locations rather than dotfiles in `$HOME`.
4. **Long-term direction:** Future multi-surface sync (desktop, CLI, mobile) belongs in a sync/control-plane layer, not shared local JSON files.

For desktop-only users, the divergence tradeoff does not apply. For dual CLI + desktop users, onboarding states clearly that import copies existing CLI data once and keeps future state separate (while project-level `.agav/` stays shared).

## Related issues

- Parent: [#1419](https://github.com/prapaa-ai/agav/issues/1419) — Desktop app: kickoff for macOS, Windows and Linux
- Related:
  - [#1422](https://github.com/prapaa-ai/agav/issues/1422) — Decide desktop app versioning and update channels (closed; see [desktop-versioning.md](./desktop-versioning.md))
  - [#1432](https://github.com/prapaa-ai/agav/issues/1432) — Show sessions from a newer Agav as "update required" instead of corrupt (open)
- Implementing issues:
  - [#1436](https://github.com/prapaa-ai/agav/issues/1436) — Add `agav data inventory --json` to report existing local data without changing it
  - [#1437](https://github.com/prapaa-ai/agav/issues/1437) — Record the project path next to per-project memories
  - [#1438](https://github.com/prapaa-ai/agav/issues/1438) — Add a schema version to saved session history records
  - [#1439](https://github.com/prapaa-ai/agav/issues/1439) — Add `agav data backup` for a verified snapshot of local data
  - [#1440](https://github.com/prapaa-ai/agav/issues/1440) — Add `agav sessions list --active` to detect running sessions
  - [#1441](https://github.com/prapaa-ai/agav/issues/1441) — Add `agav data import` with dry run, starting with sessions
  - [#1442](https://github.com/prapaa-ai/agav/issues/1442) — Import per-project memories with `agav data import --only memories`
  - [#1443](https://github.com/prapaa-ai/agav/issues/1443) — Import config, instructions and preferences with `agav data import --only settings`
  - [#1444](https://github.com/prapaa-ai/agav/issues/1444) — Import skills, agents, plugins and workflows with `agav data import --only extensions`
  - [#1445](https://github.com/prapaa-ai/agav/issues/1445) — Design the desktop onboarding "Bring your CLI setup" step
  - [#1446](https://github.com/prapaa-ai/agav/issues/1446) — Add a realistic `~/.agav` test fixture and run data-folder tests on macOS, Linux and Windows (closed)
