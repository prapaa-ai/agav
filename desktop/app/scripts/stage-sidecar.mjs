import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopRoot, "../..");
const outBinDir = path.join(desktopRoot, "resources", "bin");

function targetBinaryName() {
  return process.platform === "win32" ? "agav.exe" : "agav";
}

function findSourceBinary() {
  if (process.env.AGAV_BIN) {
    return path.resolve(process.env.AGAV_BIN);
  }

  const candidates = [];
  if (process.platform === "win32") {
    candidates.push(path.join(repoRoot, "dist", "agav-windows-x64.exe"));
  } else if (process.platform === "darwin") {
    candidates.push(path.join(repoRoot, "dist", `agav-darwin-${process.arch}`));
  } else {
    candidates.push(path.join(repoRoot, "dist", `agav-linux-${process.arch}`));
  }

  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

const argPath = process.argv[2] ? path.resolve(process.argv[2]) : null;
const source = argPath ?? findSourceBinary();

if (!source || !fs.existsSync(source)) {
  console.error(
    [
      "Could not find a compiled agav sidecar binary to stage.",
      "Options:",
      "  1. Pass a path: pnpm run stage:sidecar -- <path-to-agav-binary>",
      "  2. Set AGAV_BIN=<path-to-agav-binary>",
      "  3. Build one at repo root with Bun: pnpm build:binary",
    ].join("\n"),
  );
  process.exit(1);
}

fs.mkdirSync(outBinDir, { recursive: true });
const dest = path.join(outBinDir, targetBinaryName());
fs.copyFileSync(source, dest);

if (process.platform !== "win32") {
  fs.chmodSync(dest, 0o755);
}

const distributionMarker = path.join(outBinDir, "agav-distribution.json");
fs.writeFileSync(
  distributionMarker,
  `${JSON.stringify(
    {
      managedBy: "agav-desktop",
      updateHint: "This copy of Agav is updated by the app that installed it.",
    },
    null,
    2,
  )}\n`,
  "utf8",
);

console.log(`Staged sidecar: ${source} -> ${dest}`);
console.log(`Wrote distribution marker: ${distributionMarker}`);

if (process.platform === "darwin") {
  const probe = spawn("codesign", ["--sign", "-", "--force", dest], { stdio: "inherit" });
  probe.on("exit", (code) => process.exit(code ?? 0));
}
