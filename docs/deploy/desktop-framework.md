# Desktop shell framework decision record

Status: Incomplete (only Electron on Windows x64 has been built and measured).

Part of #1419 and #1424.

## Scope tested

- Branch: `desktop/electron-prototype`
- Prototype path: `desktop/app/` (isolated from the root CLI package manifest, lockfile, audits, and SBOMs)
- Shell version: `0.1.0-beta.1` (`desktop/app/package.json`)
- Repo CLI version: `0.3.0-beta.1` (`package.json`)
- Staged sidecar version: `0.3.0` (copied from `%LOCALAPPDATA%\agav\agav.exe`; Bun is not installed on the build machine to compile from source)
- Stack used: Electron 45.8.2 (initial Windows x64 packaging and runtime measurements below were captured on Electron 35.7.5), React 19.3.1, Vite 6.4.6, esbuild 0.25.12, TypeScript 5.9.3, electron-builder 26.18.0
- Not built or tested: Tauri, macOS arm64, Linux x64

## Comparison

| Criterion | Electron | Tauri |
| --- | --- | --- |
| Installer size, Windows x64 (incl. `agav.exe`) | 133.96 MB (`Agav Setup 0.1.0-beta.1.exe`, NSIS) plus 145.7 KB `.blockmap` *(measured on Electron 35.7.5)* | Not tested |
| Installed size, Windows x64 (incl. `agav.exe`) | 421.08 MB (`release/win-unpacked`) *(measured on Electron 35.7.5)* | Not tested |
| Size breakdown, Windows x64 (unpacked) | `Agav.exe`: 191.91 MB; `resources/bin/agav.exe`: 125.79 MB (131,898,368 bytes); `resources/app.asar`: 11.13 MB; `resources/icons/`: 46.3 KB (4 files); remaining Electron/Chromium runtime files: ~92.2 MB *(measured on Electron 35.7.5)* | Not tested |
| Installer and installed size, macOS arm64 | Not tested | Not tested |
| Installer and installed size, Linux x64 | Not tested | Not tested |
| Cold-start time | Windows x64 (`Agav.exe` to window handle, 3 runs, Electron 35.7.5): 620 ms (first run), 335 ms, 364 ms (warm mean: 349.5 ms). Sidecar `--version` probe: 513 ms. | Not tested |
| Idle memory | Windows x64 (4 `Agav.exe` processes after 5 s idle, 3 runs, Electron 35.7.5): Working Set 363.6 / 349.9 / 348.2 MB (mean 353.9 MB); Private 233.7 / 227.2 / 226.6 MB (mean 229.2 MB). | Not tested |
| Bundled helper signing and notarization | On Windows x64, `electron-builder` placed `agav.exe` outside `app.asar` at `resources/bin/agav.exe` and logged `no code signing certificate configured, signing is skipped` for `resources/bin/agav.exe`, `Agav.exe`, `elevate.exe`, uninstaller, and installer. macOS signing and notarization were not tested. | Not tested |
| Built-in updater | Not installed or tested. `electron-builder` emitted `Agav Setup 0.1.0-beta.1.exe.blockmap` (145.7 KB). | Not tested |
| Linux rendering (WebKitGTK on Wayland and X11) | Not tested | Not tested |
| Windows WebView2 availability | Not tested on a machine without WebView2 | Not tested |
| Build time (local, Windows x64) | Warm `pnpm install --frozen-lockfile`: 3.8 s; `typecheck` + `build`: main 5–22 ms, preload 4–15 ms, renderer 0.75–3.02 s; `electron-builder --win --x64`: 1m 24s (including initial download of Electron zip, 7zip-win-x64, nsis-3.0.4.1, and nsis-resources-3.4.1) | Not tested |
| Release CI build time | Not tested | Not tested |
| Toolchains added to `.github/workflows/release.yml` | Prototype used only Node 24.21.0, `pnpm@10.34.10` (root and `desktop/app/`), and an already-compiled `agav.exe`. Not tested inside `release.yml`. | Not tested |

## Other practical observations

- `ELECTRON_RUN_AS_NODE=1` executed `build/cli.js --version` under Electron's bundled Node runtime and printed `0.3.0-beta.1` (exit code 0).
- `electron-builder` logged `author is missed in the package.json` on Electron 35.7.5; that warning cleared during an Electron 45.8.2 `package:dir` run (1m 10s) after adding `"author": "Agav"`.
- `pnpm --dir desktop/app audit` reported `No known vulnerabilities found` after upgrading to Electron 45.8.2 and adding `pnpm-workspace.yaml` overrides (`tar: ">=8.0.2"`, `minimatch: ">=11.0.8"`, `semver: ">=7.8.6"`, matching `app-builder-lib@27.0.0-alpha.18` ranges).
- `scripts/check-sidecar.mjs` passed for `win32` (131,898,368 bytes, exit 0) and failed early for `linux` (missing binary, exit 1).
- After installing `Agav Setup 0.1.0-beta.1.exe` on Windows, launching the app and sending a prompt executed the sidecar and surfaced `stderr` and exit status in the UI.
- `npm install` failed inside `desktop/app/` with `TypeError: Cannot read properties of null (reading 'matches')` against pnpm's `node_modules/.pnpm/` layout; `pnpm install` succeeded.

## Recommendation

Not yet decided. Tauri, macOS arm64, Linux x64, signing/notarization, updater runtime behavior, and release CI timings have not been tested.
