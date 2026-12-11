import { useEffect, useRef, useState, type RefObject } from "react";
import type { DOMElement } from "ink";
import wrapAnsi from "wrap-ansi";
import { getAbsoluteBoxRect } from "./layout-rect.js";
import { subscribeSgrMouse } from "./mouse-events.js";
import {
  extractSgrMousePointerEvents,
  extractSgrMouseWheelEventsWithCoords,
} from "./terminal.js";
import { cellWidth, expandTabsInkCompat, truncateCells } from "./text-layout.js";

export interface SelectionPoint {
  row: number;
  col: number;
}

export interface SelectionRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface ViewportLine {
  text: string;
  minCol?: number;
  /** Set when Ink soft-wrapped this row into the next: what joins them when copied. */
  joinNext?: string;
}

export type SelectionLine = string | ViewportLine;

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

const ANSI_SGR_RE = /\u001b\[[0-9;]*m/g;
const OSC8_LINK_RE = /\u001b\]8;;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const YOGA_DISPLAY_NONE = 1;
const YOGA_EDGE_LEFT = 0;
const YOGA_EDGE_TOP = 1;
const YOGA_EDGE_RIGHT = 2;

function stripSelectionAnsi(text: string): string {
  return text.replace(OSC8_LINK_RE, "").replace(ANSI_SGR_RE, "");
}

function sliceLineByCells(
  line: string,
  startCol: number,
  endCol: number,
): { text: string; startCol: number } {
  if (line.length === 0 || endCol < startCol) {
    return { text: "", startCol };
  }
  let col = 0;
  let actualStart = -1;
  let out = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(line)) {
    const w = cellWidth(segment);
    if (w === 0) {
      if (actualStart !== -1 && col <= endCol + 1) {
        out += segment;
      }
      continue;
    }
    const segEnd = col + w - 1;
    if (segEnd >= startCol && col <= endCol) {
      if (actualStart === -1) {
        actualStart = col;
      }
      out += segment;
    }
    col += w;
    if (col > endCol) {
      break;
    }
  }
  return { text: out, startCol: actualStart === -1 ? startCol : actualStart };
}

/**
 * Clip a content-space `SelectionRange` to `[scrollOffset, scrollOffset + viewportHeight)`
 * in viewport-local coordinates, or return `null` if it lies completely outside.
 */
export function clipContentSelectionToViewport(
  range: SelectionRange,
  scrollOffset: number,
  viewportHeight: number,
): SelectionRange | null {
  if (
    viewportHeight <= 0 ||
    range.endRow < scrollOffset ||
    range.startRow >= scrollOffset + viewportHeight
  ) {
    return null;
  }
  return {
    startRow: Math.max(0, range.startRow - scrollOffset),
    startCol: range.startRow < scrollOffset ? 0 : range.startCol,
    endRow: Math.min(viewportHeight - 1, range.endRow - scrollOffset),
    endCol:
      range.endRow >= scrollOffset + viewportHeight
        ? Number.POSITIVE_INFINITY
        : range.endCol,
  };
}

/**
 * Order two viewport-local selection endpoints into a canonical top-left to
 * bottom-right `SelectionRange`.
 */
export function normalizeSelection(a: SelectionPoint, b: SelectionPoint): SelectionRange {
  if (a.row < b.row || (a.row === b.row && a.col <= b.col)) {
    return { startRow: a.row, startCol: a.col, endRow: b.row, endCol: b.col };
  }
  return { startRow: b.row, startCol: b.col, endRow: a.row, endCol: a.col };
}

function resolveSelectionLine(entry: SelectionLine | undefined): { text: string; minCol: number } {
  if (typeof entry === "string" || entry === undefined) {
    return { text: stripSelectionAnsi(entry ?? ""), minCol: 0 };
  }
  return {
    text: stripSelectionAnsi(entry.text),
    minCol: Math.max(0, entry.minCol ?? 0),
  };
}

/**
 * Extract plain text across `lines` for a normalized `SelectionRange`, stripping
 * ANSI escapes, trimming trailing whitespace per row, and trimming leading/trailing
 * empty lines.
 */
