import type { PromptImage } from "../types/acp.js";
import { cellWidth } from "./text-layout.js";

interface ImageAttachment {
  id: number;
  image: PromptImage;
}

export interface PasteAttachment {
  id: number;
  text: string;
  lineCount: number;
}

export interface InputState {
  value: string;
  cursor: number;
  /** Selection anchor index in `value`, or `null` when no selection is active. */
  selectionAnchor: number | null;
  suggestionIndex: number;
  dropdownDismissed: boolean;
  suggestionNavigated: boolean;
  /** Images whose `[Image #N]` chips live in `value`. */
  images: readonly ImageAttachment[];
  /** Long pastes whose `[Pasted N lines]` chips live in `value`. */
  pastes: readonly PasteAttachment[];
}

export interface SelectionRange {
  start: number;
  end: number;
}

export const PASTE_FOLD_MIN_LINES = 10;

export const EMPTY_STATE: InputState = {
  value: "",
  cursor: 0,
  selectionAnchor: null,
  suggestionIndex: 0,
  dropdownDismissed: false,
  suggestionNavigated: false,
  images: [],
  pastes: [],
};

/** Normalize pasted or raw multi-char input so line breaks are always `\n`. */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/*
 * Image chips (`U+E001..U+EFFF`) and folded paste chips (`U+F001..U+F8FF`) are stored in
 * `value` as ONE private-use character each, so cursor motion, Backspace and edits treat
 * them as atomic units and typed `[Image #1]` / `[Pasted 10 lines]` text can never be
 * mistaken for them.
 */
const CHIP_BASE = 0xe000;
const CHIP_MAX = 0xefff;
const PASTE_CHIP_BASE = 0xf000;
const PASTE_CHIP_MAX = 0xf8ff;
const PRIVATE_USE_REGEX = /[\ue000-\uf8ff]/g;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function chipChar(id: number): string {
  return String.fromCharCode(CHIP_BASE + id);
}

function pasteChipChar(id: number): string {
  return String.fromCharCode(PASTE_CHIP_BASE + id);
}

export function chipId(char: string | undefined): number | null {
  if (char === undefined || char.length !== 1) {
    return null;
  }
  const code = char.charCodeAt(0);
  return code > CHIP_BASE && code <= CHIP_MAX ? code - CHIP_BASE : null;
}

export function pasteChipId(char: string | undefined): number | null {
  if (char === undefined || char.length !== 1) {
    return null;
  }
  const code = char.charCodeAt(0);
  return code > PASTE_CHIP_BASE && code <= PASTE_CHIP_MAX ? code - PASTE_CHIP_BASE : null;
}

/** Drop private-use characters from typed or pasted text so they can't pose as chips. */
export function sanitizeInput(text: string): string {
  return text.replace(PRIVATE_USE_REGEX, "");
}

/** Width a tab takes in the prompt, which draws it as this many spaces. */
const PROMPT_TAB_WIDTH = 4;

/**
 * Terminal cells one code point of the draft takes: chips as their label, tabs fixed.
 * `pastes` are the draft's folded pastes, whose labels carry their line count.
 */
export function promptCharWidth(pastes: readonly PasteAttachment[]): (ch: string) => number {
  return (ch) => {
    if (ch === "\t") {
      return PROMPT_TAB_WIDTH;
    }
    return chipId(ch) !== null || pasteChipId(ch) !== null
      ? expandChips(ch, pastes).length
      : cellWidth(ch);
  };
}

/** The draft as drawn: chips expanded to their labels, tabs as spaces. */
export function displayDraft(text: string, pastes: readonly PasteAttachment[]): string {
  return expandChips(text, pastes).replace(/\t/g, " ".repeat(PROMPT_TAB_WIDTH));
}

/** Expand chip characters to the `[Image #N]` / `[Pasted N lines]` labels the user sees. */
export function expandChips(text: string, pastes: readonly PasteAttachment[] = []): string {
  return text.replace(PRIVATE_USE_REGEX, (char) => {
    const pId = pasteChipId(char);
    if (pId !== null) {
      const paste = pastes.find((item) => item.id === pId);
      return `[Pasted ${paste?.lineCount ?? "?"} lines]`;
    }
    return `[Image #${chipId(char) ?? "?"}]`;
  });
}

