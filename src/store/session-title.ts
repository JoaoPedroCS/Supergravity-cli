import type { TranscriptEntry } from "../types/acp.js";

export const FIRST_PROMPT_TITLE_MAX_CHARS = 40;
export const UNTITLED_SESSION_LABEL = "Current chat";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionDisplayTitle {
  text: string;
  isPlaceholder: boolean;
}

export interface ResolveSessionDisplayTitleInput {
  sessionId?: string;
  title?: string | null;
  firstPrompt?: string | null;
  overrideTitle?: string | null;
}

/**
 * Return true when `value` matches a standard canonical UUID string.
 */
export function isUuidLike(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Extract the text of the first non-whitespace user prompt from transcript entries.
 */
export function getFirstUserPrompt(
  entries: readonly TranscriptEntry[],
): string | undefined {
  for (const entry of entries) {
    if (entry.role === "user" && entry.text.trim().length > 0) {
      return entry.text;
    }
  }
  return undefined;
}

/**
 * Resolve a human-friendly session title without ever exposing raw UUIDs or session IDs.
 */
export function resolveSessionDisplayTitle({
  sessionId,
  title,
  firstPrompt,
  overrideTitle,
}: ResolveSessionDisplayTitleInput): SessionDisplayTitle {
  const trimmedOverride = overrideTitle?.trim();
  if (trimmedOverride) {
    return { text: trimmedOverride, isPlaceholder: false };
  }

  const trimmedTitle = title?.trim();
  if (
    trimmedTitle &&
    trimmedTitle !== sessionId &&
    !isUuidLike(trimmedTitle)
  ) {
    return { text: trimmedTitle, isPlaceholder: false };
  }

  const collapsedPrompt = firstPrompt?.replace(/\s+/g, " ").trim();
  if (collapsedPrompt) {
    const codepoints = Array.from(collapsedPrompt);
    const text =
      codepoints.length > FIRST_PROMPT_TITLE_MAX_CHARS
        ? `${codepoints.slice(0, FIRST_PROMPT_TITLE_MAX_CHARS - 1).join("")}…`
        : collapsedPrompt;
    return { text, isPlaceholder: false };
  }

  return { text: UNTITLED_SESSION_LABEL, isPlaceholder: true };
}
