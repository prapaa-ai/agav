---
title: Keybindings
description: Default terminal shortcuts and global or project overrides
order: 5
---

# Keybindings

Agav loads defaults, then `~/.agav/keybindings.json`, then `./.agav/keybindings.json`. Project bindings replace global or default bindings for the same action. On Windows, `~/.agav/` resolves to `%USERPROFILE%\.agav\`.

| Action | Default |
| --- | --- |
| Cancel current turn / focused subagent, or dismiss active UI | `Esc` |
| Expand tool detail | `Ctrl+K Ctrl+E` |
| Plan detail panel | `Ctrl+G` |
| Toggle thinking text | `Ctrl+T` |
| Toggle compaction summary | `Ctrl+O` |
| Pause / resume generation | `Ctrl+B`, or `Alt+P` (`Option+P` on macOS) |
| Scroll up / down | `Ctrl+Up` / `Ctrl+Down`, or `Shift+Up` / `Shift+Down` |
| Scroll to top / bottom | `Shift+Alt+Up` / `Shift+Alt+Down` (`Shift+Option` on macOS) |
| Select subagent | `↑` / `↓` |
| Inspect subagent | `Enter` |
| Back to overview | `Tab` |
| Insert newline | `Ctrl+J`, or `Shift+Enter` / `Alt+Enter` when the terminal sends them |
| Submit | `Enter` |
| Prompt history | `Up` / `Down` |
| Exit, or copy an active Agav selection | `Ctrl+C` |
| Clear input | `Ctrl+U` |
| Delete previous word | `Ctrl+W` |
| Edit last prompt | `Ctrl+P` |
| Edit prompt in `$VISUAL` / `$EDITOR` (`editExternal`) | `Ctrl+X Ctrl+E` |
| Retry last turn | `Ctrl+R` |
| Command palette | `Ctrl+K Ctrl+P` |
| Show keybindings | `Ctrl+K Ctrl+S` |
| Clear screen | `Ctrl+L` |
| Detach a worker-owned session, including at approval prompts (`detachSession`) | `Ctrl+D` |
| Cut the selected text in an approval prompt's feedback field | `Ctrl+X` |
| Open the request queue when requests are queued; otherwise exit while idle with an empty prompt | `Ctrl+Q` |

## Ctrl, Cmd, and Option on macOS

Shortcuts shown as **Ctrl** use the **Control** key (`⌃`), which every Mac keyboard has. **Alt** shortcuts use **Option** (`⌥`). See [How Agav writes keys](#how-agav-writes-keys) for the symbols Agav's hints use on macOS.

Some terminals also report the **Cmd** key to Agav. These are terminals that speak the [Kitty keyboard protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/): Kitty, Ghostty, WezTerm, recent iTerm2, and the integrated terminal of VS Code 1.109.5 or newer and editors built on it, such as Cursor. In them, Cmd works anywhere Ctrl does, and Agav's hints show both forms, for example `⌃T / ⌘T`. Which one works depends on your terminal or editor, because each keeps some shortcuts for itself. VS Code and Cursor, for example, handle many Ctrl and Cmd combinations before the terminal sees them. If one form does nothing, try the other. Terminal.app does not report Cmd, so use Control there.

Agav never offers Cmd for shortcuts that macOS apps keep: Cmd+Q (quit), Cmd+W (close), Cmd+C (copy), Cmd+V (paste), Cmd+X, Cmd+Z, Cmd+A, Cmd+H, Cmd+M, Cmd+Tab, and Cmd+Space. Use Control for `Ctrl+Q`, `Ctrl+W`, and `Ctrl+C`; pressing Cmd+Q would quit your terminal or editor.

> **VS Code and Cursor:** to send a shortcut the editor would otherwise take, such as `Ctrl+T`, to the terminal instead, add its command to `terminal.integrated.commandsToSkipShell` with a leading `-`, or set `terminal.integrated.sendKeybindingsToShell` to `true` to send most shortcuts to the terminal.

## How Agav writes keys

Every hint, footer and help text writes keys the same way, following your platform's conventions:

| Key | macOS | Windows and Linux |
| --- | --- | --- |
| Control | `⌃` (`⌃C`) | `Ctrl` (`Ctrl+C`) |
| Option / Alt | `⌥` (`⌥S`) | `Alt` (`Alt+S`) |
| Shift | `⇧` (`⇧⏎`) | `Shift` (`Shift+⏎`) |
| Cmd | `⌘` (`⌘T`) | — |
| Return / Enter | `⏎` | `⏎` |
| Delete / Backspace | `⌫` | `Backspace` |
| Arrows | `↑` `↓` `←` `→` | `↑` `↓` `←` `→` |
| Esc, Tab, Space | `Esc`, `Tab`, `Space` | `Esc`, `Tab`, `Space` |

macOS hints put the modifiers in Apple's order (`⌃⌥⇧⌘`) directly before the key, as in macOS menus. Windows and Linux spell modifiers out and join them with `+`. Hints read as the key followed by its action, for example `⏎ Save · Esc Cancel`.

Some terminal fonts cannot draw `⏎` and the modifier symbols, so Agav spells keys out instead (`Ctrl+C`, `Return` or `Enter`, `Option` or `Alt`) in the Linux virtual console, `TERM=dumb`, and the legacy Windows console host. Windows Terminal, VS Code, ConEmu and mintty draw the symbols. Set `AGAV_KEY_GLYPHS=0` to always spell keys out, or `AGAV_KEY_GLYPHS=1` to always draw the symbols.

The tables on this page use the spelled-out names, which are also what `keybindings.json` accepts.

## Mouse controls

Interactive Agav sessions support terminal mouse input when the terminal forwards mouse reports. Keyboard shortcuts remain available everywhere, including terminals without mouse support.

- **Left-click** selectable rows, tabs, links, prompt suggestions, footer actions, and confirmation controls where the current screen exposes them. Clicking a row in `/resume` opens that session. Destructive actions still require their own visible control or keyboard shortcut.
- **Hover** over supported list rows to move the same highlight used by the arrow keys, without opening or applying anything.
- **Mouse-wheel** navigation moves the active selection in pickers and lists, including login options, permission modes, effort levels, customization, agents, marketplace results, workflow environment checklists, and resource managers. Screens with their own scrollable details handle the wheel locally.
- **Drag** over Agav output selects text and copies it when the drag ends. Double-click selects and copies a word, and triple-click a line; both follow terminal display columns, so wide characters such as CJK text and emoji line up. Dragging across an input prompt positions or selects text according to the prompt editor. A drag or wheel movement over a confirmation control does not count as a click.
- **Click `copy`** on the first line of a complete fenced code block in an assistant reply to copy the block's raw text.
- **In the model picker**, Ctrl+Y copies the highlighted model ID without switching models. Click a model or press Enter to switch.
- **In a shell-tool approval**, click the command preview to expand or collapse it without making an approval decision. In resource-manager forms, use **Tab** and **Shift+Tab** to move forward and backward. In resource-manager lists, **Home** and **End** jump to the first and last entry that matches the current filter.
- **Right- and middle-click** are left to the terminal's normal behavior; Agav does not use them for in-app actions. A terminal context menu may temporarily interrupt mouse reporting, and Agav re-establishes tracking for later left-clicks.

Mouse controls are intentionally conservative around confirmations: the press and release must remain on the same visible left-click control, and a newly displayed prompt cannot be answered by the tail of an earlier double-click. If mouse input is unavailable, use the displayed keyboard labels.

For worker-owned turns, **Ctrl+D** closes the UI without cancelling or answering pending consent. Enable `backgroundJobsEnabled: true` in global config before starting the task. The shortcut works as soon as the worker is ready. With `backgroundJobsEnabled` enabled, randomized status-bar tips can show a detach hint using your configured chord; the shortcut does not depend on the hint being visible. Return with `agav --resume <session-id>` or `/resume`. Ctrl+X cuts selected feedback text at an approval prompt and starts the Ctrl+X Ctrl+E editor chord in the composer; Ctrl+Q manages the queue/idle exit. Neither is detach. See [Detached sessions](/features/detached-sessions) for requirements and cancellation semantics.

## Cancel versus exit

Press **Esc** to cancel the active turn and stay in Agav. For a worker-owned turn, this writes a durable, generation-bound cancellation request; it does not synchronously kill the worker or undo side effects. See [Detached sessions](/features/detached-sessions#detach-versus-cancellation). In an actual `subagent` detail view it cancels only that worker; from the overview it cancels the whole turn. Skill and named-agent progress entries share that UI but have no individual focused-cancel handler: return to the overview with Tab before cancelling their parent turn. Manual-only slash-command skills receive no turn cancellation signal. An open picker or preview handles Esc locally. At a tool confirmation, Esc means **No** for that tool call, not cancel the whole turn.

Press **Ctrl+C** with no text selected in Agav to exit, whether idle or busy. Like `/exit`, this requests cancellation of a selected live worker, unlike `/detach` or the detach chord. Switching sessions or unmounting the presentation does not cancel it. If an Agav output selection is active, Ctrl+C copies it and keeps Agav open; clear the selection before pressing Ctrl+C to exit. **Cmd+C** on macOS and **Ctrl+Shift+C** where supported are copy shortcuts, not exit shortcuts. Terminal-native copy behavior takes precedence when your terminal intercepts a shortcut.

When the composer holds an unsent draft and no turn is running, the first Ctrl+C keeps the draft and shows `Press Ctrl+C again to exit`. A second Ctrl+C within three seconds exits; any other key dismisses the notice. Unsent drafts are not saved to prompt history. An empty composer exits on the first press.

The `cancel` action is configurable. Ctrl+C is also handled by the terminal UI before configurable actions, so rebinding `interrupt` does not turn Ctrl+C into a stay-in-session cancel shortcut. Use Esc for that.

## Voice recording controls

During `/voice`, the prompt remains editable while listening and finalizing.
**Enter** sends the displayed draft once microphone cleanup is acknowledged;
press **Option+S** on macOS (**Alt+S** elsewhere) or click **Stop** to finish
without sending and continue editing. **Esc** or **Ctrl+C** cancels dictation
or a pending voice send instead of exiting Agav. During model-download consent,
**Y** approves and **N/Esc** declines; Enter alone does not approve. These voice
controls use their fixed keys rather than the configurable prompt-submit/cancel
bindings. See [Voice Input](/features/voice-input).

> **macOS Terminal.app:** Enable **Use Option as Meta key** (Settings → Profiles → Keyboard) for **Option+S** to reach Agav; if your terminal does not forward the keypress, click **Stop** with your pointer instead.

## Override bindings

Values can be a string or an array. Chords separate strokes with spaces:

```json
{
  "newline": ["meta+enter"],
  "detachSession": ["ctrl+d"],
  "openCommandPalette": ["ctrl+k ctrl+p"],
  "exit": ["ctrl+q", "ctrl+k ctrl+x"]
}
```

Names are case-insensitive. `esc`, `return`, and `cmd` normalize to `escape`, `enter`, and `meta`. `meta` is Alt (Option on macOS), so `cmd+t` in a keybindings file means Option+T, not the Cmd key. To bind a shortcut that Cmd can also press on macOS, use `ctrl`: in terminals that report Cmd, Cmd matches `ctrl` bindings (see [Ctrl, Cmd, and Option on macOS](#ctrl-cmd-and-option-on-macos)).

An empty array unbinds an action, including one bound in `~/.agav/keybindings.json` or by default, which frees its keys for other actions or for the terminal. Agav stops advertising the shortcut, and the keybinding list shows it as `unbound`:

```json
{
  "scrollTop": [],
  "scrollBottom": []
}
```

`submit`, `cancel`, `interrupt`, and `exit` are required: they can be rebound, but an empty array is ignored for them and the inherited binding stays. An array with invalid entries is ignored as a whole rather than treated as empty.

## Pause and intervene mid-turn

For foreground in-process turns, while the agent is streaming or running tools, press **Ctrl+B** (or **Alt+P**, **Option+P** on macOS) to pause generation, and press it again to resume. Pausing does not cancel the turn — it holds the loop so you can read what has happened so far.

While paused you can also **redirect the task**: type a message and press Enter. Agav cancels the paused request, waits for its pending state to clear, and starts a new request with your direction in the same conversation. This is distinct from **Esc**, which cancels the current turn while keeping Agav open, and **Ctrl+C**, which exits when no Agav text selection is active.

**Worker-owned turns do not support pause**, including after resume. Use `/steer <directive>` to redirect an attached worker at its next safe step instead; see [Planning and Steering](/workflows/planning-and-steering#steering).

The default binding is `["ctrl+b", "meta+p"]`; override it like any other action, for example:

```json
{
  "togglePause": ["ctrl+b"]
}
```

Terminal protocols determine which key combinations Agav can distinguish. Many terminals encode `Ctrl+M` as Enter and do not distinguish `Shift+Enter`; use `Option+Return`/`Alt+Enter` (`meta+enter`) when your terminal supports it.

## Multi-line input

Press **Shift+Enter** to insert a newline instead of sending the message. This requires the [Kitty keyboard protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/) — without it your terminal transmits the exact same byte for Shift+Enter and Enter, so the modifier is lost before Agav sees it. Kitty, Ghostty, WezTerm, foot, Alacritty, and recent iTerm2 support it; terminals that don't are left untouched.

**Ctrl+J** is the default fallback on macOS, Linux, and Windows when Shift+Enter does nothing. Terminal shortcuts can still intercept keys before Agav receives them.

**Alt+Enter** (`Option+Enter` on macOS) also works where the terminal sends Option as Meta.

The prompt footer accounts for whether enhanced keyboard encoding is active. Set `AGAV_KITTY_KEYBOARD=0` to force legacy encoding if a terminal answers the protocol query but handles it badly, or `AGAV_KITTY_KEYBOARD=1` to force the protocol on.

> **macOS Terminal.app** implements neither the Kitty protocol nor CSI-u. Use `Ctrl+J`, or enable **Option+Enter** via Settings → Profiles → Keyboard → check "Use Option as Meta key".

## Prompt history

Press **Up** in the composer to recall earlier prompts, newest first, and **Down** to step back toward the text you were typing. When the composer holds single-line text, Up recalls only prompts that start with that text, and pressing Down past the newest match restores what you typed. With an empty composer, Up walks the full history. In a recalled multiline prompt, the arrows first move the caret between its rows; Up on the top row or Down on the bottom row continues through history. Prompt history is not available while a turn is running.

## Request queue

Prompts submitted while Agav is busy wait in a queue shown at the bottom of the screen. Press **Ctrl+Q** to manage it: **↑/↓** selects a request, **Delete** or **Backspace** cancels it, and **Esc** or **Ctrl+Q** closes the manager. **Enter** moves the selected prompt, with its attachments, back into the composer for editing and removes it from the queue. If the composer already holds a draft, the prompt stays queued and a notice asks you to send or clear the draft first. Automated prompts from `/loop`, `/schedule`, or `/watch` can be cancelled but not edited.

## Editing the prompt in your editor

Press **Ctrl+X Ctrl+E** to open the current draft in your own editor. Agav writes the draft to a temporary file, hands the terminal to `$VISUAL` (or `$EDITOR` when `$VISUAL` is unset), and loads the saved file back into the composer when the editor exits. Nothing is sent: review the text and press Enter as usual. The temporary file is deleted afterwards, and the single trailing newline most editors add on save is dropped.

The value runs through your shell, so it can carry arguments. GUI editors need their wait flag so they do not return immediately, for example `export VISUAL="code --wait"`. Attachment placeholders such as `<<Pasted #1 · …>>` come back unchanged and still resolve to their attachments. Deleting a placeholder in the editor removes that attachment, as Backspace over it does in the composer. A trailing newline you typed in the draft is kept.