/** Replace paste chips with their verbatim text, leaving image chips in place. */
function unfoldPastes(text: string, pastes: readonly PasteAttachment[]): string {
  return text.replace(PRIVATE_USE_REGEX, (char) => {
    const pId = pasteChipId(char);
    return pId === null ? char : (pastes.find((item) => item.id === pId)?.text ?? "");
  });
}

/** Expand paste chips to their verbatim text and image chips to their label. */
export function expandPastes(text: string, pastes: readonly PasteAttachment[]): string {
  return expandChips(unfoldPastes(text, pastes));
}

/** Count logical lines in a normalized paste (ignoring a single trailing newline). */
export function countPasteLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (body.length === 0) {
    return text.length;
  }
  return body.split("\n").length;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Code units segmented around the cursor; longer clusters are split at this window. */
const GRAPHEME_WINDOW = 64;

/** Index where the grapheme cluster ending at `index` starts. */
export function prevGraphemeBoundary(value: string, index: number): number {
  const from = Math.max(0, index - GRAPHEME_WINDOW);
  const last = graphemes.segment(value.slice(from, index)).containing(index - from - 1);
  return last ? from + last.index : index;
}

/** Index just past the grapheme cluster starting at `index`. */
export function nextGraphemeBoundary(value: string, index: number): number {
  const first = graphemes.segment(value.slice(index, index + GRAPHEME_WINDOW)).containing(0);
  return first ? index + first.segment.length : index;
}

function clampCursor(value: string, cursor: number): number {
  return Math.max(0, Math.min(cursor, value.length));
}

/** Return the normalized `[start, end)` range when a non-empty selection is active. */
export function getSelectionRange(
  state: Pick<InputState, "cursor" | "selectionAnchor">,
): SelectionRange | null {
  if (state.selectionAnchor === null || state.selectionAnchor === state.cursor) {
    return null;
  }
  return {
    start: Math.min(state.selectionAnchor, state.cursor),
    end: Math.max(state.selectionAnchor, state.cursor),
  };
}

/** Replace `[start, end)` in `value`, dropping any image or paste chips removed in that slice. */
function replaceRange(
  state: InputState,
  start: number,
  end: number,
  replacement = "",
  extraImages: readonly ImageAttachment[] = [],
  extraPastes: readonly PasteAttachment[] = [],
): InputState {
  const from = clampCursor(state.value, Math.min(start, end));
  const to = clampCursor(state.value, Math.max(start, end));
  const removedSlice = state.value.slice(from, to);
  let nextImages = state.images;
  let nextPastes = state.pastes;
  if (removedSlice.length > 0 && (state.images.length > 0 || state.pastes.length > 0)) {
    const removedImageIds = new Set<number>();
    const removedPasteIds = new Set<number>();
    for (const ch of removedSlice) {
      const iId = chipId(ch);
      if (iId !== null) {
        removedImageIds.add(iId);
        continue;
      }
      const pId = pasteChipId(ch);
      if (pId !== null) {
        removedPasteIds.add(pId);
      }
    }
    if (removedImageIds.size > 0) {
      nextImages = state.images.filter((item) => !removedImageIds.has(item.id));
    }
    if (removedPasteIds.size > 0) {
      nextPastes = state.pastes.filter((item) => !removedPasteIds.has(item.id));
    }
  }
  if (extraImages.length > 0) {
    nextImages = [...nextImages, ...extraImages];
  }
  if (extraPastes.length > 0) {
    nextPastes = [...nextPastes, ...extraPastes];
  }
  return {
    ...state,
    value: state.value.slice(0, from) + replacement + state.value.slice(to),
    cursor: from + replacement.length,
    selectionAnchor: null,
    suggestionIndex: 0,
    images: nextImages,
    pastes: nextPastes,
  };
}

/** Insert `text` at the cursor, replacing any active selection first. */
export function insertAt(state: InputState, text: string): InputState {
  const sel = getSelectionRange(state);
  if (sel) {
    return replaceRange(state, sel.start, sel.end, text);
  }
  return replaceRange(state, state.cursor, state.cursor, text);
}

