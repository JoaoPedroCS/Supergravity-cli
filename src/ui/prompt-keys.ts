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

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

function trailingPrefixLength(text: string, target: string): number {
  const maxLen = Math.min(text.length, target.length - 1);
  for (let len = maxLen; len > 0; len -= 1) {
    if (text.endsWith(target.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

export function createBracketedPasteStripper(): (chunk: string) => string {
  let inPaste = false;
  let pending = "";

  return (chunk: string): string => {
    const data = pending + chunk;
    pending = "";
    let out = "";
    let cursor = 0;

    while (cursor < data.length) {
      if (inPaste) {
        const endIdx = data.indexOf(PASTE_END, cursor);
        if (endIdx !== -1) {
          inPaste = false;
          cursor = endIdx + PASTE_END.length;
          continue;
        }
        const rem = data.slice(cursor);
        const keep = trailingPrefixLength(rem, PASTE_END);
        if (keep > 0) {
          pending = rem.slice(rem.length - keep);
        }
        break;
      }

      const startIdx = data.indexOf(PASTE_START, cursor);
      if (startIdx !== -1) {
        out += data.slice(cursor, startIdx);
        inPaste = true;
        cursor = startIdx + PASTE_START.length;
        continue;
      }
      const rem = data.slice(cursor);
      const keep = trailingPrefixLength(rem, PASTE_START);
      if (keep > 0) {
        out += rem.slice(0, rem.length - keep);
        pending = rem.slice(rem.length - keep);
      } else {
        out += rem;
      }
      break;
    }

    return out;
  };
}
