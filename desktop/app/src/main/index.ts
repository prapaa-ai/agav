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

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICNS_PREFERRED_TYPES = ["ic10", "ic09", "ic08"];

function loadMacosDockIcon(icnsPath: string): Electron.NativeImage | null {
  try {
    const buf = fs.readFileSync(icnsPath);
    if (buf.length < 8 || buf.subarray(0, 4).toString("ascii") !== "icns") return null;
    const chunks = new Map<string, Buffer>();
    for (let offset = 8; offset + 8 <= buf.length; ) {
      const type = buf.subarray(offset, offset + 4).toString("ascii");
      const length = buf.readUInt32BE(offset + 4);
      if (length < 8 || offset + length > buf.length) break;
      const payload = buf.subarray(offset + 8, offset + length);
      if (payload.length >= 8 && payload.subarray(0, 8).equals(PNG_MAGIC)) {
        chunks.set(type, payload);
      }
      offset += length;
    }
    for (const type of ICNS_PREFERRED_TYPES) {
      const png = chunks.get(type);
      if (!png) continue;
      const img = nativeImage.createFromBuffer(png);
      if (!img.isEmpty()) return img;
    }
    return null;
  } catch {
    return null;
  }
}

app.whenReady().then(() => {
  nativeTheme.themeSource = "dark";
  if (!app.isPackaged && process.platform === "darwin" && app.dock) {
    const dockIconPath = resolveAssetIcon("icon.icns");
    const dockIcon = dockIconPath ? loadMacosDockIcon(dockIconPath) : null;
    if (dockIcon) app.dock.setIcon(dockIcon);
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