/**
 * Insert pasted text at the cursor, folding pastes with `>= PASTE_FOLD_MIN_LINES` lines
 * into an atomic `[Pasted N lines]` chip while keeping the exact verbatim text in `pastes`.
 */
export function insertPasted(state: InputState, text: string): InputState {
  const lineCount = countPasteLines(text);
  if (lineCount < PASTE_FOLD_MIN_LINES) {
    return insertAt(state, text);
  }
  const sel = getSelectionRange(state);
  const baseState = sel ? replaceRange(state, sel.start, sel.end) : state;
  const id = baseState.pastes.reduce((max, item) => Math.max(max, item.id), 0) + 1;
  return replaceRange(
    baseState,
    baseState.cursor,
    baseState.cursor,
    pasteChipChar(id),
    [],
    [{ id, text, lineCount }],
  );
}

/** Insert an `[Image #N] ` chip at the cursor (replacing any active selection). */
export function attachImage(state: InputState, image: PromptImage): InputState {
  const sel = getSelectionRange(state);
  const start = sel ? sel.start : state.cursor;
  const end = sel ? sel.end : state.cursor;
  const baseState = sel ? replaceRange(state, start, end) : state;
  const id = baseState.images.reduce((max, item) => Math.max(max, item.id), 0) + 1;
  return replaceRange(baseState, baseState.cursor, baseState.cursor, `${chipChar(id)} `, [
    { id, image },
  ]);
}

/** Rebuild an input state from displayed text, turning `[Image #N]` placeholders back into chips. */
export function draftToState(text: string, images: readonly PromptImage[]): InputState {
  const attached: ImageAttachment[] = [];
  let value = sanitizeInput(normalizeNewlines(text)).replace(/\[Image #\d+\]/g, (match) => {
    const image = images[attached.length];
    if (!image) {
      return match;
    }
    const id = attached.length + 1;
    attached.push({ id, image });
    return chipChar(id);
  });
  for (const image of images.slice(attached.length)) {
    const id = attached.length + 1;
    attached.push({ id, image });
    value += `${chipChar(id)} `;
  }
  if (attached.length === 0 && countPasteLines(value) >= PASTE_FOLD_MIN_LINES) {
    return insertPasted(EMPTY_STATE, value);
  }
  return { ...EMPTY_STATE, value, cursor: value.length, images: attached };
}

/**
 * Split the input into the verbatim text sent to agy (paste chips expanded, image chips
 * stripped) and the attached images.
 */
export function collectAttachments(state: InputState): {
  text: string;
  images: PromptImage[];
  /** The input with `[Image #N]` labels and verbatim pastes, so it can be restored as a draft. */
  displayText: string;
  /** True when a chip leads the input and text follows, so the image should lead the prompt. */
  imagesFirst: boolean;
} {
  const imageById = new Map(state.images.map((item) => [item.id, item.image]));
  const pasteById = new Map(state.pastes.map((item) => [item.id, item.text]));
  const images: PromptImage[] = [];
  const expanded = state.value.replace(/[\ue000-\uefff] ?|[\uf000-\uf8ff]/g, (match) => {
    const pId = pasteChipId(match[0]);
    if (pId !== null) {
      return pasteById.get(pId) ?? "";
    }
    const image = imageById.get(chipId(match[0]) ?? -1);
    if (image) {
      images.push(image);
    }
    return "";
  });
  const text = images.length > 0 ? expanded.trim() : expanded;
  const first = state.value.trimStart()[0];
  const leadingChip = first !== undefined && imageById.has(chipId(first) ?? -1);
  return {
    text,
    images,
    displayText: expandPastes(state.value, state.pastes),
    imagesFirst: leadingChip && text.length > 0,
  };
}

/** Return the index of the start of the line containing `cursor`. */
function lineStart(value: string, cursor: number): number {
  const pos = clampCursor(value, cursor);
  if (pos === 0) {
    return 0;
  }
  const prevNewline = value.lastIndexOf("\n", pos - 1);
  return prevNewline === -1 ? 0 : prevNewline + 1;
}

/** Return the index of the end of the line containing `cursor` (before any `\n`). */
function lineEnd(value: string, cursor: number): number {
  const pos = clampCursor(value, cursor);
  const nextNewline = value.indexOf("\n", pos);
  return nextNewline === -1 ? value.length : nextNewline;
}

