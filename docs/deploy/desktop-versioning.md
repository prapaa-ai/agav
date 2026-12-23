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

These can differ — for example, the terminal `agav` might be `0.3.1` while the desktop bundles engine `0.2.9` — and that is expected. They do not auto-update each other. Whether desktop and the standalone CLI share `~/.agav` state is being decided in issue #1435.

## Backward compatibility

Because the shell talks to the embedded engine, they must be compatible:

- **The desktop shell must support the engine version it bundles.** A shell release is tested against its bundled engine before shipping.
- **CLI engine updates do not automatically propagate to existing desktop installs.** Running `agav update` inside the desktop app (on the bundled binary) skips self-update, prints a managed update hint such as "This copy of Agav is updated by the app that installed it.", and exits 0 — it does not update a separate standalone CLI install. The embedded engine is updated only as part of a full desktop bundle update via the in-app auto-updater.
- **Breaking CLI changes require a desktop shell update.** If the CLI makes a breaking change (e.g. new config format, removed command), the desktop shell must be updated to handle it, and a new desktop release bundling the compatible engine must be cut.

Example scenario:
- Desktop `0.3.0` bundles CLI engine `0.2.9`.
- CLI releases `0.3.1` with a breaking change.
- Desktop `0.3.0` still runs engine `0.2.9` — unaffected by the breaking change.
- To use `0.3.1` inside the desktop, a new desktop release bundling engine `0.3.1` must ship, and users update the desktop app.

## Update channels and branch mapping

Two channels map directly to Git branches. Desktop releases use a `desktop-v` tag prefix so independent desktop and CLI versions never collide in the same repository:

| Channel | Branch | Desktop tag | CLI tag | What ships |
| --- | --- | --- | --- | --- |
| stable | `main` | `desktop-vX.Y.Z` | `vX.Y.Z` | Latest final release (e.g. `desktop-v0.3.0` bundling CLI `v0.2.9`) |
| beta | `beta` | `desktop-vX.Y.Z-beta.N` | `vX.Y.Z-beta.N` | Latest pre-release (e.g. `desktop-v0.3.0-beta.1`) |

- **Stable ← `main`**: Cut from `main` as `desktop-vX.Y.Z` (no suffix) and offered as the default update for stable installs.
- **Beta ← `beta`**: Cut from `beta` as `desktop-vX.Y.Z-beta.N` and offered to installs on the beta channel.

Users choose a channel by downloading the desktop bundle for that channel — both stable and beta builds ship as signed direct downloads (DMG, EXE/MSI, AppImage/deb/rpm) from their respective release feeds. There is no in-app channel toggle in v1; to switch channels, download and install the bundle for the other channel.

The CLI updates itself continuously on its channel via `agav update`; the desktop shell updates itself via the in-app auto-updater whenever a new desktop build is published to the user's selected channel.

## Desktop auto-update in v1

The desktop app updates itself from within the app, consistent with the channel it was installed on. The updater:

1. **Reads the selected channel** — stable or beta — determined by which bundle the user installed (stable from the `main` feed, beta from the `beta` feed) and stored locally. To switch channels in v1, install the bundle for the other channel.
2. **Polls the update metadata endpoint** for that channel on each launch (and on a periodic interval while running). Stable checks the `main` branch release feed (`desktop-vX.Y.Z` tags, no suffix); beta checks the `beta` branch feed (`desktop-vX.Y.Z-beta.N` tags).
3. **Compares the desktop shell version** against the latest published shell version for that channel. A newer shell version triggers an update offer.
4. **Downloads and installs the new desktop bundle** (full bundle replacement, not a differential patch). The new bundle includes both the updated shell *and* its bundled CLI engine at the version pinned at build time — so updating the desktop app also updates the embedded engine together, as a single atomic unit.
5. **Replaces the running bundle** after download (staged to a temp location, then moved into place and relaunched), matching the platform's code-signing and notarization requirements for the target OS.

Because shell and engine are versioned independently but ship together in one bundle, a desktop update always moves both forward (or neither) — they never drift apart on a single installed machine.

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

The CLI releases weekly, but cutting a desktop release every week is not feasible: each desktop release requires code signing, notarization (macOS), and users re-downloading the whole bundle — most of which is unchanged because the shell rarely changes.

Decoupling lets the CLI ship fast on its own cadence while the desktop shell updates only when it actually changes. Keeping the shell and engine versioned separately (rather than forcing one shared number) avoids the compatibility trap: a weekly CLI bump can't silently break an older desktop shell, because the desktop pins its own engine version at build time.

## Non-goals

- Rolling back or deleting a published desktop release (destructive; stays manual).
- Letting users override or select which CLI engine version the desktop bundles (post-v1).
