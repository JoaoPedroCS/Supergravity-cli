import { normalizeNewlines } from "./prompt-editing.js";
import { extractPrintableInput } from "./terminal.js";

const CTRL_ENTER_SEQ_RE = /^(?:\u001b)?(?:\[(?:13|57414);5(?::[12])?u|\[27;5;13~)$/;
const CTRL_ENTER_RELEASE_SEQ_RE = /^(?:\u001b)?\[(?:13|57414);5:3u$/;
const SHIFT_ENTER_SEQ_RE = /^(?:\u001b)?(?:\[13;2(?::[12])?u|\[27;2;13~)$/;
const SHIFT_ENTER_RELEASE_SEQ_RE = /^(?:\u001b)?\[13;2:3u$/;

/** Match Ctrl+Enter CSI-u (`\u001b[13;5u`, keypad `57414`) and xterm modifyOtherKeys (`\u001b[27;5;13~`), excluding Kitty key-release (`:3u`). */
export function isCtrlEnterSequence(input: string): boolean {
  return CTRL_ENTER_SEQ_RE.test(input);
}

/** Match Shift+Enter CSI-u (`\u001b[13;2u`) and xterm modifyOtherKeys (`\u001b[27;2;13~`), excluding Kitty key-release (`:3u`). */
export function isShiftEnterSequence(input: string): boolean {
  return SHIFT_ENTER_SEQ_RE.test(input);
}

/** Kitty key-release reports for Ctrl+Enter and Shift+Enter, which must be ignored. */
export function isEnterReleaseSequence(input: string): boolean {
  return CTRL_ENTER_RELEASE_SEQ_RE.test(input) || SHIFT_ENTER_RELEASE_SEQ_RE.test(input);
}

/**
 * A chunk holding one line of text and a final `\r` (or CRLF) is typed text plus Enter (fast typing,
 * SSH batching, key replay); returns that text, or null for any other chunk.
 */
export function splitTrailingEnter(input: string): string | null {
  const match = /^([^\r\n]+)\r\n?$/.exec(input);
  return match ? match[1]! : null;
}

/** Printable text of an unbracketed paste, keeping its line breaks and tabs. */
export function extractPastedText(input: string): string {
  return normalizeNewlines(input)
    .split("\n")
    .map((line) => line.split("\t").map(extractPrintableInput).join("\t"))
    .join("\n");
}
