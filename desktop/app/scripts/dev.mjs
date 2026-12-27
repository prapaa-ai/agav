import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");

function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: desktopRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

async function main() {
  await runCommand("pnpm", ["run", "build:main"]);
  await runCommand("pnpm", ["run", "build:preload"]);

  const server = await createServer({
    configFile: path.join(desktopRoot, "vite.config.ts"),
  });
  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === "object" && address ? address.port : 5173;
  const url = `http://localhost:${port}`;
  console.log(`Renderer dev server ready at ${url}`);

  const electronBin = process.platform === "win32" ? "electron.cmd" : "electron";
  const electronPath = path.join(desktopRoot, "node_modules", ".bin", electronBin);

  const child = spawn(electronPath, ["."], {
    cwd: desktopRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: url,
    },
  });

  child.on("close", async (code) => {
    await server.close();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
