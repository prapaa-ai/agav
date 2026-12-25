import { contextBridge, ipcRenderer } from "electron";
import {
  IPC_CHANNELS,
  type AgavDesktopApi,
  type PromptStartRequest,
  type PromptStreamEvent,
  type ThemeMode,
} from "../shared/ipc";

const api: AgavDesktopApi = {
  getRuntimeInfo: () => ipcRenderer.invoke(IPC_CHANNELS.runtimeInfo),
  selectWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.selectWorkspace),
  setTheme: (theme: ThemeMode) => ipcRenderer.invoke(IPC_CHANNELS.setTheme, theme),
  startPrompt: (request: PromptStartRequest) => ipcRenderer.invoke(IPC_CHANNELS.promptStart, request),
  abortPrompt: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.promptAbort, runId),
  onPromptEvent: (listener: (event: PromptStreamEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: PromptStreamEvent) => {
      listener(payload);
    };
    ipcRenderer.on(IPC_CHANNELS.promptEvent, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.promptEvent, handler);
    };
  },
};

contextBridge.exposeInMainWorld("agav", api);