If neither variable is set, or the editor exits with a non-zero status (for example `:cq` in Vim), the draft stays as it was and Agav shows a short notice. Rebind or unbind the chord with the `editExternal` action.

## Copying output

Drag across Agav output to select text; releasing the drag copies it. While an Agav selection remains active, **Ctrl+C** copies it without exiting, even during a running turn. **Cmd+C** on macOS and **Ctrl+Shift+C** also copy an active selection when the terminal sends those keys to Agav.

Your terminal may instead manage its own selection and intercept copy shortcuts. Use **Cmd+C** on macOS or **Ctrl+Shift+C** on Linux and Windows Terminal for terminal-native copy, as supported by your terminal. In legacy encodings Ctrl+Shift+C may arrive as Ctrl+C; without an Agav selection, that exits.

`/copy` copies the latest assistant response, `/copy prompt` your latest prompt, and `/copy code` the first complete fenced code block in the latest response. `/copy N` and `/copy prompt N` count back to an earlier response or prompt, and `/copy code N` picks the Nth block. See [Slash commands](/reference/slash-commands).

To save the retained conversation to a file, use `/export` for Markdown or `/export json` for structured data. Add `sanitize` for best-effort credential and home-path redaction; review the file before sharing. Earlier trimmed or compacted content cannot be recovered. See [Sessions and Memory](/workflows/sessions-and-memory#export-a-conversation).