function prevCodePoint(value: string, index: number): { ch: string; index: number } {
  if (index >= 2) {
    const low = value.charCodeAt(index - 1);
    const high = value.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
      return { ch: value.slice(index - 2, index), index: index - 2 };
    }
  }
  return { ch: value[index - 1]!, index: index - 1 };
}

function nextCodePoint(value: string, index: number): { ch: string; nextIndex: number } {
  const cp = value.codePointAt(index)!;
  const ch = String.fromCodePoint(cp);
  return { ch, nextIndex: index + ch.length };
}

function isWordChar(ch: string): boolean {
  return WORD_CHAR_RE.test(ch);
}

function isChip(ch: string): boolean {
  return chipId(ch) !== null || pasteChipId(ch) !== null;
}

/** Return the previous word-start boundary before `cursor` (treating image chips as single units). */
function prevWordBoundary(value: string, cursor: number): number {
  let i = clampCursor(value, cursor);
  while (i > 0) {
    const prev = prevCodePoint(value, i);
    if (isWordChar(prev.ch) || isChip(prev.ch)) {
      break;
    }
    i = prev.index;
  }
  if (i > 0) {
    const prev = prevCodePoint(value, i);
    if (isChip(prev.ch)) {
      return prev.index;
    }
    while (i > 0) {
      const p = prevCodePoint(value, i);
      if (!isWordChar(p.ch)) {
        break;
      }
      i = p.index;
    }
  }
  return i;
}

/** Return the next word-end boundary after `cursor` (treating image chips as single units). */
function nextWordBoundary(value: string, cursor: number): number {
  const len = value.length;
  let i = clampCursor(value, cursor);
  while (i < len) {
    const cur = nextCodePoint(value, i);
    if (isWordChar(cur.ch) || isChip(cur.ch)) {
      break;
    }
    i = cur.nextIndex;
  }
  if (i < len) {
    const cur = nextCodePoint(value, i);
    if (isChip(cur.ch)) {
      return cur.nextIndex;
    }
    while (i < len) {
      const c = nextCodePoint(value, i);
      if (!isWordChar(c.ch)) {
        break;
      }
      i = c.nextIndex;
    }
  }
  return i;
}

/** Delete the active selection, or the grapheme/chip before `cursor` on Backspace. */
function deleteSelectionOrBackward(state: InputState): InputState {
  const sel = getSelectionRange(state);
  if (sel) {
    return replaceRange(state, sel.start, sel.end);
  }
  if (state.cursor <= 0) {
    return state;
  }
  return replaceRange(state, prevGraphemeBoundary(state.value, state.cursor), state.cursor);
}

/** Delete the active selection, or the grapheme/chip at `cursor` on Forward Delete. */
function deleteSelectionOrForward(state: InputState): InputState {
  const sel = getSelectionRange(state);
  if (sel) {
    return replaceRange(state, sel.start, sel.end);
  }
  if (state.cursor >= state.value.length) {
    return state;
  }
  return replaceRange(state, state.cursor, nextGraphemeBoundary(state.value, state.cursor));
}

/** An edit's result; `killed` is the text a kill removed, for `Ctrl+Y` to yank. */
export type EditResult = InputState & { killed?: string };

/** Remove `[from, to)` and report it as killed. */
function kill(state: InputState, from: number, to: number): EditResult {
  return { ...replaceRange(state, from, to), killed: unfoldPastes(state.value.slice(from, to), state.pastes) };
}

/** Kill the active selection, or `[from, to)` without one. */
function killSelectionOr(state: InputState, from: number, to: number): EditResult {
  const sel = getSelectionRange(state);
  return sel ? kill(state, sel.start, sel.end) : kill(state, from, to);
}

/** Kill from the start of the current line up to `cursor` (`Ctrl+U`). */
function killToLineStart(state: InputState): EditResult {
  return kill(state, lineStart(state.value, state.cursor), state.cursor);
}

/** Kill from `cursor` to the end of the current line (`Ctrl+K`). */
function killToLineEnd(state: InputState): EditResult {
  return kill(state, state.cursor, lineEnd(state.value, state.cursor));
}

