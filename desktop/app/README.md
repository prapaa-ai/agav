# Agav Desktop (Electron)

Standalone Electron desktop shell prototype for issue #1424. Isolated from the root CLI package manifest and lockfile.

Observed prototype details and Windows x64 measurements are recorded in [PROTOTYPE.md](./PROTOTYPE.md).

## Scripts

Run inside `desktop/app/` with pnpm (`npm install` fails on pnpm's symlinked `node_modules` layout).

| Script | Purpose |
| --- | --- |
| `dev` | Builds main and preload bundles, starts Vite, and launches Electron |
| `build` | Compiles main, preload, and renderer bundles into `out/` |
| `typecheck` | Runs TypeScript checks for renderer and Node configs |
| `start` | Builds production bundles and launches Electron |
| `stage:sidecar` | Copies a compiled `agav` binary into `resources/bin/` and writes `agav-distribution.json` for #1430 |
| `package:dir` | Verifies the staged host sidecar (`check-sidecar.mjs`), builds, and outputs the unpacked app directory into `release/` |
| `package:win` | Verifies `resources/bin/agav.exe` (`check-sidecar.mjs`), builds, and packages the Windows x64 NSIS installer into `release/` |
| `package:mac` | Verifies `resources/bin/agav` (`check-sidecar.mjs`); configured for macOS arm64 DMG and ZIP (untested) |
| `package:linux` | Verifies `resources/bin/agav` (`check-sidecar.mjs`); configured for Linux x64 AppImage and deb (untested) |

## Sidecar resolution

1. Packaged builds always use `resources/bin/agav.exe` (or `agav` on POSIX).
2. In development (`!app.isPackaged`): `AGAV_BIN` environment variable, then `desktop/app/resources/bin/agav[.exe]`, then repository root `build/cli.js` executed via `ELECTRON_RUN_AS_NODE=1`.
