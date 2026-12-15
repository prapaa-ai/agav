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

/** Colors for the two accents inside the user prompt band. */
export interface PromptAccents {
  /** The `❯` marker on the first row. */
  marker: string;
  /** The `AUTOMATION` heading. */
  heading: string;
}

const DARK_BAND_ACCENTS: PromptAccents = { marker: "green", heading: "yellow" };
// Green and yellow wash out on a light band: the same two hues, darkened.
const LIGHT_BAND_ACCENTS: PromptAccents = { marker: "#116329", heading: "#7d4e00" };

/** Whether a band color is light enough to need the darker accents. */
function isLightBand(color: string | undefined): boolean {
  if (color === undefined) return false;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) return ["white", "whitebright"].includes(color.trim().toLowerCase());
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  // Perceived brightness (ITU-R BT.601), 0 to 255.
  return 0.299 * r! + 0.587 * g! + 0.114 * b! > 150;
}

/**
 * The marker and heading colors that read on the theme's prompt band: green
 * and yellow on a dark band (the default look), darker ones on a light band,
 * whether the light band comes from the terminal's palette or from `userBg`.
 */
export function promptAccents(theme: AgavTheme = currentTheme): PromptAccents {
  return isLightBand(theme.userBg) ? LIGHT_BAND_ACCENTS : DARK_BAND_ACCENTS;
}

export function loadTheme(overrides?: Partial<AgavTheme>): AgavTheme {
  if (overrides) {
    currentTheme = { ...defaults(), ...overrides };
  }
  return currentTheme;
}

export function getTheme(): AgavTheme {
  return currentTheme;
}
