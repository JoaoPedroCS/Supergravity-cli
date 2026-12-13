// CSI, OSC and DCS/SOS/PM/APC sequences, with 7-bit (`ESC x`) or 8-bit (C1) introducers.
// An OSC is `ESC ] <digits> [; body] <BEL | ESC \\ | ST>`. No body runs past the next ESC,
// so the scan stays linear and nested sequences are matched on their own. An unterminated
// OSC body ends at the line break, so the lines after it survive; a stray `ESC ]` without
// a numeric code drops only those two bytes. The other strings are dropped only when closed.
const ESCAPE_SEQUENCE_RE =
  /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b\]|\u009d)[0-9]*(?:;[^\u0007\u001b\u009c\n]*)?(?:\u0007|\u001b\\|\u009c)?|(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[^\u001b\u0090\u0098\u009c\u009e\u009f\n]*(?:\u001b\\|\u009c)|\u001b[\x20-\x2f]*[\x30-\x7e]/g;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const CONTROL_EXCEPT_LAYOUT_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Make untrusted text (agy output, titles, tool results) safe to print: drop
 * escape sequences and C0/C1 controls. With `keepLayout`, `\n` and `\t` stay.
 */
export function stripTerminalControls(text: string, { keepLayout = false } = {}): string {
  const withoutEscapes = text.replace(ESCAPE_SEQUENCE_RE, "");
  return withoutEscapes.replace(keepLayout ? CONTROL_EXCEPT_LAYOUT_RE : CONTROL_RE, "");
}

// Invisible bidi and zero-width characters that terminals drop or use to reorder text.
const HIDDEN_FORMAT = "\\u061c\\u200b\\u200c\\u200e\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff";
const NEEDS_SPELLING_RE = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${HIDDEN_FORMAT}]`, "u");
// JSON escapes C0 controls, but leaves DEL, C1 controls and the hidden characters as they are.
const LEFT_BY_JSON_RE = new RegExp(`[\\u007f-\\u009f${HIDDEN_FORMAT}]`, "gu");

/**
 * Spell out control, bidi and zero-width characters (as JSON escapes) so text a person must
 * judge (an approval, a diff) hides nothing; they are never removed or executed.
 */
export function showControls(text: string): string {
  if (!NEEDS_SPELLING_RE.test(text)) return text;
  return JSON.stringify(text)
    .slice(1, -1)
    .replace(LEFT_BY_JSON_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Prose in Arabic, Hebrew, Persian and Indic scripts needs these: ALM, ZWNJ, LRM, RLM. On their
// own they can't reorder a run the way overrides and isolates can.
const PROSE_SAFE_FORMAT = "\\u061c\\u200c\\u200e\\u200f";
const HIDDEN_ALL_RE = new RegExp(`[${HIDDEN_FORMAT}]`, "gu");
const HIDDEN_PROSE_RE = new RegExp(`(?![${PROSE_SAFE_FORMAT}])[${HIDDEN_FORMAT}]`, "gu");

export type HiddenFormatScope = "prose" | "all";

/** Spell hidden format characters as `\uXXXX`, the spelling `showControls` uses. Idempotent. */
export function revealHiddenFormat(text: string, scope: HiddenFormatScope): string {
  return text.replace(
    scope === "prose" ? HIDDEN_PROSE_RE : HIDDEN_ALL_RE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** `stripTerminalControls`, then `revealHiddenFormat`: the one cleaner for transcript-bound text. */
export function cleanTranscriptText(
  text: string,
  { keepLayout = false, scope = "all" }: { keepLayout?: boolean; scope?: HiddenFormatScope } = {},
): string {
  return revealHiddenFormat(stripTerminalControls(text, { keepLayout }), scope);
}
