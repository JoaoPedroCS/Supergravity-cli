import {
  EMPTY_STATE,
  getSelectionRange,
  moveCursor,
  normalizeNewlines,
  type InputState,
} from "./prompt-editing.js";
import { extractPrintableInput } from "./terminal.js";
import type { SavedHistoryDraft } from "./use-history-search.js";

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
 * A chunk holding one line of text and a final `\r` is typed text plus Enter (fast typing,
 * SSH batching, key replay); returns that text, or null for any other chunk.
 */
export function splitTrailingEnter(input: string): string | null {
  return /^[^\r\n]+\r$/.test(input) ? input.slice(0, -1) : null;
}

/** Printable text of an unbracketed paste, keeping its line breaks and tabs. */
export function extractPastedText(input: string): string {
  return normalizeNewlines(input)
    .split("\n")
    .map((line) => line.split("\t").map(extractPrintableInput).join("\t"))
    .join("\n");
}

export interface HistoryNav {
  index: number | null;
  savedDraft: SavedHistoryDraft | null;
}

export const IDLE_HISTORY_NAV: HistoryNav = { index: null, savedDraft: null };

function entryState(entry: string): InputState {
  return { ...EMPTY_STATE, value: entry, cursor: entry.length };
}

/**
 * ↑/↓ once the caret cannot move to another visual row: walk the history (↑ first jumps
 * to the start of a non-empty draft), or collapse to the draft's boundary. Returns null
 * when nothing changes.
 */
export function stepHistory(
  current: InputState,
  direction: -1 | 1,
  nav: HistoryNav,
  entries: readonly string[],
): { state: InputState; nav: HistoryNav } | null {
  const clearSelection =
    getSelectionRange(current) !== null ? { state: { ...current, selectionAnchor: null }, nav } : null;
  if (direction === -1) {
    if (nav.index === null && current.value.length > 0 && current.cursor > 0) {
      return { state: moveCursor(current, 0, false), nav };
    }
    if (nav.index === null && entries.length > 0) {
      const index = entries.length - 1;
      return {
        state: entryState(entries[index]!),
        nav: {
          index,
          savedDraft: { value: current.value, cursor: current.cursor, images: current.images },
        },
      };
    }
    if (nav.index !== null && nav.index > 0) {
      return { state: entryState(entries[nav.index - 1]!), nav: { ...nav, index: nav.index - 1 } };
    }
    return clearSelection;
  }
  if (nav.index !== null) {
    if (nav.index < entries.length - 1) {
      return { state: entryState(entries[nav.index + 1]!), nav: { ...nav, index: nav.index + 1 } };
    }
    const draft = nav.savedDraft;
    return {
      state: draft ? { ...EMPTY_STATE, ...draft } : EMPTY_STATE,
      nav: IDLE_HISTORY_NAV,
    };
  }
  if (current.cursor !== current.value.length) {
    return { state: moveCursor(current, current.value.length, false), nav };
  }
  return clearSelection;
}
