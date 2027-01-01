import type { Key } from "ink";
import { useCallback, useRef } from "react";
import {
  EMPTY_STATE,
  handleEditingKey,
  insertAt,
  nextGraphemeBoundary,
  prevGraphemeBoundary,
  sanitizeInput,
  type InputState,
} from "./prompt-editing.js";
import { extractPrintableInput, isSgrMouseSequence } from "./terminal.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export interface SingleLineState {
  value: string;
  cursor: number;
}

export interface SingleLineCursorParts {
  before: string;
  atCursor: string;
  after: string;
  atEnd: boolean;
}

export interface SingleLineInputOptions {
  initialValue?: string;
  allowArrows?: boolean;
  allowHomeEnd?: boolean;
  allowLeadingSpace?: boolean;
  sanitize?: (raw: string) => string;
  onChange?: (nextValue: string) => void;
}

export interface SingleLineInput {
  value: string;
  cursor: number;
  parts: SingleLineCursorParts;
  read(): SingleLineState;
  readValue(): string;
  setValue(next: string, cursor?: number): void;
  clear(): void;
  insertText(raw: string): boolean;
  handleKey(input: string, key: Key): boolean;
}

const INLINE_SGR_MOUSE_RE = /\[<\d+;\d+;\d+[Mm]/g;

export function sanitizeSingleLineText(raw: string): string {
  if (!raw || isSgrMouseSequence(raw)) {
    return "";
  }
  const firstLine = raw.replace(/\r\n?/g, "\n").split("\n")[0] ?? "";
  return sanitizeInput(extractPrintableInput(firstLine).replace(INLINE_SGR_MOUSE_RE, ""));
}

function clampCursorToGrapheme(value: string, cursor: number): number {
  const clamped = Math.max(0, Math.min(cursor, value.length));
  if (clamped === 0 || clamped === value.length) {
    return clamped;
  }
  const boundary = prevGraphemeBoundary(value, clamped + 1);
  return boundary <= clamped ? boundary : prevGraphemeBoundary(value, clamped);
}

export function splitSingleLineCursor(value: string, cursor: number): SingleLineCursorParts {
  const pos = clampCursorToGrapheme(value, cursor);
  if (pos >= value.length) {
    return { before: value, atCursor: " ", after: "", atEnd: true };
  }
  const end = nextGraphemeBoundary(value, pos);
  return {
    before: value.slice(0, pos),
    atCursor: value.slice(pos, end),
    after: value.slice(end),
    atEnd: false,
  };
}

function toInputState(state: SingleLineState): InputState {
  return { ...EMPTY_STATE, value: state.value, cursor: state.cursor };
}

export function useSingleLineInput(options: SingleLineInputOptions = {}): SingleLineInput {
  const { initialValue = "" } = options;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [state, read, setState] = useChunkSafeState<SingleLineState>(() => ({
    value: initialValue,
    cursor: initialValue.length,
  }));

  const readValue = useCallback((): string => read().value, [read]);

  const setValue = useCallback(
    (next: string, cursor?: number): void => {
      const prev = read();
      const nextCursor = cursor === undefined ? next.length : clampCursorToGrapheme(next, cursor);
      setState({ value: next, cursor: nextCursor });
      if (next !== prev.value) {
        optionsRef.current.onChange?.(next);
      }
    },
    [read, setState],
  );

  const clear = useCallback((): void => {
    const prev = read();
    if (prev.value.length === 0 && prev.cursor === 0) {
      return;
    }
    setState({ value: "", cursor: 0 });
    if (prev.value.length > 0) {
      optionsRef.current.onChange?.("");
    }
  }, [read, setState]);

  const insertText = useCallback(
    (raw: string): boolean => {
      const opts = optionsRef.current;
      const clean = (opts.sanitize ?? sanitizeSingleLineText)(raw);
      if (clean.length === 0) {
        return false;
      }
      const current = read();
      if (opts.allowLeadingSpace === false && current.value.length === 0 && clean.trim().length === 0) {
        return false;
      }
      const next = insertAt(toInputState(current), clean);
      setState({ value: next.value, cursor: next.cursor });
      if (next.value !== current.value) {
        opts.onChange?.(next.value);
      }
      return true;
    },
    [read, setState],
  );

  const handleKey = useCallback(
    (input: string, key: Key): boolean => {
      const opts = optionsRef.current;
      const allowArrows = opts.allowArrows ?? true;
      const allowHomeEnd = opts.allowHomeEnd ?? false;
      const current = read();

      if (key.home && allowHomeEnd && !key.ctrl && !key.meta) {
        setState({ value: current.value, cursor: 0 });
        return true;
      }
      if (key.end && allowHomeEnd && !key.ctrl && !key.meta) {
        setState({ value: current.value, cursor: current.value.length });
        return true;
      }
      if (!allowArrows && (key.leftArrow || key.rightArrow)) {
        return false;
      }
      if (allowArrows && key.leftArrow && !key.ctrl && !key.meta && current.value.length === 0) {
        return true;
      }

      const editingKey = key.leftArrow || key.rightArrow ? { ...key, shift: false } : key;
      const edited = handleEditingKey(toInputState(current), input, editingKey);
      if (edited !== null) {
        setState({ value: edited.value, cursor: edited.cursor });
        if (edited.value !== current.value) {
          opts.onChange?.(edited.value);
        }
        return true;
      }

      if (
        key.ctrl ||
        key.meta ||
        key.tab ||
        key.return ||
        key.escape ||
        key.upArrow ||
        key.downArrow ||
        key.pageUp ||
        key.pageDown ||
        key.home ||
        key.end ||
        !input ||
        input.startsWith("\u001b") ||
        isSgrMouseSequence(input)
      ) {
        return false;
      }

      return insertText(input);
    },
    [read, setState, insertText],
  );

  return {
    value: state.value,
    cursor: state.cursor,
    parts: splitSingleLineCursor(state.value, state.cursor),
    read,
    readValue,
    setValue,
    clear,
    insertText,
    handleKey,
  };
}
