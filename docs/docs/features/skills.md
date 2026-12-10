---
title: Skills
description: Use, install, and create reusable Agav skill instructions
order: 3
---

# Skills

Skills are reusable instruction packages that extend Agav with domain-specific procedures. Each skill is a `SKILL.md` file — YAML front-matter declaring metadata, followed by a Markdown body containing the instructions the LLM follows when the skill is activated. Skills let you encode repeatable workflows (code review, test generation, research) and share them across projects and teams.

## Loading order

Skills are loaded from three tiers. A skill in a later tier with the same slug replaces the earlier definition:

| Tier | Location | Override priority |
|------|----------|-------------------|
| Bundled | Shipped with Agav binary | Lowest |
| Global | `~/.agav/skills/` | Middle |
| Project | `.agav/skills/` in the working directory | Highest |

> **Windows:** `~/.agav/` paths resolve to `%USERPROFILE%\.agav\`.

When a project skill overrides a bundled or global skill, the override is tracked and shown as `(project, overrides bundled)` in `/skills list` and `/skills info`.

If two skills in the same tier share a slug, the second is skipped with a warning. Skills whose slug collides with a built-in command name (e.g. `help`, `plan`, `model`) are also silently skipped.

Bundled skills are compiled directly into the binary, so they work even when running from a compiled build where file system paths are unavailable.

## Bundled skills

Agav ships with 21 bundled skills. **They are disabled by default** — each is
compiled into the binary but opt-in, so none are offered to the model or exposed
as a slash command until you enable it with `/skills enable <name>` (see
[Enabling bundled skills](#enabling-bundled-skills)). Global and project skills
remain enabled by default.

| Skill | Description | Invocation |
|-------|-------------|------------|
| `code-review` | Review code changes for bugs, security issues, and improvements | auto + manual |
| `data-clean` | Clean up and analyze CSV/Excel data for non-analysts | auto + manual |
| `deep-research` | Multi-source research on a topic with citations | manual |
| `diagnose` | Diagnose and fix errors and bugs | auto + manual |
| `doc-gen` | Generate documentation for code | auto + manual |
| `docx` | Create, read, edit, and review Word .docx documents | auto + manual |
| `email-draft` | Draft emails and replies with the right tone — never sends them | auto + manual |
| `explain` | Explain code in plain language | auto + manual |
| `file-organizer` | Clean up a messy folder with a dry-run plan before moving anything | auto + manual |
| `git-commit` | Generate a commit message from staged changes | auto + manual |
| `meeting-notes` | Turn raw meeting notes or transcripts into structured minutes | auto + manual |
| `pdf` | Extract text from, merge, split, and fill PDF files | auto + manual |
| `plain-language` | Rewrite text to be clear and understandable for any reader | auto + manual |
| `pptx` | Create and edit PowerPoint .pptx presentations | auto + manual |
| `refactor` | Suggest and apply code refactoring | auto + manual |
| `security-scan` | Check code for security vulnerabilities | manual |
| `simplify` | Reduce complexity and simplify code | auto + manual |
| `skill-creator` | Guide for authoring a new agav skill (SKILL.md) | manual |
| `summarize` | Summarize documents, web pages, or pasted text at any depth | auto + manual |
| `test-writer` | Generate unit tests for existing code | auto + manual |
| `xlsx` | Create, read, and edit Excel .xlsx spreadsheets and CSV files | auto + manual |

## Using skills

Skills can be invoked in two ways depending on their `invocation` setting:

- **`user`** — called explicitly as a slash command: `/code-review src/auth.ts`
- **`agav`** — selected automatically by the LLM when a query matches the skill's triggers
- **`both`** — available both ways

```text
/code-review review the staged changes
/security-scan src/auth
/explain src/config/config.ts
```

### Watch a running skill

Skills activated through `activate_skill` appear in the live subagent overview as **Skill: <name>**, including when you invoke a `both` skill such as `/explain`. While the main turn is running, use **↑ / ↓** to select the skill, **Enter** to inspect it, and **Tab** to return to the overview.

Manual-only (`invocation: user`) skills such as `/security-scan` display their detail panel directly while running; you do not need to press Enter. Before the first activity event, this path shows a “Running skill” spinner.

The detail panel shows the task, reasoning summary when the provider emits one, streaming text, and **Recent actions (up to 10)**. Recent actions retain tool inputs, statuses, and available edit diffs across model messages — they do not disappear just because the model starts its next response. This is a recent-activity view, not a complete tool log.

The session footer includes skill token usage as provider usage events arrive: **↑** input, **↓** output, **⇢** cache reads, and **⇠** cache writes when present. Completion does not add the skill total a second time. Usage already reported is retained after failure or cancellation; emitted or thrown errors record an unsuccessful trace, but interruption alone does not guarantee that trace status. Unreported provider usage cannot be counted.

Tool-activated skill entries share the worker UI but do **not** support focused Esc cancellation. Return to the overview with Tab, then press Esc to cancel their parent turn. Individual focused cancellation applies only to actual `subagent` workers. Manual-only slash-command skills currently receive no turn cancellation signal; their progress panel does not make Esc a reliable way to stop them.

### Permissions still apply

A live progress panel does not approve actions. Tool-activated skills inherit the session's permission mode and route sensitive-action approvals to the main terminal. Review the tool input and available diff before approving; `--deny-writes` continues to block designated file-mutating/destructive tools, but is not a universal read-only or network-side-effect boundary.

Manual-only slash-command skills currently run without an interactive confirmation handler. In `ask` mode, operations requiring confirmation are refused and fenced shell blocks are skipped rather than approved silently. Use a read-only task in this mode; do not switch to `--auto-accept` merely to bypass a refusal. See [Security](/reference/security) for permission modes and [Shell blocks](#shell-blocks) for their specific behavior.

### Automatic dispatch

When a user message starts with `[skill:<name>]`, Agav immediately activates that skill without planning. This is used internally by the LLM for automatic skill selection.

### Dynamic context variables

Skill bodies support two placeholder variables that are replaced at runtime:

- **`$ARGUMENTS`** — replaced with the user's arguments, or `"(no arguments)"` if none
- **`$CWD`** — replaced with the current working directory

### Steer integration

Active directives from `/steer` are appended to the skill's system prompt, so user guidance applies even inside skill execution.

## Installing skills

### From a local file or directory

```text
/skills add ./path/to/skill-dir
/skills add ./path/to/SKILL.md
```

When pointing to a directory, Agav copies the entire tree (excluding `.git`, `node_modules`, `.venv`, and `__pycache__`). When pointing to a bare SKILL.md file, it copies the file plus sibling asset directories (`scripts/`, `references/`, `assets/`) if present.

**Batch install:** If the target directory contains no `SKILL.md` at the root but has subdirectories with `SKILL.md` files, all subdirectories are installed independently. Failures in one skill don't block others.

**Size limits:** Installations are capped at 200 files and 10 MB total. Exceeding either limit is refused before any files are copied.

### From a URL

```text
/skills add https://github.com/org/repo/blob/main/skills/my-skill/SKILL.md
```

Agav normalizes common GitHub URL formats automatically:
- `github.com/.../blob/...` → raw content URL
- `github.com/.../tree/...` → raw content URL with `/SKILL.md` appended
- Bare repo URL → appends `/HEAD/SKILL.md`

If the URL returns an HTML page instead of Markdown, Agav reports a clear error rather than a confusing validation failure.

**GitHub batch install:** If a single URL 404s, Agav checks whether the URL points to a directory containing multiple skill subdirectories and installs all of them.

### From the marketplace

```text
/skills marketplace              # Browse available skills interactively
/skills marketplace 3            # Install skill #3 directly
```

The marketplace opens an interactive TUI with two tabs — **Marketplace** (browse
and install) and **Installed** (manage what you already have):
- **Tab** to switch between the Marketplace and Installed tabs
- **↑↓** to navigate, **←→** to page (5 skills per page)
- **s** to search by name or description
- **ENTER** to install the selected marketplace skill
- In the Installed tab, **d** (or **ENTER**) toggles a skill between enabled and
  disabled — this works on bundled skills too
- **r** to refresh the catalog
- **ESC** to exit

Already-installed skills show a `✓ installed` badge and cannot be reinstalled.
In the Installed tab each skill shows its origin and an `[enabled]`/`[disabled]`
state.

### Removing skills

```text
/skills remove skill-name
/skills rm skill-name            # alias
/skills clear                    # remove ALL global skills
```

Only **global** (user-installed) skills can be removed. Bundled skills live
inside the binary and project skills belong to the repo, so `remove` on one of
those reports an error and points you to `/skills disable` instead. Removing a
global skill also clears any disabled state it had, so reinstalling it later
starts enabled again.

Restart Agav after installing or removing a skill.

### Enabling bundled skills

Bundled skills ship **disabled by default**, so you opt into the ones you want:

```text
/skills enable pdf               # turn a bundled skill on
/skills disable pdf              # turn it back off
```

A disabled skill is excluded from the catalog the model sees, has no slash
command, and cannot be activated — but it still appears in `/skills list` marked
`[disabled]` so you can enable it, and `/skills info <name>` reports
`Status: disabled` (`Status: enabled` otherwise). Enabling one records an explicit opt-in; the
choice is stored in `~/.agav/skills/registry.json` and survives upgrades.
Restart Agav after enabling or disabling a skill.

Global and project skills behave the opposite way: they are enabled by default
and `/skills disable` turns them off. Bundled skills are compiled into the
binary, so they cannot be removed with `/skills remove` or `/skills clear` —
disable them instead.

You can also toggle skills from the Installed tab of `/skills marketplace`
(press **d**), or from outside a session with the CLI:

```bash
agav skills list                 # all skills grouped by origin, with state
agav skills list --origin project  # only bundled, global or project skills
agav skills list --json          # JSON array of slug, origin and enabled (works with --origin; [] when none)
agav skills disable pdf          # disable (bundled skills included)
agav skills enable pdf           # re-enable
agav skills info pdf             # show details, as /skills info does
agav skills add <url|path>       # install
agav skills remove <name>        # uninstall a global skill
agav skills clear                # remove all user-installed skills
```

## Creating a skill

A skill is a directory containing a `SKILL.md` file — YAML front-matter followed by instruction body:

```markdown
---
name: api-review
description: Review API changes for compatibility risks
version: 1.0.0
invocation: both
allowed-tools:
  - read_file
  - grep_search
