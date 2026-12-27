export const IPC_CHANNELS = {
  runtimeInfo: "agav:runtime-info",
  selectWorkspace: "agav:select-workspace",
  setTheme: "agav:set-theme",
  promptStart: "agav:prompt-start",
  promptAbort: "agav:prompt-abort",
  promptEvent: "agav:prompt-event",
} as const;

export type ThemeMode = "dark" | "light";

export type SidecarMode = "bundled" | "override" | "dev-js";

export interface RuntimeInfo {
  shellVersion: string;
  electronVersion: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  engineVersion: string | null;
  enginePath: string;
  engineMode: SidecarMode;
  engineAvailable: boolean;
  engineError: string | null;
  defaultCwd: string;
}

export interface PromptStartRequest {
  runId?: string;
  prompt: string;
  cwd?: string;
}

export interface PromptStartResponse {
  runId: string;
}

export type PromptStreamEvent =
  | { runId: string; type: "start"; command: string; cwd: string; startedAt: number }
  | { runId: string; type: "stdout"; chunk: string }
  | { runId: string; type: "stderr"; chunk: string }
  | { runId: string; type: "error"; message: string }
  | { runId: string; type: "exit"; code: number | null; signal: string | null; durationMs: number; aborted: boolean };

export interface AgavDesktopApi {
  getRuntimeInfo(): Promise<RuntimeInfo>;
  selectWorkspace(): Promise<string | null>;
  setTheme(theme: ThemeMode): Promise<void>;
  startPrompt(request: PromptStartRequest): Promise<PromptStartResponse>;
  abortPrompt(runId: string): Promise<boolean>;
  onPromptEvent(listener: (event: PromptStreamEvent) => void): () => void;
}
