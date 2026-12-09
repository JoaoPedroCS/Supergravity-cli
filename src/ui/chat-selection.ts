import { useEffect, useRef, useState, type RefObject } from "react";
import type { DOMElement } from "ink";
import { getAbsoluteBoxRect } from "../mascot/Mascot.js";
import { extractSgrMousePointerEvents } from "./terminal.js";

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

export interface UseChatMouseSelectionOptions {
  enabled: boolean;
  stdin: NodeJS.EventEmitter | undefined;
  viewportRef: RefObject<DOMElement | null>;
  getVisibleLines: () => readonly string[];
  onSelectCopy?: (text: string) => void;
}

const ANSI_SGR_RE = /\u001b\[[0-9;]*m/g;
const OSC8_LINK_RE = /\u001b\]8;;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const YOGA_DISPLAY_NONE = 1;
const YOGA_EDGE_LEFT = 0;
const YOGA_EDGE_TOP = 1;
const YOGA_EDGE_RIGHT = 2;

function stripSelectionAnsi(text: string): string {
  return text.replace(OSC8_LINK_RE, "").replace(ANSI_SGR_RE, "");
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

/**
 * Extract plain text across `lines` for a normalized `SelectionRange`, stripping
 * ANSI escapes, trimming trailing whitespace per row, and trimming leading/trailing
 * empty lines.
 */
export function extractSelectedText(
  lines: readonly string[],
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
  for (let row = startRow; row <= endRow; row += 1) {
    const plain = stripSelectionAnsi(lines[row] ?? "");
    let slice: string;
    if (startRow === endRow) {
      const from = Math.max(0, range.startCol);
      slice = range.endCol < from ? "" : plain.slice(from, range.endCol + 1);
    } else if (row === startRow) {
      slice = plain.slice(Math.max(0, range.startCol));
    } else if (row === endRow) {
      slice = range.endCol < 0 ? "" : plain.slice(0, range.endCol + 1);
    } else {
      slice = plain;
    }
    out.push(slice.trimEnd());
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
  lines: readonly string[],
  range: SelectionRange,
): SelectionOverlaySlice[] {
  if (lines.length === 0) {
    return [];
  }
  const startRow = Math.max(0, Math.min(range.startRow, lines.length - 1));
  const endRow = Math.max(0, Math.min(range.endRow, lines.length - 1));
  const slices: SelectionOverlaySlice[] = [];
  for (let row = startRow; row <= endRow; row += 1) {
    const line = stripSelectionAnsi(lines[row] ?? "");
    const startCol = row === startRow ? Math.max(0, range.startCol) : 0;
    const endCol = row === endRow ? Math.min(line.length - 1, range.endCol) : line.length - 1;
    if (endCol < startCol) {
      continue;
    }
    const text = line.slice(startCol, endCol + 1);
    if (text.length > 0) {
      slices.push({ row, col: startCol, text });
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

function wrapPlainLine(line: string, maxWidth: number): string[] {
  if (maxWidth <= 0 || line.length <= maxWidth) {
    return [line];
  }
  const wrapped: string[] = [];
  let rest = line;
  while (rest.length > maxWidth) {
    let breakAt = rest.lastIndexOf(" ", maxWidth);
    if (breakAt <= 0) {
      breakAt = maxWidth;
      wrapped.push(rest.slice(0, breakAt));
      rest = rest.slice(breakAt);
    } else {
      wrapped.push(rest.slice(0, breakAt));
      rest = rest.slice(breakAt + 1);
    }
  }
  wrapped.push(rest);
  return wrapped;
}

function formatTextLines(text: string, maxWidth: number, textWrap?: string): string[] {
  const rawLines = text.split("\n");
  if (maxWidth <= 0) {
    return rawLines;
  }
  if (textWrap?.startsWith("truncate")) {
    return rawLines.map((line) => {
      if (line.length <= maxWidth) return line;
      return maxWidth <= 1 ? line.slice(0, maxWidth) : `${line.slice(0, maxWidth - 1)}…`;
    });
  }
  const out: string[] = [];
  for (const line of rawLines) {
    out.push(...wrapPlainLine(line, maxWidth));
  }
  return out;
}

function paintNodeToGrid(
  node: DOMElement,
  offsetX: number,
  offsetY: number,
  clip: ClipRect,
  grid: string[][],
): void {
  const yoga = node.yogaNode;
  if (!yoga || node.isHidden || yoga.getDisplay() === YOGA_DISPLAY_NONE) {
    return;
  }

  const x = offsetX + Math.round(yoga.getComputedLeft());
  const y = offsetY + Math.round(yoga.getComputedTop());

  if (node.nodeName === "ink-text") {
    const plain = squashPlainText(node);
    if (plain.length === 0) {
      return;
    }
    const padLeft = Math.round(yoga.getComputedPadding(YOGA_EDGE_LEFT) || 0);
    const padTop = Math.round(yoga.getComputedPadding(YOGA_EDGE_TOP) || 0);
    const padRight = Math.round(yoga.getComputedPadding(YOGA_EDGE_RIGHT) || 0);
    const maxWidth = Math.max(1, Math.floor(yoga.getComputedWidth()) - padLeft - padRight);
    const lines = formatTextLines(plain, maxWidth, node.style?.textWrap);

    for (let rowIdx = 0; rowIdx < lines.length; rowIdx += 1) {
      const targetRow = y + padTop + rowIdx;
      if (targetRow < clip.y1 || targetRow >= clip.y2) {
        continue;
      }
      const gridRow = grid[targetRow];
      if (!gridRow) continue;
      const line = lines[rowIdx] ?? "";
      for (let colIdx = 0; colIdx < line.length; colIdx += 1) {
        const targetCol = x + padLeft + colIdx;
        if (targetCol >= clip.x1 && targetCol < clip.x2) {
          gridRow[targetCol] = line[colIdx]!;
        }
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
    x2: overflowH ? Math.min(clip.x2, x + Math.floor(yoga.getComputedWidth())) : clip.x2,
    y1: overflowV ? Math.max(clip.y1, y) : clip.y1,
    y2: overflowV ? Math.min(clip.y2, y + Math.floor(yoga.getComputedHeight())) : clip.y2,
  };
  if (nextClip.x1 >= nextClip.x2 || nextClip.y1 >= nextClip.y2) {
    return;
  }

  const childOffsetX = x - normalizeOffset(node.style?.contentOffsetX);
  const childOffsetY = y - normalizeOffset(node.style?.contentOffsetY);
  for (const child of node.childNodes) {
    if (child.nodeName !== "#text") {
      paintNodeToGrid(child, childOffsetX, childOffsetY, nextClip, grid);
    }
  }
}

/**
 * Extract the visible plain-text rows currently clipped inside `viewportNode`
 * using Ink's laid-out Yoga boxes and `contentOffsetY`.
 */
export function extractVisibleLinesFromViewport(viewportNode: DOMElement | null): string[] {
  const yoga = viewportNode?.yogaNode;
  if (!viewportNode || !yoga) {
    return [];
  }
  const width = Math.floor(yoga.getComputedWidth());
  const height = Math.floor(yoga.getComputedHeight());
  if (width <= 0 || height <= 0) {
    return [];
  }

  const grid: string[][] = Array.from({ length: height }, () =>
    Array.from({ length: width }, () => " "),
  );
  const clip: ClipRect = { x1: 0, x2: width, y1: 0, y2: height };
  const childOffsetX = -normalizeOffset(viewportNode.style?.contentOffsetX);
  const childOffsetY = -normalizeOffset(viewportNode.style?.contentOffsetY);

  for (const child of viewportNode.childNodes) {
    if (child.nodeName !== "#text") {
      paintNodeToGrid(child, childOffsetX, childOffsetY, clip, grid);
    }
  }

  return grid.map((row) => row.join("").trimEnd());
}

interface DragState {
  anchor: SelectionPoint | null;
  current: SelectionPoint | null;
  isDragging: boolean;
}

const IDLE_DRAG: DragState = { anchor: null, current: null, isDragging: false };

/** A bare Escape key press: legacy `\u001b` or its kitty CSI-u form (`\u001b[27u`, modifier 1). */
function isRawEscape(chunk: string): boolean {
  return chunk === "\u001b" || /^\u001b\[27(?:;1(?::1)?)?u$/.test(chunk);
}

/**
 * Track left-button mouse drag selection inside `viewportRef`, returning the
 * active `SelectionRange` while dragging and calling `onSelectCopy(text)` on
 * release when a non-empty drag occurred.
 */
export function useChatMouseSelection({
  enabled,
  stdin,
  viewportRef,
  getVisibleLines,
  onSelectCopy,
}: UseChatMouseSelectionOptions): SelectionRange | null {
  const [selection, setSelection] = useState<SelectionRange | null>(null);
  const dragRef = useRef<DragState>({ ...IDLE_DRAG });
  const latestRef = useRef({ getVisibleLines, onSelectCopy });
  latestRef.current = { getVisibleLines, onSelectCopy };

  useEffect(() => {
    if (!enabled || !stdin) {
      dragRef.current = { ...IDLE_DRAG };
      setSelection(null);
      return undefined;
    }

    const clear = () => {
      dragRef.current = { ...IDLE_DRAG };
      setSelection(null);
    };

    const onData = (raw: Buffer | string) => {
      const chunk = typeof raw === "string" ? raw : raw.toString("utf8");
      if (isRawEscape(chunk)) {
        if (dragRef.current.anchor !== null) {
          clear();
        }
        return;
      }

      const events = extractSgrMousePointerEvents(chunk);
      if (events.length === 0) {
        return;
      }

      const rect = getAbsoluteBoxRect(viewportRef.current);
      const clamp = (rawCol: number, rawRow: number): SelectionPoint => ({
        row: Math.max(0, Math.min((rect?.height ?? 1) - 1, rawRow)),
        col: Math.max(0, Math.min((rect?.width ?? 1) - 1, rawCol)),
      });

      for (const ev of events) {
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
          const point = { row, col };
          dragRef.current = { anchor: point, current: point, isDragging: false };
          setSelection(null);
        } else if (ev.kind === "drag") {
          const state = dragRef.current;
          if (!state.anchor || (ev.button & 3) !== 0 || !rect || rect.width <= 0 || rect.height <= 0) {
            continue;
          }
          const point = clamp(ev.x - 1 - rect.left, ev.y - 1 - rect.top);
          state.current = point;
          if (point.row !== state.anchor.row || point.col !== state.anchor.col) {
            state.isDragging = true;
          }
          if (state.isDragging) {
            setSelection(normalizeSelection(state.anchor, point));
          }
        } else if (ev.kind === "release") {
          const state = dragRef.current;
          if (!state.anchor) {
            continue;
          }
          const endPoint =
            state.isDragging && rect && rect.width > 0 && rect.height > 0
              ? clamp(ev.x - 1 - rect.left, ev.y - 1 - rect.top)
              : (state.current ?? state.anchor);
          const didDrag =
            state.isDragging &&
            (endPoint.row !== state.anchor.row || endPoint.col !== state.anchor.col);
          const range = normalizeSelection(state.anchor, endPoint);
          clear();
          if (didDrag) {
            const text = extractSelectedText(latestRef.current.getVisibleLines(), range);
            if (text.length > 0) {
              latestRef.current.onSelectCopy?.(text);
            }
          }
        }
      }
    };

    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [enabled, stdin, viewportRef]);

  return selection;
}
