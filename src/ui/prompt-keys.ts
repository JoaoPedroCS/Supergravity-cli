import { normalizeNewlines } from "./prompt-editing.js";
import { extractPrintableInput } from "./terminal.js";

const CTRL_ENTER_SEQ_RE = /^(?:\u001b)?(?:\[(?:13|57414);5(?::[12])?u|\[27;5;13~)$/;
const CTRL_ENTER_RELEASE_SEQ_RE = /^(?:\u001b)?\[(?:13|57414);5:3u$/;
const SHIFT_ENTER_SEQ_RE = /^(?:\u001b)?(?:\[13;2(?::[12])?u|\[27;2;13~)$/;
const SHIFT_ENTER_RELEASE_SEQ_RE = /^(?:\u001b)?\[13;2:3u$/;

export function isCtrlEnterSequence(input: string): boolean {
  return CTRL_ENTER_SEQ_RE.test(input);
}

export function isShiftEnterSequence(input: string): boolean {
  return SHIFT_ENTER_SEQ_RE.test(input);
}

export function isEnterReleaseSequence(input: string): boolean {
  return CTRL_ENTER_RELEASE_SEQ_RE.test(input) || SHIFT_ENTER_RELEASE_SEQ_RE.test(input);
}

export function splitTrailingEnter(input: string): string | null {
  const match = /^([^\r\n]+)\r\n?$/.exec(input);
  return match ? match[1]! : null;
}

export function extractPastedText(input: string): string {
  return normalizeNewlines(input)
    .split("\n")
    .map((line) => line.split("\t").map(extractPrintableInput).join("\t"))
    .join("\n");
}
