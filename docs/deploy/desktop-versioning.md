# Desktop app versioning and update channels

## Architecture: embedded CLI engine

The desktop app **bundles the `agav` CLI binary as its engine** (per issue #1422). It is not a separate CLI installation — the shell and engine ship together in one desktop bundle.

This means there are **two versions** in every desktop release:

| Component | What it is | Versioned independently? |
|---|---|---|
| Desktop shell | The native UI window, menus, auto-updater | Independent |
| CLI engine | The bundled `agav` binary inside the app | Independent |

## Version scheme: decoupled shell and engine

The desktop app and the CLI are **released independently**:

- The **CLI ships on its own cadence** (weekly). A weekly CLI bump does **not** force a desktop release.
- The **desktop shell ships only when the shell itself changes** (new window behavior, menu items, auto-updater, code-signing config).

Each desktop release bundles a specific CLI engine version at build time. The shell and engine versions are tracked independently and can differ — for example, desktop `0.3.0` might bundle CLI engine `0.2.9`.

## What the About window shows

The About window displays **both** versions so users and support can pinpoint exactly what's running:

```
Agav Desktop 0.3.0
Engine: agav 0.2.9
```

`agav --version` inside the bundled binary prints only the engine version (`0.2.9`), not the desktop shell version.

**Desktop vs standalone CLI on the same machine.** If a user has both the desktop app and a separately installed `agav` CLI, they are two independent installations:

- `agav --version` in the terminal prints the **standalone CLI** version (whatever `agav` is on `PATH`).
- The desktop About window prints the **desktop shell version** and the **embedded engine version** bundled with that desktop build.

These can differ — for example, the terminal `agav` might be `0.3.1` while the desktop bundles engine `0.2.9` — and that is expected. They do not share state or auto-update each other.

## Backward compatibility

Because the shell talks to the embedded engine, they must be compatible:

- **The desktop shell must support the engine version it bundles.** A shell release is tested against its bundled engine before shipping.
- **CLI engine updates do not automatically propagate to existing desktop installs.** If a user runs `agav update` inside the desktop app, it updates a *separate* standalone CLI install (if present), not the engine embedded in the desktop bundle.
- **Breaking CLI changes require a desktop shell update.** If the CLI makes a breaking change (e.g. new config format, removed command), the desktop shell must be updated to handle it, and a new desktop release bundling the compatible engine must be cut.

Example scenario:
- Desktop `0.3.0` bundles CLI engine `0.2.9`.
- CLI releases `0.3.1` with a breaking change.
- Desktop `0.3.0` still runs engine `0.2.9` — unaffected by the breaking change.
- To use `0.3.1` inside the desktop, a new desktop release bundling engine `0.3.1` must ship, and users update the desktop app.

## Update channels and branch mapping

Two channels map directly to Git branches:

| Channel | Branch | What ships | Prerelease tag |
| --- | --- | --- | --- |
| stable | `main` | Latest final release (`0.3.0`) | none (`v0.3.0`) |
| beta | `beta` | Latest pre-release (`0.3.0-beta.1`) | `-beta.N` suffix |

- **Stable ← `main`**: A release is cut from `main`, tagged `vX.Y.Z` (no suffix), and offered as the default update for all users.
- **Beta ← `beta`**: A release is cut from `beta`, tagged `vX.Y.Z-beta.N`, and offered only to users who opted into pre-releases.

Users choose a channel at install time (via `--beta` on the installer, mirroring CLI behavior) and switch by re-running the installer with the opposite flag. There is no in-app channel toggle in v1.

The CLI updates itself continuously on its channel via `agav update`; the desktop shell updates only when a new desktop build is published to that channel.

## Release coupling: decoupled

The desktop app **can** ship without a CLI release, and a CLI release **can** ship without a desktop release:

- **CLI-only release** (the common case): the CLI ships weekly with new features/fixes. The desktop shell is unchanged, so no desktop release is cut. Existing desktop users keep their bundled engine until the next desktop build.
- **Desktop-only release**: the shell itself changes (e.g. new menu item, auto-updater). A desktop release is cut, bundling the latest CLI engine at build time.

The bundled engine version may lag behind the latest standalone CLI release until the next desktop build.

## Minimum supported OS versions for v1

| Platform | Minimum OS | Architecture |
| --- | --- | --- |
| macOS | macOS 13 (Ventura) | Apple Silicon (arm64) and Intel (x64) |
| Windows | Windows 10 | x64 |
| Linux | glibc 2.34+ (e.g. Ubuntu 22.04+) | x64 and arm64 |

These match the floors the CLI binary already targets, so the desktop app does not introduce any new OS requirements in v1.

## Rationale

The CLI releases weekly, but cutting a desktop release every week is not feasible: each desktop release requires code signing, notarization (macOS), potential app-store review, and users re-downloading the whole bundle — most of which is unchanged because the shell rarely changes.

Decoupling lets the CLI ship fast on its own cadence while the desktop shell updates only when it actually changes. Keeping the shell and engine versioned separately (rather than forcing one shared number) avoids the compatibility trap: a weekly CLI bump can't silently break an older desktop shell, because the desktop pins its own engine version at build time.

## Non-goals

- Auto-updating the desktop app from within the app (v1 uses the CLI's `agav update` flow for the standalone CLI; desktop shell auto-update is post-v1).
- Rolling back or deleting a published desktop release (destructive; stays manual).
- Letting users override or select which CLI engine version the desktop bundles (post-v1).