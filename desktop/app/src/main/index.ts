import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, nativeImage, nativeTheme, session, shell } from "electron";
import { PRODUCTION_CSP } from "../shared/security";
import { registerIpcHandlers } from "./ipc";
import { SidecarManager } from "./sidecar";

const isDev = !app.isPackaged && Boolean(process.env.VITE_DEV_SERVER_URL);
const devServerUrl = process.env.VITE_DEV_SERVER_URL;

const sidecar = new SidecarManager();
let mainWindow: BrowserWindow | null = null;

function resolveAssetIcon(fileName: string): string | undefined {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, "icons", fileName)]
    : [
        path.resolve(__dirname, "../../../../assets/desktop", fileName),
        path.resolve(app.getAppPath(), "../../assets/desktop", fileName),
      ];

  return candidates.find((candidate) => fs.existsSync(candidate));
}

function resolveAppIcon(): string | undefined {
  if (process.platform === "darwin") return undefined;
  const fileName = process.platform === "win32" ? "icon.ico" : "icon-512.png";
  return resolveAssetIcon(fileName);
}

const rendererEntryPath = path.resolve(__dirname, "../renderer/index.html");
const rendererEntryUrl = pathToFileURL(rendererEntryPath);

function normalizeFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isAllowedNavigation(targetUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  if (isDev && devServerUrl) {
    try {
      return parsed.origin === new URL(devServerUrl).origin;
    } catch {
      return false;
    }
  }

  if (parsed.protocol !== "file:" || parsed.origin !== rendererEntryUrl.origin) {
    return false;
  }

  try {
    return normalizeFilePath(fileURLToPath(parsed)) === normalizeFilePath(rendererEntryPath);
  } catch {
    return false;
  }
}

function createMainWindow(): BrowserWindow {
  const icon = resolveAppIcon();
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 720,
    minHeight: 480,
    title: "Agav Desktop",
    backgroundColor: "#0a0a0a",
    icon,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.once("ready-to-show", () => {
    win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedNavigation(url)) {
      event.preventDefault();
      if (url.startsWith("https://") || url.startsWith("http://")) {
        void shell.openExternal(url);
      }
    }
  });

  if (isDev && devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(rendererEntryPath);
  }

  win.on("closed", () => {
    mainWindow = null;
  });

  return win;
}

app.whenReady().then(() => {
  nativeTheme.themeSource = "dark";
  if (!app.isPackaged && process.platform === "darwin" && app.dock) {
    const dockIconPath = resolveAssetIcon("icon.icns");
    if (dockIconPath) {
      const dockIcon = nativeImage.createFromPath(dockIconPath);
      if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
    }
  }

  if (!isDev) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          "Content-Security-Policy": [PRODUCTION_CSP],
        },
      });
    });
  }

  registerIpcHandlers(sidecar, () => mainWindow);
  mainWindow = createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow();
    }
  });
});

app.on("before-quit", () => {
  sidecar.abortAll();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
