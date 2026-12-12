import { cleanTranscriptText } from "../util/terminal-text.js";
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
    if (entry.role === "user" && !entry.hidden && entry.text.trim().length > 0) {
      return entry.text;
    }
  }
  return undefined;
}

const WHITESPACE_CHAR_RE = /\s/;

function collapseAndTruncatePrompt(prompt: string, maxChars: number): string {
  // Rows restored from an older open-sessions.json may still carry escapes.
  const raw = cleanTranscriptText(prompt, { keepLayout: true, scope: "prose" });
  const out: string[] = [];
  let pendingSpace = false;
  let i = 0;

  while (i < raw.length) {
    const cp = raw.codePointAt(i)!;
    const ch = cp > 0xffff ? raw.slice(i, i + 2) : raw[i]!;
    i += ch.length;

    if (WHITESPACE_CHAR_RE.test(ch)) {
      if (out.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      out.push(" ");
      pendingSpace = false;
      if (out.length > maxChars) {
        return `${out.slice(0, maxChars - 1).join("")}…`;
      }
    }

    out.push(ch);
    if (out.length > maxChars) {
      return `${out.slice(0, maxChars - 1).join("")}…`;
    }
  }

  return out.join("");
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
  const trimmedOverride = overrideTitle && cleanTranscriptText(overrideTitle, { scope: "prose" }).trim();
  if (trimmedOverride) {
    return { text: trimmedOverride, isPlaceholder: false };
  }

  const trimmedTitle = title && cleanTranscriptText(title, { scope: "prose" }).trim();
  if (
    trimmedTitle &&
    trimmedTitle !== sessionId &&
    !isUuidLike(trimmedTitle)
  ) {
    return { text: trimmedTitle, isPlaceholder: false };
  }

  if (firstPrompt) {
    const text = collapseAndTruncatePrompt(firstPrompt, FIRST_PROMPT_TITLE_MAX_CHARS);
    if (text) {
      return { text, isPlaceholder: false };
    }
  }

  return { text: UNTITLED_SESSION_LABEL, isPlaceholder: true };
}
