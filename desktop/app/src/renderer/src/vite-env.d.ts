/// <reference types="vite/client" />
import type { AgavDesktopApi } from "../../shared/ipc";

declare global {
  interface Window {
    agav: AgavDesktopApi;
  }
}

export {};