tags:
  - api
  - review
---

# API Review

Inspect the requested API changes and report compatibility risks.

Check $ARGUMENTS for the files to review. Working directory is $CWD.
```

### Frontmatter fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | yes | Unique identifier. Must be lowercase letters, digits, and single hyphens (`my-skill-2`), max 64 chars. |
| `description` | string | yes | One-line description, max 1024 chars. |
| `version` | string | no | Semver version string. Recommended but not enforced. |
| `invocation` | `user` \| `agav` \| `both` | no | How the skill can be triggered. Default: `both`. |
| `allowed-tools` | string[] | no | Whitelist of tools the skill can use. Supports parenthesized qualifiers like `Bash(npm run test:*)`. |
| `disallowed-tools` | string[] | no | Blacklist of tools removed from the skill's registry. |
| `model` | string | no | LLM model override for this skill. |
| `effort` | string | no | Reasoning effort override. |
| `tags` | string[] | no | Keywords for search and automatic trigger scoring. |
| `license` | string | no | License name or file reference. |
| `compatibility` | string | no | Environment requirements (max 500 chars). |
| `metadata` | Record | no | Arbitrary key-value pairs. Agav reads its own extension fields from here as a fallback, so skills authored for other platforms that nest extensions under `metadata:` work the same. |

### Tool name compatibility

The `allowed-tools` and `disallowed-tools` fields accept both Agav tool names and agentskills.io spec names. Spec names are automatically mapped at runtime:

| Spec name | Agav name |
|-----------|-----------|
| `Bash` | `run_command` |
| `Read` | `read_file` |
| `Write` | `write_file` |
| `Edit`, `MultiEdit` | `edit_file` |
| `Grep` | `grep_search` |
| `Glob` | `find_files` |
| `LS` | `list_directory` |
| `WebSearch` | `web_search` |
| `WebFetch` | `fetch_url` |
| `NotebookRead` | `read_notebook` |
| `NotebookEdit` | `edit_notebook` |
| `TodoRead`, `TodoWrite` | `update_plan` |

### Shell blocks

Skill bodies can contain fenced shell blocks (`` ```sh ``) that execute at runtime. Execution respects the active permission mode:

- **`deny-writes`** — shell blocks are always skipped
- **`ask`** — each block requires explicit user confirmation; if no confirmation handler is available (as with manual-only slash-command skills), it is skipped
- **`auto-accept`** — blocks execute without prompting

Shell blocks execute before the restricted tool registry is built, so tool allow/disallow lists do not filter them. They use the shared shell runner with the default sandbox, credential-filtered environment, process-group cleanup, and the skill's cancellation signal when supplied. Confirmation does not bypass sandboxing. A shell failure fails the skill rather than silently substituting empty output. They do not use `run_command`'s destructive-command filtering or streamed logs. Install only trusted skills with shell blocks.

Shell blocks have a 10-second timeout. With the default Windows restricted-token backend (or no backend on Windows), they use `cmd.exe`, even when Agav was launched from PowerShell or Git Bash. macOS/Linux and Docker use `/bin/sh`. The `sh` fence opts into execution; it does not select Bash or PowerShell. Use commands compatible with the target shell, or omit executable blocks in portable skills. `sandboxRequired` does not gate this preprocessing step.

## Execution sandboxing

Skills run with a restricted tool registry:
- Only tools listed in `allowed-tools` are available (or all tools if no whitelist is set)
- Tools listed in `disallowed-tools` are removed
- `subagent` and `activate_skill` are always removed — skills cannot nest or activate other skills

