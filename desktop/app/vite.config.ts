import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { PRODUCTION_CSP } from "./src/shared/security";

function injectProductionCsp(): Plugin {
  return {
    name: "inject-production-csp",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(
        "<head>",
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="${PRODUCTION_CSP}" />`,
      );
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, "src/renderer"),
  base: "./",
  plugins: [react(), injectProductionCsp()],
  build: {
    outDir: path.resolve(__dirname, "out/renderer"),
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      // Allow serving shared brand icons and fonts directly from the repo root.
      allow: [path.resolve(__dirname, "../..")],
    },
  },
});