export function extractSelectedText(
  lines: readonly SelectionLine[],
  range: SelectionRange,
): string {
  if (lines.length === 0) {
    return "";
  }
  const startRow = Math.max(0, Math.min(range.startRow, lines.length - 1));
  const endRow = Math.max(0, Math.min(range.endRow, lines.length - 1));
  if (endRow < startRow) {
    return "";
  }

  const out: string[] = [];
  let join: string | undefined;
  for (let row = startRow; row <= endRow; row += 1) {
    const line = lines[row];
    const { text: plain, minCol } = resolveSelectionLine(line);
    let slice: string;
    if (startRow === endRow) {
      const from = Math.max(minCol, range.startCol);
      slice =
        range.endCol < from
          ? ""
          : sliceLineByCells(plain, from, range.endCol).text;
    } else if (row === startRow) {
      slice = sliceLineByCells(
        plain,
        Math.max(minCol, range.startCol),
        Number.POSITIVE_INFINITY,
      ).text;
    } else if (row === endRow) {
      slice =
        range.endCol < minCol
          ? ""
          : sliceLineByCells(plain, minCol, range.endCol).text;
    } else {
      slice = sliceLineByCells(plain, minCol, Number.POSITIVE_INFINITY).text;
    }
    if (join === undefined) {
      out.push(slice.trimEnd());
    } else {
      out[out.length - 1] += join + slice.trim();
    }
    join = typeof line === "object" ? line.joinNext : undefined;
  }

  while (out.length > 0 && out[0] === "") {
    out.shift();
  }
  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }
  return out.join("\n");
}

export interface SelectionOverlaySlice {
  row: number;
  col: number;
  text: string;
}

/**
 * Compute per-row plain-text slices to highlight with inverse styling while a
 * selection drag is active.
 */
export function getSelectionOverlaySlices(
  lines: readonly SelectionLine[],
  range: SelectionRange,
): SelectionOverlaySlice[] {
  if (lines.length === 0) {
    return [];
  }
  const startRow = Math.max(0, Math.min(range.startRow, lines.length - 1));
  const endRow = Math.max(0, Math.min(range.endRow, lines.length - 1));
  const slices: SelectionOverlaySlice[] = [];
  for (let row = startRow; row <= endRow; row += 1) {
    const { text: line, minCol } = resolveSelectionLine(lines[row]);
    const lineWidth = cellWidth(line);
    const startCol = Math.max(minCol, row === startRow ? Math.max(0, range.startCol) : 0);
    const endCol = row === endRow ? Math.min(lineWidth - 1, range.endCol) : lineWidth - 1;
    if (endCol < startCol) {
      continue;
    }
    const sliced = sliceLineByCells(line, startCol, endCol);
    if (sliced.text.length > 0) {
      slices.push({ row, col: sliced.startCol, text: sliced.text });
    }
  }
  return slices;
}

