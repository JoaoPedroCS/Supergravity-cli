import { useEffect, useRef, useState, type RefObject } from "react";
import type { DOMElement } from "ink";
import {
  clipContentSelectionToViewport,
  extractSelectedText,
  normalizeSelection,
  resolveSelectionLine,
  type SelectionLine,
  type SelectionPoint,
  type SelectionRange,
} from "./chat-selection-model.js";
import { extractContentRowsFromViewport } from "./chat-selection-paint.js";
import { getAbsoluteBoxRect } from "./layout-rect.js";
import { subscribeSgrMouse } from "./mouse-events.js";
import { extractSgrMousePointerEvents, extractSgrMouseWheelEventsWithCoords } from "./terminal.js";

export interface UseChatMouseSelectionOptions {
  enabled: boolean;
  stdin: NodeJS.EventEmitter | undefined;
  viewportRef: RefObject<DOMElement | null>;
  getVisibleLines: () => readonly SelectionLine[];
  scrollOffset?: number;
  /** Live synchronous getter for the current scroll offset (used during same-chunk wheel + pointer events). */
  getScrollOffset?: () => number;
  /** Optional fallback row extractor for unmounted virtualized entries in `[startRow, endRow]`. */
  getFallbackContentRows?: (startRow: number, endRow: number) => Map<number, SelectionLine>;
  onSelectCopy?: (text: string) => void;
  /** Changing this value invalidates the cached drag-press viewport snapshot. */
  cacheKey?: unknown;
}

export interface ChatMouseSelectionResult {
  selection: SelectionRange | null;
  visibleLines: readonly SelectionLine[];
}

interface DragState {
  anchor: SelectionPoint | null;
  current: SelectionPoint | null;
  pointerViewport: SelectionPoint | null;
  isDragging: boolean;
}

const IDLE_DRAG: DragState = {
  anchor: null,
  current: null,
  pointerViewport: null,
  isDragging: false,
};
const EMPTY_VISIBLE_LINES: readonly SelectionLine[] = [];
const IDLE_RESULT: ChatMouseSelectionResult = {
  selection: null,
  visibleLines: EMPTY_VISIBLE_LINES,
};

/** A bare Escape key press: legacy `\u001b` or its kitty CSI-u form (`\u001b[27u`, modifier 1). */
function isRawEscape(chunk: string): boolean {
  return chunk === "\u001b" || /^\u001b\[27(?:;1(?::1)?)?u$/.test(chunk);
}

function selectionRangeEqual(a: SelectionRange | null, b: SelectionRange | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.startRow === b.startRow && a.startCol === b.startCol && a.endRow === b.endRow && a.endCol === b.endCol;
}

function selectionLineEqual(a: SelectionLine | undefined, b: SelectionLine | undefined): boolean {
  if (a === b) return true;
  if (typeof a === "string" && typeof b === "string") return a === b;
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    return a.text === b.text && (a.minCol ?? 0) === (b.minCol ?? 0);
  }
  return false;
}

function selectedVisibleLinesEqual(
  prevLines: readonly SelectionLine[],
  nextLines: readonly SelectionLine[],
  range: SelectionRange | null,
): boolean {
  if (range === null) return true;
  const start = Math.max(0, range.startRow);
  const end = Math.min(Math.max(prevLines.length, nextLines.length) - 1, range.endRow);
  if (end < start) return true;
  for (let r = start; r <= end; r += 1) {
    if (!selectionLineEqual(prevLines[r], nextLines[r])) {
      return false;
    }
  }
  return true;
}

function reconcileSelectionResult(
  prev: ChatMouseSelectionResult,
  selection: SelectionRange | null,
  visibleLines: readonly SelectionLine[],
): ChatMouseSelectionResult {
  if (
    selectionRangeEqual(prev.selection, selection) &&
    selectedVisibleLinesEqual(prev.visibleLines, visibleLines, selection)
  ) {
    return prev;
  }
  return { selection, visibleLines };
}

/**
 * Track left-button mouse drag selection inside `viewportRef`, returning the
 * active `SelectionRange` and cached `visibleLines` while dragging and calling
 * `onSelectCopy(text)` on release when a non-empty drag occurred.
 */