/** Kill the active selection or the previous word (`Ctrl+W` / `Alt+Backspace`). */
function deleteWordBackward(state: InputState): EditResult {
  return killSelectionOr(state, prevWordBoundary(state.value, state.cursor), state.cursor);
}

/** Kill the active selection or the next word (`Alt+D`). */
function deleteWordForward(state: InputState): EditResult {
  return killSelectionOr(state, state.cursor, nextWordBoundary(state.value, state.cursor));
}

/** Move `cursor` to `nextCursor`, extending or clearing the selection anchor. */
export function moveCursor(
  state: InputState,
  nextCursor: number,
  extendSelection: boolean,
): InputState {
  const clamped = clampCursor(state.value, nextCursor);
  if (extendSelection) {
    const anchor = state.selectionAnchor ?? state.cursor;
    return {
      ...state,
      cursor: clamped,
      selectionAnchor: anchor === clamped ? null : anchor,
    };
  }
  return {
    ...state,
    cursor: clamped,
    selectionAnchor: null,
  };
}

interface EditingKey {
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  backspace?: boolean;
  delete?: boolean;
}

const CTRL_SHIFT_C_SEQ_RE = /^(?:\u001b)?(?:\[(?:67|99);6u|\[27;6;(?:67|99)~)$/;

/** Match Ctrl+Shift+C across Ink Kitty CSI-u and xterm modifyOtherKeys sequences. */
export function isCtrlShiftC(input: string, key: EditingKey): boolean {
  return (
    Boolean(key.ctrl && key.shift && !key.meta && input.toLowerCase() === "c") ||
    CTRL_SHIFT_C_SEQ_RE.test(input)
  );
}

/**
 * Apply single-line / word-jump / readline / horizontal selection shortcuts.
 * Returns `null` when the key is not an editing navigation shortcut (including plain Left
 * on an empty input with no selection, which opens the Agents switcher).
 */
export function handleEditingKey(
  state: InputState,
  input: string,
  key: EditingKey,
): EditResult | null {
  if (key.leftArrow) {
    if (key.ctrl || key.meta) {
      return moveCursor(state, prevWordBoundary(state.value, state.cursor), Boolean(key.shift));
    }
    const sel = !key.shift ? getSelectionRange(state) : null;
    if (sel) {
      return { ...state, cursor: sel.start, selectionAnchor: null };
    }
    if (!key.shift && !key.meta && state.value.length === 0) {
      return null;
    }
    return moveCursor(state, prevGraphemeBoundary(state.value, state.cursor), Boolean(key.shift));
  }

  if (key.rightArrow) {
    if (key.ctrl || key.meta) {
      return moveCursor(state, nextWordBoundary(state.value, state.cursor), Boolean(key.shift));
    }
    const sel = !key.shift ? getSelectionRange(state) : null;
    if (sel) {
      return { ...state, cursor: sel.end, selectionAnchor: null };
    }
    return moveCursor(state, nextGraphemeBoundary(state.value, state.cursor), Boolean(key.shift));
  }

  if (key.backspace) {
    return key.meta || key.ctrl ? deleteWordBackward(state) : deleteSelectionOrBackward(state);
  }

  if (key.delete) {
    return deleteSelectionOrForward(state);
  }

  if (key.ctrl && !key.shift && !key.meta) {
    switch (input) {
      case "a":
        return moveCursor(state, lineStart(state.value, state.cursor), false);
      case "e":
        return moveCursor(state, lineEnd(state.value, state.cursor), false);
      case "u":
        return killToLineStart(state);
      case "k":
        return killToLineEnd(state);
      case "w":
        return deleteWordBackward(state);
      case "b":
        return handleEditingKey(state, "", { leftArrow: true }) ?? state;
      case "f":
        return handleEditingKey(state, "", { rightArrow: true });
      case "d":
        return state.value.length > 0 ? deleteSelectionOrForward(state) : null;
      default:
        return null;
    }
  }

  if (key.meta && !key.ctrl && !key.shift) {
    if (input === "b") {
      return moveCursor(state, prevWordBoundary(state.value, state.cursor), false);
    }
    if (input === "f") {
      return moveCursor(state, nextWordBoundary(state.value, state.cursor), false);
    }
    if (input === "d") {
      return deleteWordForward(state);
    }
  }

  return null;
}