interface ClipRect {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

function normalizeOffset(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function squashPlainText(node: DOMElement): string {
  let text = "";
  for (const child of node.childNodes) {
    if (child.nodeName === "#text") {
      text += child.nodeValue;
    } else if (!child.isHidden && (child.nodeName === "ink-text" || child.nodeName === "ink-virtual-text")) {
      text += squashPlainText(child);
    }
  }
  return stripSelectionAnsi(text.replaceAll("\r\n", "\n"));
}

/** Wrap text using the exact same wrap-ansi options as Ink's renderer. */
export function wrapTextInkCompat(text: string, maxWidth: number): string[] {
  return formatTextLines(text, maxWidth);
}

function formatTextLines(source: string, maxWidth: number, textWrap?: string): string[] {
  const text = expandTabsInkCompat(source);
  const rawLines = text.split("\n");
  if (maxWidth <= 0) {
    return rawLines;
  }
  let maxLineWidth = 0;
  for (const line of rawLines) {
    const w = cellWidth(line);
    if (w > maxLineWidth) maxLineWidth = w;
  }
  if (maxLineWidth <= maxWidth) {
    return rawLines;
  }
  if (textWrap?.startsWith("truncate")) {
    return rawLines.map((line) => truncateCells(line, maxWidth));
  }
  if (textWrap === "hard") {
    return wrapAnsi(text, maxWidth, { trim: false, hard: true, wordWrap: false }).split("\n");
  }
  return wrapAnsi(text, maxWidth, { trim: false, hard: true }).split("\n");
}

/**
 * For each wrapped row of `source` that Ink soft-wrapped into the next row, the whitespace
 * that rejoins them ("" inside a long word). Rows that end a source line, and rows that
 * cannot be traced back to `source`, get undefined.
 */
function softWrapJoins(source: string, rows: readonly string[]): ViewportLine["joinNext"][] {
  const joins: ViewportLine["joinNext"][] = [];
  let pos = 0;
  let content = rows[0]?.trim() ?? "";
  for (let i = 0; i < rows.length - 1; i += 1) {
    const start = source.indexOf(content, pos);
    if (start === -1) break;
    pos = start + content.length;
    const next = rows[i + 1]!.trim();
    const nextStart = source.indexOf(next, pos);
    if (nextStart === -1) break;
    const gap = source.slice(pos, nextStart);
    if (/^[ \t]*$/.test(gap)) joins[i] = gap;
    content = next;
  }
  return joins;
}

function paintNodeToGrid(
  node: DOMElement,
  offsetX: number,
  offsetY: number,
  clip: ClipRect,
  grid: string[][],
  rowMinCols: number[],
  rowJoins: ViewportLine["joinNext"][],
  rightAligned: boolean,
): void {
  const yoga = node.yogaNode;
  if (!yoga || node.isHidden || yoga.getDisplay() === YOGA_DISPLAY_NONE) {
    return;
  }

  const x = offsetX + Math.round(yoga.getComputedLeft());
  const y = offsetY + Math.round(yoga.getComputedTop());
  const boxWidth = Math.floor(yoga.getComputedWidth());
  const boxHeight = Math.floor(yoga.getComputedHeight());

  if (
    boxWidth <= 0 ||
    boxHeight <= 0 ||
    y + boxHeight <= clip.y1 ||
    y >= clip.y2 ||
    x + boxWidth <= clip.x1 ||
    x >= clip.x2
  ) {
    return;
  }

  if (node.nodeName === "ink-text") {
    const plain = expandTabsInkCompat(squashPlainText(node));
    if (plain.length === 0) {
      return;
    }
    const padLeft = Math.round(yoga.getComputedPadding(YOGA_EDGE_LEFT) || 0);
    const padTop = Math.round(yoga.getComputedPadding(YOGA_EDGE_TOP) || 0);
    const padRight = Math.round(yoga.getComputedPadding(YOGA_EDGE_RIGHT) || 0);
    const maxWidth = Math.max(1, boxWidth - padLeft - padRight);
    const lines = formatTextLines(plain, maxWidth, node.style?.textWrap);
    const joins = softWrapJoins(plain, lines);

    for (let rowIdx = 0; rowIdx < lines.length; rowIdx += 1) {
      const targetRow = y + padTop + rowIdx;
      if (targetRow < clip.y1 || targetRow >= clip.y2) {
        continue;
      }
      const gridRow = grid[targetRow];
      if (!gridRow) continue;
      rowJoins[targetRow] = joins[rowIdx];
      const line = lines[rowIdx] ?? "";
      if (line.length > 0) {
        rowMinCols[targetRow] = rightAligned
          ? Math.min(rowMinCols[targetRow]!, Math.max(clip.x1, x + padLeft))
          : 0;
      }
      let col = x + padLeft;
      let lastWrittenCol = -1;
      for (const { segment } of GRAPHEME_SEGMENTER.segment(line)) {
        const w = cellWidth(segment);
        if (w === 0) {
          if (lastWrittenCol >= clip.x1 && lastWrittenCol < clip.x2) {
            gridRow[lastWrittenCol] = (gridRow[lastWrittenCol] ?? "") + segment;
          }
          continue;
        }
        if (col >= clip.x1 && col < clip.x2) {
          gridRow[col] = segment;
          lastWrittenCol = col;
        }
        for (let k = 1; k < w; k += 1) {
          const contCol = col + k;
          if (contCol >= clip.x1 && contCol < clip.x2) {
            gridRow[contCol] = "";
          }
        }
        col += w;
      }
    }
    return;
  }

  if (node.nodeName !== "ink-box" && node.nodeName !== "ink-root") {
    return;
  }

  const overflowH = (node.style?.overflowX ?? node.style?.overflow) === "hidden";
  const overflowV = (node.style?.overflowY ?? node.style?.overflow) === "hidden";
  const nextClip: ClipRect = {
    x1: overflowH ? Math.max(clip.x1, x) : clip.x1,
    x2: overflowH ? Math.min(clip.x2, x + boxWidth) : clip.x2,
    y1: overflowV ? Math.max(clip.y1, y) : clip.y1,
    y2: overflowV ? Math.min(clip.y2, y + boxHeight) : clip.y2,
  };
  if (nextClip.x1 >= nextClip.x2 || nextClip.y1 >= nextClip.y2) {
    return;
  }

  const nextRightAligned =
    rightAligned ||
    node.style?.justifyContent === "flex-end" ||
    node.style?.alignItems === "flex-end";
  const childOffsetX = x - normalizeOffset(node.style?.contentOffsetX);
  const childOffsetY = y - normalizeOffset(node.style?.contentOffsetY);
  for (const child of node.childNodes) {
    if (child.nodeName !== "#text") {
      paintNodeToGrid(
        child,
        childOffsetX,
        childOffsetY,
        nextClip,
        grid,
        rowMinCols,
        rowJoins,
        nextRightAligned,
      );
    }
  }
}

function paintViewportSlice(
  viewportNode: DOMElement | null,
  startContentRow: number,
  rowCount: number,
): ViewportLine[] {
  const yoga = viewportNode?.yogaNode;
  if (!viewportNode || !yoga || rowCount <= 0) {
    return [];
  }
  const width = Math.floor(yoga.getComputedWidth());
  if (width <= 0) {
    return [];
  }

  const grid: string[][] = Array.from({ length: rowCount }, () =>
    Array.from({ length: width }, () => " "),
  );
  const rowMinCols = Array.from({ length: rowCount }, () => Number.POSITIVE_INFINITY);
  const clip: ClipRect = { x1: 0, x2: width, y1: 0, y2: rowCount };
  const childOffsetX = -normalizeOffset(viewportNode.style?.contentOffsetX);
  const childOffsetY = -startContentRow;

  const rowJoins: ViewportLine["joinNext"][] = [];
  for (const child of viewportNode.childNodes) {
    if (child.nodeName !== "#text") {
      paintNodeToGrid(child, childOffsetX, childOffsetY, clip, grid, rowMinCols, rowJoins, false);
    }
  }

  return grid.map((row, idx) => {
    const line: ViewportLine = { text: row.join("").trimEnd() };
    const minCol = rowMinCols[idx]!;
    if (Number.isFinite(minCol) && minCol > 0) line.minCol = minCol;
    if (rowJoins[idx] !== undefined) line.joinNext = rowJoins[idx];
    return line;
  });
}

/**
 * Extract the visible viewport rows with per-row `minCol` bounds for
 * right-aligned subtrees.
 */
export function extractVisibleRowsFromViewport(viewportNode: DOMElement | null): ViewportLine[] {
  const yoga = viewportNode?.yogaNode;
  if (!viewportNode || !yoga) {
    return [];
  }
  const height = Math.floor(yoga.getComputedHeight());
  const startContentRow = normalizeOffset(viewportNode.style?.contentOffsetY);
  return paintViewportSlice(viewportNode, startContentRow, height);
}

/**
 * Extract the visible plain-text rows currently clipped inside `viewportNode`
 * using Ink's laid-out Yoga boxes and `contentOffsetY`.
 */
export function extractVisibleLinesFromViewport(viewportNode: DOMElement | null): string[] {
  return extractVisibleRowsFromViewport(viewportNode).map((row) => row.text);
}

/**
 * Extract mounted rows with `minCol` metadata for an arbitrary inclusive
 * content-row range `[startRow, endRow]` inside `viewportNode`.
 */
export function extractContentRowsFromViewport(
  viewportNode: DOMElement | null,
  startRow: number,
  endRow: number,
): Map<number, ViewportLine> {
  const clampedStart = Math.max(0, startRow);
  const rowCount = endRow - clampedStart + 1;
  const rows = paintViewportSlice(viewportNode, clampedStart, rowCount);
  const out = new Map<number, ViewportLine>();
  for (let i = 0; i < rows.length; i += 1) {
    out.set(clampedStart + i, rows[i]!);
  }
  return out;
}

/**
 * Extract mounted plain-text rows for an arbitrary inclusive content-row range
 * `[startRow, endRow]` inside `viewportNode`.
 */
export function extractContentLinesFromViewport(
  viewportNode: DOMElement | null,
  startRow: number,
  endRow: number,
): Map<number, string> {
  const out = new Map<number, string>();
  for (const [row, entry] of extractContentRowsFromViewport(viewportNode, startRow, endRow)) {
    out.set(row, entry.text);
  }
  return out;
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

function selectionRangeEqual(
  a: SelectionRange | null,
  b: SelectionRange | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.startRow === b.startRow &&
    a.startCol === b.startCol &&
    a.endRow === b.endRow &&
    a.endCol === b.endCol
  );
}

function selectionLineEqual(
  a: SelectionLine | undefined,
  b: SelectionLine | undefined,
): boolean {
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
  const setResult = (
    update: (prev: ChatMouseSelectionResult) => ChatMouseSelectionResult,
  ): void => {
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

      const readOffset = (): number =>
        latestRef.current.getScrollOffset?.() ?? scrollOffsetRef.current;

      if (wheelEvents.length > 0 && dragRef.current.anchor !== null) {
        const state = dragRef.current;
        if (rect && rect.width > 0 && rect.height > 0) {
          const lastWheel = wheelEvents[wheelEvents.length - 1]!;
          state.pointerViewport = clamp(
            lastWheel.x - 1 - rect.left,
            lastWheel.y - 1 - rect.top,
          );
        }
        if (state.pointerViewport) {
          const postWheelOffset = readOffset();
          const nextCurrent: SelectionPoint = {
            row: postWheelOffset + state.pointerViewport.row,
            col: state.pointerViewport.col,
          };
          state.current = nextCurrent;
          if (
            nextCurrent.row !== state.anchor!.row ||
            nextCurrent.col !== state.anchor!.col
          ) {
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
          const didDrag =
            state.isDragging &&
            (endPoint.row !== state.anchor.row || endPoint.col !== state.anchor.col);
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
              const fallback = latestRef.current.getFallbackContentRows?.(
                contentRange.startRow,
                contentRange.endRow,
              );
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
