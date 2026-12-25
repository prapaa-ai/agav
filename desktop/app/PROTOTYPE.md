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

## Observed Windows x64 measurements (Electron 45.8.2)

Size and packaging figures below were re-measured on Electron 45.8.2 (white icons, `"author": "Agav"`, and `pnpm-workspace.yaml` security overrides). GUI cold-start and idle memory have not yet been re-measured on 45.8.2 outside the sandbox and remain labeled with their Electron 35.7.5 values. macOS arm64, Linux x64, and Tauri were not built or measured.

| Metric | Observed result |
| --- | --- |
| Installer (`release/Agav Setup 0.1.0-beta.1.exe`) | 162.61 MB (170,508,646 bytes) — up from 133.96 MB on Electron 35.7.5 |
| Blockmap (`release/Agav Setup 0.1.0-beta.1.exe.blockmap`) | 175.6 KB (179,829 bytes) — up from 145.7 KB on Electron 35.7.5 |
| Unpacked directory (`release/win-unpacked`) | 494.68 MB (518,714,376 bytes) — up from 421.08 MB on Electron 35.7.5 |
| `release/win-unpacked/Agav.exe` | 239.30 MB (250,922,496 bytes) — up from 191.91 MB on Electron 35.7.5 |
| `release/win-unpacked/resources/bin/agav.exe` | 125.79 MB (131,898,368 bytes) |
| `release/win-unpacked/resources/app.asar` | 11.13 MB (11,673,929 bytes) |
| `release/win-unpacked/resources/icons/` | 47.6 KB (48,708 bytes; 4 files: `icon-256.png`, `icon-512.png`, `icon.ico`, `icon.svg`) |
| Remaining Electron/Chromium runtime files | 118.42 MB (124,170,875 bytes) — up from ~92.2 MB on Electron 35.7.5 |
| Sidecar `--version` probe | 594 ms (returned `0.3.0`; prior run was 513 ms) |
| `pnpm install --frozen-lockfile` (warm store) | 3.8 s (recorded prior to Electron 45.8.2 upgrade) |
| `typecheck` + `build` | main 5–22 ms, preload 2–15 ms, renderer 0.80–3.02 s |
| `pnpm run package:win` (Electron 45.8.2) | 1m 25s (84,995 ms; NSIS/7-Zip already cached, Electron 45.8.2 zip downloaded) |
| GUI cold-start time (window handle, 3 runs) | Not yet re-measured on Electron 45.8.2 (prior Electron 35.7.5 run: 620 ms first run, 335 ms, 364 ms; warm mean 349.5 ms) |
| Idle memory (4 `Agav.exe` processes after 5 s, 3 runs) | Not yet re-measured on Electron 45.8.2 (prior Electron 35.7.5 run: Working Set 363.6 / 349.9 / 348.2 MB, mean 353.9 MB; Private 233.7 / 227.2 / 226.6 MB, mean 229.2 MB) |
| Code signing | Skipped by `electron-builder` (`no code signing certificate configured`) on `agav.exe`, `Agav.exe`, `elevate.exe`, uninstaller, and installer |
| Warnings emitted during packaging | None on Electron 45.8.2 (`author is missed in the package.json` warning from Electron 35.7.5 is cleared) |
| Bundled updater | Not installed or tested; `electron-builder` automatically emitted a `.blockmap` file |

## Not executed in this pass

- Re-measuring GUI cold-start time and idle memory on Electron 45.8.2 outside the headless sandbox.
- macOS arm64 and Linux x64 builds, signing, and measurements (including POSIX process-group kill and macOS `icon.icns` Dock icon).
- Tauri prototype and comparison measurements.
- Live code signing and notarization.
- Compiling `agav.exe` from this commit with Bun (`0.3.0-beta.1`).
