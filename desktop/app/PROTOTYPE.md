# Desktop shell prototype (Electron, Windows x64)

Record of the Electron prototype built for issue #1424 on branch `desktop/electron-prototype`. Kept isolated under `desktop/app/` from the root CLI `package.json`, lockfile, audits, and SBOMs.

## Observed setup

- Framework: Electron 45.8.2 (upgraded from 35.7.5 after initial measurements), React 19.3.1, Vite 6.4.6, esbuild 0.25.12, TypeScript 5.9.3, electron-builder 26.18.0 (Node 24.21.0; `pnpm@10.34.10` pinned in both repo root and `desktop/app/`, using `onlyBuiltDependencies: [electron, esbuild]` and `ignoredBuiltDependencies: [electron-winstaller]`).
- Shell version: `0.1.0-beta.1` (aligned with the `beta` branch channel in `docs/deploy/desktop-versioning.md`).
- Bundled engine source: copied from a locally installed `%LOCALAPPDATA%\agav\agav.exe` (reported version `0.3.0`; repo root `package.json` is `0.3.0-beta.1`). Bun was not installed on the build machine, so the binary was not compiled from source.
- Icons referenced from `assets/desktop/` (`#ffffff` background; `icon.ico`, `icon.icns`, `icon-256.png`, `icon-512.png`, `icon.svg`, `hicolor/`), transparent topbar and empty-state logo from `docs/public/logo.png`, fonts from `docs/public/fonts/`, and dark/light color tokens adapted from `docs/app/globals.css` and `source/config/theme.ts`. On macOS, `app.dock.setIcon()` is skipped when packaged and loads `icon.icns` in development.
- Window configuration: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, CommonJS preload bridge, production `Content-Security-Policy` injected as a `<meta>` tag in `out/renderer/index.html` and sent via `webRequest.onHeadersReceived`, navigation restricted to the resolved `renderer/index.html` entry in production (exact origin match in dev), and `marked` + `DOMPurify` Markdown rendering.
- Sidecar execution: packaged builds always execute `resources/bin/agav[.exe]` (`AGAV_BIN` overrides are limited to development). Spawns `agav` with `--print --stream -- <prompt>` without a shell, sets `AGAV_NO_UPDATE=1`, streams `stdout`/`stderr` incrementally using a renderer-generated `runId`, aborts via `taskkill /pid <pid> /T /F` on Windows or POSIX process-group `SIGTERM` with a 2 s `SIGKILL` fallback, and aborts active runs on quit.
- Packaging scripts: `scripts/stage-sidecar.mjs` also writes `resources/bin/agav-distribution.json` for #1430; `scripts/check-sidecar.mjs` fails `package:*` early when the target sidecar binary is missing or empty. `"author": "Agav"` is set in `desktop/app/package.json`.
- Dependency audit (`pnpm --dir desktop/app audit`, Electron 45.8.2 with `pnpm-workspace.yaml` overrides `tar: ">=8.0.2"`, `minimatch: ">=11.0.8"`, `semver: ">=7.8.6"`): no known vulnerabilities found.
- Dev fallback verification: `ELECTRON_RUN_AS_NODE=1` with Electron's bundled runtime executed `build/cli.js --version` and printed `0.3.0-beta.1` (exit code 0).
- Installed app verification: after installing `Agav Setup 0.1.0-beta.1.exe` on Windows x64, launching the app and sending a prompt executed the bundled sidecar and surfaced `stderr` and exit status in the UI.

## Observed Windows x64 measurements (recorded on Electron 35.7.5)

The packaging and runtime numbers below were captured on Electron 35.7.5 before upgrading to Electron 45.8.2 (not yet re-packaged or re-measured on 45.8.2). macOS arm64, Linux x64, and Tauri were not built or measured.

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
| Warnings emitted during packaging | Electron 35.7.5 logged `author is missed in the package.json`; cleared on Electron 45.8.2 `package:dir` run (1m 10s) after adding `"author": "Agav"` |
| Bundled updater | Not installed or tested; `electron-builder` automatically emitted a `.blockmap` file |
| GUI cold-start time (window handle, 3 runs) | 620 ms (first run), 335 ms, 364 ms (warm mean: 349.5 ms) |
| Idle memory (4 `Agav.exe` processes after 5 s, 3 runs) | Working Set: 363.6 / 349.9 / 348.2 MB (mean 353.9 MB); Private: 233.7 / 227.2 / 226.6 MB (mean 229.2 MB) |

## Not executed in this pass

- Re-creating the NSIS installer and re-measuring sizes, cold-start, and idle memory on Electron 45.8.2 (`package:dir` unpacked packaging succeeded in 1m 10s).
- macOS arm64 and Linux x64 builds, signing, and measurements (including POSIX process-group kill and macOS `icon.icns` Dock icon).
- Tauri prototype and comparison measurements.
- Live code signing and notarization.
- Compiling `agav.exe` from this commit with Bun (`0.3.0-beta.1`).
