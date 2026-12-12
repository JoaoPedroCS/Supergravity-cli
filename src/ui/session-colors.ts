import type { ColorMode } from "./theme.js";

export const SESSION_ACCENT_COLORS = [
  "coral",
  "peach",
  "amber",
  "lime",
  "mint",
  "teal",
  "sky",
  "indigo",
  "lavender",
  "pink",
  "rose",
  "sand",
] as const;

export type SessionAccentColor = (typeof SESSION_ACCENT_COLORS)[number];

interface SessionColorSpec {
  readonly hex: string;
  readonly ansi16: string;
  readonly pillFg: "black" | "white";
}

const SESSION_COLOR_SPECS: Record<SessionAccentColor, SessionColorSpec> = {
  coral: { hex: "#FB7185", ansi16: "redBright", pillFg: "black" },
  peach: { hex: "#FDBA74", ansi16: "yellowBright", pillFg: "black" },
  amber: { hex: "#FBBF24", ansi16: "yellow", pillFg: "black" },
  lime: { hex: "#A3E635", ansi16: "greenBright", pillFg: "black" },
  mint: { hex: "#34D399", ansi16: "green", pillFg: "black" },
  teal: { hex: "#2DD4BF", ansi16: "cyan", pillFg: "black" },
  sky: { hex: "#38BDF8", ansi16: "cyanBright", pillFg: "black" },
  indigo: { hex: "#818CF8", ansi16: "blueBright", pillFg: "black" },
  lavender: { hex: "#C084FC", ansi16: "magentaBright", pillFg: "black" },
  pink: { hex: "#F472B6", ansi16: "magenta", pillFg: "black" },
  rose: { hex: "#E11D48", ansi16: "red", pillFg: "white" },
  sand: { hex: "#E2D4B7", ansi16: "white", pillFg: "black" },
};

const LEGACY_COLOR_ALIASES: Record<string, SessionAccentColor> = {
  cyan: "teal",
  green: "mint",
  yellow: "amber",
  magenta: "lavender",
  blue: "sky",
  red: "coral",
  white: "sand",
};

const VALID_COLOR_SET: ReadonlySet<string> = new Set(SESSION_ACCENT_COLORS);

/**
 * Normalize a user-supplied `/color` argument.
 * Maps `"default"` or `"reset"` (case-insensitive) to `"default"`,
 * canonical names and legacy ANSI aliases to their canonical palette name,
 * and anything else to `null`.
 */
export function normalizeSessionColor(
  input: string,
): SessionAccentColor | "default" | null {
  const normalized = input.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (normalized === "default" || normalized === "reset") {
    return "default";
  }
  if (VALID_COLOR_SET.has(normalized)) {
    return normalized as SessionAccentColor;
  }
  return LEGACY_COLOR_ALIASES[normalized] ?? null;
}

/**
 * Validate a stored local color override from `sessions.json`.
 * Returns the canonical `SessionAccentColor`, or `undefined` if missing, `"default"`, or invalid.
 */
export function resolveValidSessionColor(
  color: string | undefined,
): SessionAccentColor | undefined {
  if (!color) {
    return undefined;
  }
  const normalized = normalizeSessionColor(color);
  if (normalized === null || normalized === "default") {
    return undefined;
  }
  return normalized;
}

/** Resolve a canonical or legacy session color name to an Ink color for the active colorMode. */
export function resolveSessionColorInk(
  color: string | undefined,
  colorMode: ColorMode,
): string | undefined {
  if (colorMode === "none") {
    return undefined;
  }
  const valid = resolveValidSessionColor(color);
  if (!valid) {
    return undefined;
  }
  const spec = SESSION_COLOR_SPECS[valid];
  return colorMode === "ansi16" ? spec.ansi16 : spec.hex;
}

/**
 * Readable foreground for a session color pill background. With hex colors it is literal
 * black or white, which neither the terminal palette nor bold brightening can turn gray; in
 * 16 colors only the palette names exist (draw them without bold, see `SessionLabel`).
 */
export function getSessionPillForeground(
  color: SessionAccentColor,
  colorMode: ColorMode,
): string {
  const fg = SESSION_COLOR_SPECS[color].pillFg;
  if (colorMode === "ansi16") return fg;
  return fg === "black" ? "#000000" : "#FFFFFF";
}