export function useChatMouseSelection({
  enabled,
  stdin,
  viewportRef,
  getVisibleLines,
  scrollOffset = 0,
  getScrollOffset,
  getFallbackContentRows,
  onSelectCopy,
  cacheKey,
}: UseChatMouseSelectionOptions): ChatMouseSelectionResult {
  const [result, setResultState] = useState<ChatMouseSelectionResult>(IDLE_RESULT);
  // Mirrors the latest result so no-op updates skip setState entirely (a
  // functional updater that returns `prev` can still cost one render).
  const resultRef = useRef(result);
  const setResult = (update: (prev: ChatMouseSelectionResult) => ChatMouseSelectionResult): void => {
    const next = update(resultRef.current);
    if (next === resultRef.current) return;
    resultRef.current = next;
    setResultState(next);
  };
  const dragRef = useRef<DragState>({ ...IDLE_DRAG });
  const visibleLinesRef = useRef<readonly SelectionLine[] | null>(null);
  const visibleLinesOffsetRef = useRef<number>(scrollOffset);
  const contentLinesRef = useRef<Map<number, SelectionLine>>(new Map());
  const scrollOffsetRef = useRef(scrollOffset);
  scrollOffsetRef.current = scrollOffset;
  const latestRef = useRef({
    getVisibleLines,
    onSelectCopy,
    getScrollOffset,
    getFallbackContentRows,
  });
  latestRef.current = {
    getVisibleLines,
    onSelectCopy,
    getScrollOffset,
    getFallbackContentRows,
  };

  useEffect(() => {
    visibleLinesRef.current = null;
    const state = dragRef.current;
    if (state.anchor !== null) {
      const nextLines = latestRef.current.getVisibleLines();
      visibleLinesRef.current = nextLines;
      visibleLinesOffsetRef.current = scrollOffset;
      for (let i = 0; i < nextLines.length; i += 1) {
        const line = nextLines[i]!;
        const row = scrollOffset + i;
        if (resolveSelectionLine(line).text.length > 0 || !contentLinesRef.current.has(row)) {
          contentLinesRef.current.set(row, line);
        }
      }
      if (state.pointerViewport) {
        const nextCurrent: SelectionPoint = {
          row: scrollOffset + state.pointerViewport.row,
          col: state.pointerViewport.col,
        };
        state.current = nextCurrent;
        if (nextCurrent.row !== state.anchor.row || nextCurrent.col !== state.anchor.col) {
          state.isDragging = true;
        }
      }
      if (state.isDragging && state.current) {
        const contentRange = normalizeSelection(state.anchor, state.current);
        const clipped = clipContentSelectionToViewport(contentRange, scrollOffset, nextLines.length);
        setResult((prev) => reconcileSelectionResult(prev, clipped, nextLines));
      }
    }
  }, [cacheKey, scrollOffset]);

  useEffect(() => {
    if (!enabled || !stdin) {
      dragRef.current = { ...IDLE_DRAG };
      visibleLinesRef.current = null;
      contentLinesRef.current.clear();
      setResult((prev) => (prev.selection === null ? prev : IDLE_RESULT));
      return undefined;
    }

    const clear = () => {
      dragRef.current = { ...IDLE_DRAG };
      visibleLinesRef.current = null;
      contentLinesRef.current.clear();
      setResult((prev) => (prev.selection === null ? prev : IDLE_RESULT));
    };

    const onData = (chunk: string) => {
      if (isRawEscape(chunk)) {
        if (dragRef.current.anchor !== null) {
          clear();
        }
        return;
      }

      const wheelEvents = extractSgrMouseWheelEventsWithCoords(chunk);
      const events = extractSgrMousePointerEvents(chunk);
      if (events.length === 0 && wheelEvents.length === 0) {
        return;
      }

      const rect = getAbsoluteBoxRect(viewportRef.current);
      const clamp = (rawCol: number, rawRow: number): SelectionPoint => ({
        row: Math.max(0, Math.min((rect?.height ?? 1) - 1, rawRow)),
        col: Math.max(0, Math.min((rect?.width ?? 1) - 1, rawCol)),
      });
      const recordVisible = (lines: readonly SelectionLine[], offset: number) => {
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]!;
          const row = offset + i;
          if (resolveSelectionLine(line).text.length > 0 || !contentLinesRef.current.has(row)) {
            contentLinesRef.current.set(row, line);
          }
        }
      };

      const readOffset = (): number => latestRef.current.getScrollOffset?.() ?? scrollOffsetRef.current;

      if (wheelEvents.length > 0 && dragRef.current.anchor !== null) {
        const state = dragRef.current;
        if (rect && rect.width > 0 && rect.height > 0) {
          const lastWheel = wheelEvents[wheelEvents.length - 1]!;
          state.pointerViewport = clamp(lastWheel.x - 1 - rect.left, lastWheel.y - 1 - rect.top);
        }
        if (state.pointerViewport) {
          const postWheelOffset = readOffset();
          const nextCurrent: SelectionPoint = {
            row: postWheelOffset + state.pointerViewport.row,
            col: state.pointerViewport.col,
          };
          state.current = nextCurrent;
          if (nextCurrent.row !== state.anchor!.row || nextCurrent.col !== state.anchor!.col) {
            state.isDragging = true;
          }
        }
      }

      for (const ev of events) {
        const currentOffset = readOffset();
        if (ev.kind === "press") {
          if ((ev.button & 3) !== 0 || !rect || rect.width <= 0 || rect.height <= 0) {
            clear();
            continue;
          }
          const col = ev.x - 1 - rect.left;
          const row = ev.y - 1 - rect.top;
          if (col < 0 || col >= rect.width || row < 0 || row >= rect.height) {
            clear();
            continue;
          }
          const vpPoint = { row, col };
          const contentPoint = { row: currentOffset + row, col };
          dragRef.current = {
            anchor: contentPoint,
            current: contentPoint,
            pointerViewport: vpPoint,
            isDragging: false,
          };
          contentLinesRef.current.clear();
          const committedOffset = scrollOffsetRef.current;
          const lines = latestRef.current.getVisibleLines();
          visibleLinesRef.current = lines;
          visibleLinesOffsetRef.current = committedOffset;
          recordVisible(lines, committedOffset);
          setResult((prev) => (prev.selection === null ? prev : IDLE_RESULT));
        } else if (ev.kind === "drag") {
          const state = dragRef.current;
          if (!state.anchor || (ev.button & 3) !== 0 || !rect || rect.width <= 0 || rect.height <= 0) {
            continue;
          }
          const vpPoint = clamp(ev.x - 1 - rect.left, ev.y - 1 - rect.top);
          state.pointerViewport = vpPoint;
          const contentPoint = { row: currentOffset + vpPoint.row, col: vpPoint.col };
          if (state.current && contentPoint.row === state.current.row && contentPoint.col === state.current.col) {
            continue;
          }
          state.current = contentPoint;
          if (contentPoint.row !== state.anchor.row || contentPoint.col !== state.anchor.col) {
            state.isDragging = true;
          }
          if (state.isDragging) {
            let lines = visibleLinesRef.current;
            let linesOffset = visibleLinesOffsetRef.current;
            if (!lines) {
              linesOffset = scrollOffsetRef.current;
              lines = latestRef.current.getVisibleLines();
              visibleLinesRef.current = lines;
              visibleLinesOffsetRef.current = linesOffset;
              recordVisible(lines, linesOffset);
            }
            // Clip against the offset matching `lines` so same-chunk wheel + drag
            // never pairs uncommitted scrollOffset with stale visibleLines.
            const clipped = clipContentSelectionToViewport(
              normalizeSelection(state.anchor, contentPoint),
              linesOffset,
              lines.length,
            );
            setResult((prev) => reconcileSelectionResult(prev, clipped, lines));
          }
        } else if (ev.kind === "release") {
          const state = dragRef.current;
          if (!state.anchor) {
            continue;
          }
          const endPoint =
            state.isDragging && rect && rect.width > 0 && rect.height > 0
              ? (() => {
                  const vpPoint = clamp(ev.x - 1 - rect.left, ev.y - 1 - rect.top);
                  return { row: currentOffset + vpPoint.row, col: vpPoint.col };
                })()
              : (state.current ?? state.anchor);
          const didDrag = state.isDragging && (endPoint.row !== state.anchor.row || endPoint.col !== state.anchor.col);
          const contentRange = normalizeSelection(state.anchor, endPoint);
          const cachedVisible = visibleLinesRef.current;
          const cachedVisibleOffset = visibleLinesOffsetRef.current;
          const cachedContent = new Map(contentLinesRef.current);
          clear();
          if (didDrag) {
            const committedOffset = scrollOffsetRef.current;
            const visible = cachedVisible ?? latestRef.current.getVisibleLines();
            const visibleOffset = cachedVisible ? cachedVisibleOffset : committedOffset;
            for (let i = 0; i < visible.length; i += 1) {
              if (!cachedContent.has(visibleOffset + i)) {
                cachedContent.set(visibleOffset + i, visible[i]!);
              }
            }
            const hasMissingRow = (): boolean => {
              for (let r = contentRange.startRow; r <= contentRange.endRow; r += 1) {
                if (!cachedContent.has(r)) {
                  return true;
                }
              }
              return false;
            };
            if (hasMissingRow()) {
              const fallback = latestRef.current.getFallbackContentRows?.(contentRange.startRow, contentRange.endRow);
              if (fallback) {
                for (const [r, line] of fallback) {
                  if (!cachedContent.has(r)) {
                    cachedContent.set(r, line);
                  }
                }
              }
            }
            if (hasMissingRow()) {
              const filled = extractContentRowsFromViewport(
                viewportRef.current,
                contentRange.startRow,
                contentRange.endRow,
              );
              for (const [r, line] of filled) {
                if (!cachedContent.has(r)) {
                  cachedContent.set(r, line);
                }
              }
            }
            const sliceLines: SelectionLine[] = [];
            for (let r = contentRange.startRow; r <= contentRange.endRow; r += 1) {
              sliceLines.push(cachedContent.get(r) ?? "");
            }
            const localRange: SelectionRange = {
              startRow: 0,
              startCol: contentRange.startCol,
              endRow: contentRange.endRow - contentRange.startRow,
              endCol: contentRange.endCol,
            };
            const text = extractSelectedText(sliceLines, localRange);
            if (text.length > 0) {
              latestRef.current.onSelectCopy?.(text);
            }
          }
        }
      }
    };

    return subscribeSgrMouse(stdin, onData);
  }, [enabled, stdin, viewportRef]);

  return result;
}
