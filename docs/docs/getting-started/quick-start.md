---
title: Your First Repository Task
description: Explore a real repository and make one small reviewed change with Agav
order: 4
---

# Your First Repository Task

This walkthrough uses [prapaa-ai/hello-agav](https://github.com/prapaa-ai/hello-agav), a tiny Python CLI that greets you and counts its own runs. It is small enough to explore in five minutes and has one obvious thing to improve. You can use the same prompts in your own repository.

## 1. Open the repository root

```bash
git clone https://github.com/prapaa-ai/hello-agav.git
cd hello-agav
git status --short
```

Start Agav from the directory that contains the whole project. Agav treats that folder as the project root, so it uses it to decide which files it can see, which project settings to load, and which `@file` suggestions to offer.

## 2. Start read-only mode

```bash
agav --provider openai --model gpt-5.4-mini --deny-writes
```

`--deny-writes` lets Agav inspect the repository while blocking edits. Replace the provider and model if you configured a different one.

The interactive session opens with a compact Unicode braille shell logo, `Agav v<version>`, and **Stay in the Shell.**, followed by a dim line with the launch provider/model and project directory (for example `anthropic/claude-sonnet-4-5 · ~/Repos/agav`, with the path shortened to fit). The text sits beside the logo on wider terminals and stacks below it on narrow ones. The footer shows your current provider, model, effort, and session token usage; the logo is a static banner, not a new thinking animation.

## 3. Ask a focused first question

Paste this prompt:

```text
I am new to this repository. Read @README.md and inspect only the files needed to explain:

1. what the project does
2. its main entry point
3. how to run it locally
4. one small first contribution I could make

Cite the file paths you used and do not change anything.
```

Typing `@` opens file suggestions. Choose a path with Up or Down, then press Enter or Tab to attach it. An attachment gives Agav exact context; the question tells it what to do with that context.

For this repository, the answer should identify `main.py` as the entry point and explain how it calls `greeting.py` to build the message and `counter.py` to track runs via `state.json`.

## 4. Narrow the investigation

Follow the broad tour with one concrete path through the code:

```text
Trace how @main.py calls @greeting.py and @counter.py.
List the files in execution order and explain each responsibility.
Do not change anything.
```

Focused follow-ups are easier to verify than repeatedly asking for a complete repository summary.

If Agav activates a skill or delegates work to subagents, their live progress appears below the transcript. While the main turn is running, use **↑ / ↓** to select a worker, **Enter** to inspect its task and recent tool actions, and **Tab** to return to the overview. Manual-only skills show their detail panel directly. See [Skills](/features/skills#watch-a-running-skill) and [Coordinate Parallel Subagents](/guides/parallel-agents) for the differences.

Markdown links in terminal replies display as `label (URL)`, with a bare URL shown only once. Long URLs wrap with the terminal width, and detected URL fragments remain clickable across wrapped lines. Click the visible URL to open it in a browser where one is available. On a remote or headless terminal, copy the URL into your local browser if opening it is unavailable; see [Troubleshooting](/reference/troubleshooting).

Terminal and desktop replies render a subset of LaTeX math as Unicode. For example, `$E = mc^2$` becomes `E = mc²`. Inline `$...$` and `\(...\)`, and display `$$...$$` and `\[...\]`, support common Greek letters, operators, fractions, roots, and superscripts/subscripts.

On their own line, `$$...$$` and `\[...\]` can show `\boxed{...}` with a border and matrices with aligned rows and columns. `$K^T$` renders as `Kᵀ`. In prose, table cells, or narrow terminals, matrices use compact notation: `\begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}` becomes `[1, 2; 3, 4]`.

Common matrix, aligned equation, and `cases` environments also work without surrounding math delimiters. This is not full LaTeX typesetting: unsupported formulas remain literal, and code spans, code blocks, and link destinations are left unchanged.

## 5. Make one controlled change

Exit Agav, then restart without `--deny-writes`:

```bash
agav --provider openai --model gpt-5.4-mini
```

Ask for a small change with a clear boundary:

```text
The setup section in @README.md says "Install dependencies and run" but this
project has no external dependencies — it is pure Python. Fix the setup
instructions to be accurate. Preserve the existing style, change no other files.
```

The default `ask` mode pauses before sensitive actions and shows edit diffs. Check the file path and proposed change before approving. Reject the action and clarify your request if it is broader than expected.

## 6. Review the result

After Agav finishes, review the repository yourself:

```bash
git status --short
git diff
```

These commands distinguish Agav's work from changes that already existed. Use `/undo` before exiting Agav to restore a tracked file edit, or use your normal Git workflow afterward.

## Tips for longer sessions

- Use `/compact` to reclaim context if the conversation gets long — it summarises history without starting over.
- Use `/undo` to revert the last file edit without leaving Agav.
- Resume a past session with `agav -r` instead of starting from scratch.

## What you learned

You now know the core Agav loop:

1. open the repository root
2. begin read-only when learning unfamiliar code
3. attach exact context and ask a specific question
4. narrow the scope before requesting a change
5. review confirmations, diffs, and Git state

For scripting and CI, see [non-interactive mode](/workflows/non-interactive) — `agav run` and `agav --print` let you use the same agent from pipelines and automation.

Next: [add project instructions and defaults](/getting-started/projects), or learn more about [files and context](/workflows/files-and-context).
