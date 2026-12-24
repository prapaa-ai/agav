import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, nativeTheme, session, shell } from "electron";
import { registerIpcHandlers } from "./ipc";
import { SidecarManager } from "./sidecar";

const isDev = !app.isPackaged && Boolean(process.env.VITE_DEV_SERVER_URL);
const devServerUrl = process.env.VITE_DEV_SERVER_URL;

const sidecar = new SidecarManager();
let mainWindow: BrowserWindow | null = null;

function resolveAppIcon(): string | undefined {
  const fileName = process.platform === "win32" ? "icon.ico" : "icon-512.png";
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, "icons", fileName)]
    : [
        path.resolve(__dirname, "../../../../assets/desktop", fileName),
        path.resolve(app.getAppPath(), "../../assets/desktop", fileName),
      ];

  return candidates.find((candidate) => fs.existsSync(candidate));
}

function isAllowedNavigation(targetUrl: string): boolean {
  if (isDev && devServerUrl) {
    return targetUrl.startsWith(devServerUrl);
  }
  return targetUrl.startsWith("file://");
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
    void win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }

  win.on("closed", () => {
    mainWindow = null;
  });

  return win;
}

app.whenReady().then(() => {
  nativeTheme.themeSource = "dark";
  if (process.platform === "darwin" && app.dock) {
    const dockIcon = resolveAppIcon();
    if (dockIcon) app.dock.setIcon(dockIcon);
  }

  if (!isDev) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          "Content-Security-Policy": [
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'",
          ],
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
