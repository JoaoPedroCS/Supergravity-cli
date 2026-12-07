export const SESSION_ACCENT_COLORS = [
  "cyan",
  "green",
  "yellow",
  "magenta",
  "blue",
  "red",
  "white",
] as const;

export type SessionAccentColor = (typeof SESSION_ACCENT_COLORS)[number];

const VALID_COLOR_SET: ReadonlySet<string> = new Set(SESSION_ACCENT_COLORS);

/**
 * Normalize a user-supplied `/color` argument.
 * Maps `"default"` or `"reset"` (case-insensitive) to `"default"`,
 * valid Ink accent color names to their lowercase palette name,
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
  return null;
}

/**
 * Validate a stored local color override from `sessions.json`.
 * Returns the valid `SessionAccentColor`, or `undefined` if missing, `"default"`, or invalid.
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

const DARK_FOREGROUND_COLORS: ReadonlySet<SessionAccentColor> = new Set([
  "cyan",
  "green",
  "yellow",
  "white",
]);

/** Readable foreground for a session color pill background. */
export function getSessionPillForeground(
  color: SessionAccentColor,
): "black" | "white" {
  return DARK_FOREGROUND_COLORS.has(color) ? "black" : "white";
}
