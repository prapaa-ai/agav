# Desktop shell prototype (Electron, Windows x64)

Record of the Electron prototype built for issue #1424 on branch `desktop/electron-prototype`. Kept isolated under `desktop/app/` from the root CLI `package.json`, lockfile, audits, and SBOMs.

## Observed setup

- Framework: Electron 35.7.5, React 19.3.1, Vite 6.4.6, esbuild 0.25.12, TypeScript 5.9.3, electron-builder 26.18.0 (Node 24.21.0; pnpm 10.34.10 at repo root, 12.4.1 in `desktop/app/`).
- Shell version: `0.1.0-beta.1` (aligned with the `beta` branch channel in `docs/deploy/desktop-versioning.md`).
- Bundled engine source: copied from a locally installed `%LOCALAPPDATA%\agav\agav.exe` (reported version `0.3.0`; repo root `package.json` is `0.3.0-beta.1`). Bun was not installed on the build machine, so the binary was not compiled from source.
- Icons referenced from `assets/desktop/` (`icon.ico`, `icon.icns`, `icon-256.png`, `icon-512.png`, `icon.svg`, `hicolor/`), empty-state logo from `docs/public/logo.png`, fonts from `docs/public/fonts/`, and dark/light color tokens adapted from `docs/app/globals.css` and `source/config/theme.ts`.
- Window configuration: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, CommonJS preload bridge, production `Content-Security-Policy` header, and `marked` + `DOMPurify` Markdown rendering.
- Sidecar execution: spawns `agav` with `--print` and `--stream` without a shell, streams `stdout`/`stderr` incrementally, supports abort via `taskkill /pid <pid> /T /F` on Windows, and aborts active runs on quit.
- Dev fallback verification: `ELECTRON_RUN_AS_NODE=1` with Electron's bundled runtime executed `build/cli.js --version` and printed `0.3.0-beta.1` (exit code 0).
- Installed app verification: after installing `Agav Setup 0.1.0-beta.1.exe` on Windows x64, launching the app and sending a prompt executed the bundled sidecar and surfaced `stderr` and exit status in the UI.

## Observed Windows x64 measurements

macOS arm64, Linux x64, and Tauri were not built or measured.

| Metric | Observed result |
| --- | --- |
| Installer (`release/Agav Setup 0.1.0-beta.1.exe`) | 133.96 MB |
| Blockmap (`release/Agav Setup 0.1.0-beta.1.exe.blockmap`) | 145.7 KB |
| Unpacked directory (`release/win-unpacked`) | 421.08 MB |
| `release/win-unpacked/Agav.exe` | 191.91 MB |
| `release/win-unpacked/resources/bin/agav.exe` | 125.79 MB (131,898,368 bytes) |
| `release/win-unpacked/resources/app.asar` | 11.13 MB |
| `release/win-unpacked/resources/icons/` | 46.3 KB (4 files: `icon-256.png`, `icon-512.png`, `icon.ico`, `icon.svg`) |
| Sidecar `--version` probe | 513 ms (returned `0.3.0`) |
| `pnpm install --frozen-lockfile` (warm store) | 3.8 s |
| `typecheck` + `build` | main 5–22 ms, preload 4–15 ms, renderer 0.75–3.02 s |
| `electron-builder --win --x64` | 1m 24s (included first-time download of Electron zip, 7zip-win-x64, nsis-3.0.4.1, and nsis-resources-3.4.1) |
| Code signing | Skipped by `electron-builder` (`no code signing certificate configured`) on `agav.exe`, `Agav.exe`, `elevate.exe`, uninstaller, and installer |
| Warnings emitted during packaging | `author is missed in the package.json` |
| Bundled updater | Not installed or tested; `electron-builder` automatically emitted a `.blockmap` file |
| GUI cold-start time (window handle, 3 runs) | 620 ms (first run), 335 ms, 364 ms (warm mean: 349.5 ms) |
| Idle memory (4 `Agav.exe` processes after 5 s, 3 runs) | Working Set: 363.6 / 349.9 / 348.2 MB (mean 353.9 MB); Private: 233.7 / 227.2 / 226.6 MB (mean 229.2 MB) |

## Not executed in this pass

- macOS arm64 and Linux x64 builds, signing, and measurements.
- Tauri prototype and comparison measurements.
- Live code signing and notarization.
- Compiling `agav.exe` from this commit with Bun (`0.3.0-beta.1`).
