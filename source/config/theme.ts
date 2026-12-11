export interface AgavTheme {
  userLabel: string;
  assistantLabel: string;
  toolLabel: string;
  errorColor: string;
  diffAddBg: string;
  diffAddFg: string;
  diffRemoveBg: string;
  diffRemoveFg: string;
  bannerColor: string;
  promptColor: string;
  userBg?: string;
  userFg?: string;
  /** Color for a clickable run — a detected file path, URL, or attachment tile. */
  linkColor: string;
}

const DEFAULT_THEME: AgavTheme = {
  userLabel: "blue",
  assistantLabel: "magenta",
  toolLabel: "yellow",
  errorColor: "red",
  diffAddBg: "#0f2a14",
  diffAddFg: "#a0d4a0",
  diffRemoveBg: "#2a1012",
  diffRemoveFg: "#d4a0a0",
  bannerColor: "cyan",
  promptColor: "green",
  userBg: "#2d2d2d",
  userFg: "white",
  linkColor: "cyan",
};

function defaults(): AgavTheme {
  // COLORFGBG reports the background as the last field. Use the light
  // palette only for the conventional ANSI white and bright white indices.
  const lightTerminal = /^(?:\d+|default);(?:default;)?(?:7|15)$/.test(process.env["COLORFGBG"] ?? "");
  return lightTerminal
    ? { ...DEFAULT_THEME, userBg: "#ededed", userFg: "#242424" }
    : { ...DEFAULT_THEME };
}

let currentTheme = defaults();

export function loadTheme(overrides?: Partial<AgavTheme>): AgavTheme {
  if (overrides) {
    currentTheme = { ...defaults(), ...overrides };
  }
  return currentTheme;
}

export function getTheme(): AgavTheme {
  return currentTheme;
}
