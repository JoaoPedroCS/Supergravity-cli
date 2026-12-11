// An OSC is `ESC ] <digits> [; body] <BEL | ESC \\>`. The body never runs past
// the next ESC, so the scan stays linear and nested sequences are matched on
// their own. An unterminated body ends at the line break, so the lines after
// it survive; a stray `ESC ]` without a numeric code drops only those two bytes.
const ESCAPE_SEQUENCE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][0-9]*(?:;[^\u0007\u001b\n]*)?(?:\u0007|\u001b\\)?|[\x20-\x2f]*[\x30-\x7e])/g;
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
