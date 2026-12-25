import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const targetPlatform = process.argv[2] || process.platform;
const binaryName = targetPlatform === "win32" ? "agav.exe" : "agav";
const sidecarPath = path.join(desktopRoot, "resources", "bin", binaryName);

let stat;
try {
  stat = fs.statSync(sidecarPath);
} catch {
  console.error(
    [
      `Error: Missing staged sidecar binary at ${sidecarPath}`,
      `Stage the ${targetPlatform} agav binary before packaging:`,
      "  pnpm run stage:sidecar -- <path-to-agav-binary>",
    ].join("\n"),
  );
  process.exit(1);
}

if (!stat.isFile() || stat.size === 0) {
  console.error(
    [
      `Error: Staged sidecar at ${sidecarPath} is empty or not a regular file.`,
      "Re-stage a valid agav binary before packaging:",
      "  pnpm run stage:sidecar -- <path-to-agav-binary>",
    ].join("\n"),
  );
  process.exit(1);
}

console.log(`Verified staged sidecar: ${sidecarPath} (${stat.size} bytes)`);
