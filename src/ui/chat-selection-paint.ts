import type { DOMElement } from "ink";
import wrapAnsi from "wrap-ansi";
import { stripSelectionAnsi, type ViewportLine } from "./chat-selection-model.js";
import { cellWidth, expandTabsInkCompat, truncateCells } from "./text-layout.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const YOGA_DISPLAY_NONE = 1;
const YOGA_EDGE_LEFT = 0;
const YOGA_EDGE_TOP = 1;
const YOGA_EDGE_RIGHT = 2;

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
        rowMinCols[targetRow] = rightAligned ? Math.min(rowMinCols[targetRow]!, Math.max(clip.x1, x + padLeft)) : 0;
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
    rightAligned || node.style?.justifyContent === "flex-end" || node.style?.alignItems === "flex-end";
  const childOffsetX = x - normalizeOffset(node.style?.contentOffsetX);
  const childOffsetY = y - normalizeOffset(node.style?.contentOffsetY);
  for (const child of node.childNodes) {
    if (child.nodeName !== "#text") {
      paintNodeToGrid(child, childOffsetX, childOffsetY, nextClip, grid, rowMinCols, rowJoins, nextRightAligned);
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

  const grid: string[][] = Array.from({ length: rowCount }, () => Array.from({ length: width }, () => " "));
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