## Validation

Agav validates skills before installing or loading them. Validation checks include:

- **Required fields** — `name`, `description`, and a non-empty instruction body must be present; `version` is optional
- **Name format** — must be lowercase with single hyphens, no leading/trailing hyphens
- **Directory name** — must match the skill `name` when installed in a dedicated directory
- **Size limits** — maximum 64 KB file size
- **Field length limits** — name ≤64 chars, description ≤1024 chars, compatibility ≤500 chars
- **Dangerous patterns** — blocks skills containing prompt injection strings (`ignore all previous instructions`, `ignore all prior`, `disregard previous`), pipe-to-shell commands (`curl ... | bash`, `wget ... | bash`), `eval()`, `rm -rf /`, `chmod 777`, `sudo` piping, or `base64 | bash`
- **Tool name checks** — unknown tool names in `allowed-tools` and `disallowed-tools` produce warnings with "did you mean?" suggestions

Blocking failures prevent installation. Naming non-conformance produces warnings but the skill still loads.

## Skill improvement

Agav tracks skill usage and automatically evolves trigger matching over time:

- **Traces** — recorded executions are logged under `~/.agav/skills/<skill-slug>/.agav/traces.jsonl`, even for project or bundled skills (timestamp, query snippet, tokens, success)
- **Statistics** — `/skills info <name>` shows `Usage: No recorded runs` until a trace exists. After that it shows total runs, average tokens per run, and success rate. `0% success` means recorded runs exist and none succeeded
- **Trigger phrases** — auto-generated positive and negative triggers from the skill's name, description, and tags
- **Trigger scoring** — user queries are scored against triggers to decide automatic activation (multi-word matches score higher, negative triggers reduce the score)
- **Optimization notes** — after 3+ runs, Agav generates suggestions (e.g., "tighten instructions to reduce token usage")
- **Background improvement** — every 15 turns, triggers, runtime prompts, and optimization notes are refreshed for all skills

## Related

- [Author and Evolve a Skill](/guides/create-search-skill) — full walkthrough
- [Compose Agents, Skills, and Tools](/guides/agent-skill-tool-combinations) — using skills with agents
