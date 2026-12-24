import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import iconUrl from "../../../../../assets/desktop/icon.svg";
import logoUrl from "../../../../../docs/public/logo.png";
import type { PromptStreamEvent, RuntimeInfo, ThemeMode } from "../../shared/ipc";
import { MarkdownView } from "./components/MarkdownView";

interface Turn {
  id: string;
  prompt: string;
  cwd: string;
  stdout: string;
  stderr: string;
  status: "running" | "done" | "error" | "aborted";
  exitCode: number | null;
  durationMs: number | null;
  errorMessage: string | null;
}

function getInitialTheme(): ThemeMode {
  try {
    const stored = window.localStorage.getItem("agav-desktop-theme");
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // Ignore storage access errors.
  }
  return "dark";
}

function formatDuration(ms: number | null): string {
  if (ms === null) return "";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function basename(dirPath: string): string {
  const parts = dirPath.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? dirPath;
}

function FolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7.5a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

function ChevronDownIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function ArrowUpIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 19V5M5 12l7-7 7 7" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

function ArrowDownIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14M5 12l7 7 7-7" />
    </svg>
  );
}

const SCROLL_BOTTOM_THRESHOLD_PX = 80;

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [cwd, setCwd] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const transcriptRef = useRef<HTMLElement | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const activeRunIdRef = useRef<string | null>(null);
  const aboutRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    void window.agav.setTheme(theme);
    try {
      window.localStorage.setItem("agav-desktop-theme", theme);
    } catch {
      // Ignore storage access errors.
    }
  }, [theme]);

  useEffect(() => {
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      link.type = "image/svg+xml";
      document.head.appendChild(link);
    }
    link.href = iconUrl;
  }, []);

  useEffect(() => {
    void window.agav.getRuntimeInfo().then((info) => {
      setRuntime(info);
      setCwd(info.defaultCwd);
    });
  }, []);

  useEffect(() => {
    if (!aboutOpen) return;
    function handleOutsideClick(event: MouseEvent) {
      if (aboutRef.current && !aboutRef.current.contains(event.target as Node)) {
        setAboutOpen(false);
      }
    }
    window.addEventListener("mousedown", handleOutsideClick);
    return () => window.removeEventListener("mousedown", handleOutsideClick);
  }, [aboutOpen]);

  useEffect(() => {
    const unsubscribe = window.agav.onPromptEvent((event: PromptStreamEvent) => {
      setTurns((prev) =>
        prev.map((turn) => {
          if (turn.id !== event.runId) return turn;
          switch (event.type) {
            case "start":
              return { ...turn, cwd: event.cwd };
            case "stdout":
              return { ...turn, stdout: turn.stdout + event.chunk };
            case "stderr":
              return { ...turn, stderr: turn.stderr + event.chunk };
            case "error":
              return { ...turn, errorMessage: event.message };
            case "exit": {
              const status: Turn["status"] = event.aborted
                ? "aborted"
                : event.code === 0
                  ? "done"
                  : "error";
              return {
                ...turn,
                status,
                exitCode: event.code,
                durationMs: event.durationMs,
              };
            }
          }
        }),
      );

      if (event.type === "exit") {
        if (activeRunIdRef.current === event.runId) {
          activeRunIdRef.current = null;
        }
        setActiveRunId((current) => (current === event.runId ? null : current));
      }
    });

    return unsubscribe;
  }, []);

  function handleTranscriptScroll() {
    const el = transcriptRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= SCROLL_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    setShowScrollBottom(turns.length > 0 && !nearBottom);
  }

  function scrollToBottom(behavior: ScrollBehavior = "smooth") {
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    transcriptEndRef.current?.scrollIntoView({ behavior, block: "end" });
  }

  useEffect(() => {
    if (turns.length === 0) {
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      return;
    }
    if (isNearBottomRef.current) {
      transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    } else {
      handleTranscriptScroll();
    }
  }, [turns]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [prompt]);

  async function handleSend() {
    const value = prompt.trim();
    if (!value || activeRunIdRef.current) return;

    const runId = crypto.randomUUID();
    activeRunIdRef.current = runId;
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    setSubmitError(null);
    setPrompt("");
    setActiveRunId(runId);
    setTurns((prev) => [
      ...prev,
      {
        id: runId,
        prompt: value,
        cwd,
        stdout: "",
        stderr: "",
        status: "running",
        exitCode: null,
        durationMs: null,
        errorMessage: null,
      },
    ]);

    try {
      await window.agav.startPrompt({ runId, prompt: value, cwd });
    } catch (err) {
      if (activeRunIdRef.current === runId) {
        activeRunIdRef.current = null;
      }
      setActiveRunId((current) => (current === runId ? null : current));
      setTurns((prev) => prev.filter((turn) => turn.id !== runId));
      setPrompt((current) => (current.trim() ? current : value));
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleStop() {
    if (!activeRunId) return;
    await window.agav.abortPrompt(activeRunId);
  }

  async function handlePickWorkspace() {
    const selected = await window.agav.selectWorkspace();
    if (selected) setCwd(selected);
  }

  function handleNewThread() {
    if (activeRunId) return;
    setTurns([]);
    setSubmitError(null);
    textareaRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  }

  const projectName = cwd ? basename(cwd) : "Choose project";
  const engineChannel =
    runtime?.engineMode === "bundled"
      ? "Bundled engine"
      : runtime?.engineMode === "override"
        ? "Custom binary override"
        : "Development runtime";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <img src={logoUrl} alt="" className="brand-icon" />
          <span className="brand-mark">Agav</span>
        </div>

        <div className="topbar-right">
          {turns.length > 0 && (
            <button
              type="button"
              className="ghost-btn"
              disabled={Boolean(activeRunId)}
              onClick={handleNewThread}
              title="Start a new conversation"
            >
              <PlusIcon />
              <span>New</span>
            </button>
          )}

          <div className="about-wrap" ref={aboutRef}>
            <button
              type="button"
              className={aboutOpen ? "icon-btn is-active" : "icon-btn"}
              onClick={() => setAboutOpen((open) => !open)}
              aria-label="About Agav Desktop"
              aria-expanded={aboutOpen}
              title="About Agav Desktop"
            >
              <InfoIcon />
            </button>

            {aboutOpen && (
              <div className="about-popover" role="dialog" aria-label="About Agav Desktop">
                <div className="about-header">
                  <img src={iconUrl} alt="" className="about-icon" />
                  <div>
                    <div className="about-title">
                      Agav Desktop {runtime?.shellVersion ?? ""}
                    </div>
                    <div className="about-subtitle">
                      Engine: agav {runtime?.engineVersion ?? "unavailable"}
                    </div>
                  </div>
                </div>
                {runtime && (
                  <dl className="about-meta">
                    <div>
                      <dt>Runtime</dt>
                      <dd>{engineChannel}</dd>
                    </div>
                    <div>
                      <dt>Channel</dt>
                      <dd>{runtime.shellVersion.includes("-beta") ? "Beta" : "Stable"}</dd>
                    </div>
                    <div>
                      <dt>Path</dt>
                      <dd className="about-path" title={runtime.enginePath}>
                        {runtime.enginePath}
                      </dd>
                    </div>
                  </dl>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setTheme((current) => (current === "dark" ? "light" : "dark"))}
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          >
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
          </button>
        </div>
      </header>

      {runtime && !runtime.engineAvailable && (
        <div className="banner banner-error">
          {runtime.engineError ?? "Agav engine is unavailable."}
        </div>
      )}

      <div className="transcript-wrap">
        <main
          ref={transcriptRef}
          className="transcript scrollbar-thin"
          onScroll={handleTranscriptScroll}
        >
          {turns.length === 0 ? (
            <section className="empty-state">
              <img src={logoUrl} alt="Agav" className="hero-logo" />
              <h1 className="crt-glow">What would you like to build?</h1>
              <p>Ask a question, review code, or make changes in your project.</p>
            </section>
          ) : (
            <div className="turns">
              {turns.map((turn) => (
                <article key={turn.id} className="turn">
                  <div className="turn-prompt">
                    <div className="turn-role role-user">You</div>
                    <div className="turn-prompt-text">
                      <span className="prompt-marker">❯</span>
                      <span>{turn.prompt}</span>
                    </div>
                  </div>

                  <div className="turn-response">
                    <div className="turn-role role-assistant">
                      <span>Agav</span>
                      {turn.status === "running" && (
                        <span className="status-tag running">working</span>
                      )}
                      {turn.status === "done" && (
                        <span className="status-tag done">
                          {formatDuration(turn.durationMs)}
                        </span>
                      )}
                      {turn.status === "aborted" && (
                        <span className="status-tag aborted">
                          stopped · {formatDuration(turn.durationMs)}
                        </span>
                      )}
                      {turn.status === "error" && (
                        <span className="status-tag error">
                          exit {turn.exitCode ?? "?"} · {formatDuration(turn.durationMs)}
                        </span>
                      )}
                    </div>

                    {turn.stderr.trim() && (
                      <details className="stderr-panel" open={turn.status === "error"}>
                        <summary>Activity</summary>
                        <pre className="scrollbar-thin">{turn.stderr}</pre>
                      </details>
                    )}

                    {turn.errorMessage && (
                      <div className="turn-error">{turn.errorMessage}</div>
                    )}

                    <MarkdownView content={turn.stdout} streaming={turn.status === "running"} />
                  </div>
                </article>
              ))}
              <div ref={transcriptEndRef} />
            </div>
          )}
        </main>

        {showScrollBottom && (
          <button
            type="button"
            className="scroll-bottom-btn"
            onClick={() => scrollToBottom("smooth")}
            aria-label="Jump to latest output"
            title="Jump to latest output"
          >
            <ArrowDownIcon />
          </button>
        )}
      </div>

      <footer className="composer-wrap">
        {submitError && <div className="composer-error">{submitError}</div>}
        <div className="composer-box">
          <textarea
            ref={textareaRef}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask anything about your project…"
            rows={1}
          />

          <div className="composer-toolbar">
            <button
              type="button"
              className="project-picker"
              onClick={() => void handlePickWorkspace()}
              title={cwd ? `Project folder: ${cwd}\nClick to change` : "Choose a project folder"}
            >
              <FolderIcon />
              <span className="project-name">{projectName}</span>
              <ChevronDownIcon />
            </button>

            <div className="composer-actions">
              <span className="composer-hint">Enter to send · Shift+Enter for new line</span>
              {activeRunId ? (
                <button
                  type="button"
                  className="send-btn is-stop"
                  onClick={() => void handleStop()}
                  aria-label="Stop"
                  title="Stop"
                >
                  <StopIcon />
                </button>
              ) : (
                <button
                  type="button"
                  className="send-btn"
                  disabled={!prompt.trim() || (runtime !== null && !runtime.engineAvailable)}
                  onClick={() => void handleSend()}
                  aria-label="Send prompt"
                  title="Send prompt"
                >
                  <ArrowUpIcon />
                </button>
              )}
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
