import { BrowserWindow, dialog, ipcMain, nativeTheme } from "electron";
import {
  IPC_CHANNELS,
  type PromptStartRequest,
  type PromptStartResponse,
  type ThemeMode,
} from "../shared/ipc";
import type { SidecarManager } from "./sidecar";

export function registerIpcHandlers(
  sidecar: SidecarManager,
  getMainWindow: () => BrowserWindow | null,
): void {
  ipcMain.handle(IPC_CHANNELS.runtimeInfo, async () => {
    return sidecar.getRuntimeInfo();
  });

  ipcMain.handle(IPC_CHANNELS.setTheme, async (_event, mode: ThemeMode) => {
    if (mode === "light" || mode === "dark") {
      nativeTheme.themeSource = mode;
      const win = getMainWindow();
      if (win && !win.isDestroyed()) {
        win.setBackgroundColor(mode === "dark" ? "#0a0a0a" : "#fafafa");
      }
    }
  });

  ipcMain.handle(IPC_CHANNELS.selectWorkspace, async () => {
    const win = getMainWindow();
    const result = win
      ? await dialog.showOpenDialog(win, {
          title: "Select workspace folder",
          properties: ["openDirectory"],
        })
      : await dialog.showOpenDialog({
          title: "Select workspace folder",
          properties: ["openDirectory"],
        });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle(
    IPC_CHANNELS.promptStart,
    async (_event, request: PromptStartRequest): Promise<PromptStartResponse> => {
      const prompt = typeof request?.prompt === "string" ? request.prompt.trim() : "";
      if (!prompt) {
        throw new Error("Prompt cannot be empty.");
      }

      const cwd = typeof request?.cwd === "string" && request.cwd.trim() ? request.cwd.trim() : undefined;
      const requestedRunId =
        typeof request?.runId === "string" && request.runId.trim() ? request.runId.trim() : undefined;
      const runId = sidecar.startPrompt(
        prompt,
        cwd,
        (streamEvent) => {
          const win = getMainWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.send(IPC_CHANNELS.promptEvent, streamEvent);
          }
        },
        requestedRunId,
      );

      return { runId };
    },
  );

  ipcMain.handle(IPC_CHANNELS.promptAbort, async (_event, runId: string): Promise<boolean> => {
    if (typeof runId !== "string" || !runId) return false;
    return sidecar.abort(runId);
  });
}
