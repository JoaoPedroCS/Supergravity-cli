import { cellWidth } from "./text-layout.js";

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

export interface SelectionOverlaySlice {
  row: number;
  col: number;
  text: string;
}

const ANSI_SGR_RE = /\u001b\[[0-9;]*m/g;
const OSC8_LINK_RE = /\u001b\]8;;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function stripSelectionAnsi(text: string): string {
  return text.replace(OSC8_LINK_RE, "").replace(ANSI_SGR_RE, "");
}

function sliceLineByCells(line: string, startCol: number, endCol: number): { text: string; startCol: number } {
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
  if (viewportHeight <= 0 || range.endRow < scrollOffset || range.startRow >= scrollOffset + viewportHeight) {
    return null;
  }
  return {
    startRow: Math.max(0, range.startRow - scrollOffset),
    startCol: range.startRow < scrollOffset ? 0 : range.startCol,
    endRow: Math.min(viewportHeight - 1, range.endRow - scrollOffset),
    endCol: range.endRow >= scrollOffset + viewportHeight ? Number.POSITIVE_INFINITY : range.endCol,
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

export function resolveSelectionLine(entry: SelectionLine | undefined): { text: string; minCol: number } {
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
export function extractSelectedText(lines: readonly SelectionLine[], range: SelectionRange): string {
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
      slice = range.endCol < from ? "" : sliceLineByCells(plain, from, range.endCol).text;
    } else if (row === startRow) {
      slice = sliceLineByCells(plain, Math.max(minCol, range.startCol), Number.POSITIVE_INFINITY).text;
    } else if (row === endRow) {
      slice = range.endCol < minCol ? "" : sliceLineByCells(plain, minCol, range.endCol).text;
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
