export interface VisualRow {
  start: number;
  end: number;
  visualLen: number;
}

export interface VerticalMoveOptions {
  desiredCol?: number;
  /** Precomputed `computeVisualRows` result for the same value, width and charWidth. */
  rows?: readonly VisualRow[];
  firstLinePrefixCols?: number;
  charWidth?: (ch: string) => number;
}

const defaultCharWidth = (): number => 1;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Grapheme clusters of `value[from, to)` with their absolute start index. */
function* clustersOf(value: string, from: number, to: number): Generator<[number, string]> {
  for (const { index, segment } of graphemes.segment(value.slice(from, to))) {
    yield [from + index, segment];
  }
}

function sanitizePositiveWidth(width: number): number {
  return Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
}

function sanitizePrefixCols(prefixCols: number | undefined): number {
  return prefixCols !== undefined && Number.isFinite(prefixCols)
    ? Math.max(0, Math.floor(prefixCols))
    : 0;
}

function safeCharWidth(ch: string, charWidth: (ch: string) => number): number {
  const w = charWidth(ch);
  return Number.isFinite(w) ? Math.max(0, w) : 1;
}

/**
 * Compute visual rows for `value` wrapped to `innerWidth` columns.
 * Row 0 reserves `firstLinePrefixCols` (e.g. `"> "`), and subsequent rows use `innerWidth`.
 */
export function computeVisualRows(
  value: string,
  innerWidth: number,
  firstLinePrefixCols = 0,
  charWidth: (ch: string) => number = defaultCharWidth,
): VisualRow[] {
  const safeWidth = sanitizePositiveWidth(innerWidth);
  const safePrefix = sanitizePrefixCols(firstLinePrefixCols);
  const rowMaxWidth = (rowIndex: number): number =>
    rowIndex === 0 ? Math.max(1, safeWidth - safePrefix) : safeWidth;

  const rows: VisualRow[] = [];
  let rowStart = 0;
  let col = 0;
  let maxCols = rowMaxWidth(0);

  for (const [i, ch] of clustersOf(value, 0, value.length)) {
    if (ch === "\n") {
      rows.push({ start: rowStart, end: i, visualLen: col });
      rowStart = i + 1;
      col = 0;
      maxCols = rowMaxWidth(rows.length);
      continue;
    }

    const w = safeCharWidth(ch, charWidth);
    if (col > 0 && col + w > maxCols) {
      rows.push({ start: rowStart, end: i, visualLen: col });
      rowStart = i;
      col = 0;
      maxCols = rowMaxWidth(rows.length);
    }
    col += w;
  }

  if (col >= maxCols) {
    // A full last row leaves no cell for the caret after it, so the caret starts a new row.
    rows.push({ start: rowStart, end: value.length, visualLen: col });
    rowStart = value.length;
    col = 0;
  }
  rows.push({ start: rowStart, end: value.length, visualLen: col });
  return rows;
}

export function isSoftWrappedRow(rows: readonly VisualRow[], rowIndex: number): boolean {
  return rowIndex + 1 < rows.length && rows[rowIndex + 1]!.start === rows[rowIndex]!.end;
}

/** Index of the visual row that shows `cursor` (a soft-wrap seam belongs to the next row). */
export function visualRowOf(rows: readonly VisualRow[], cursor: number): number {
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (rows[mid]!.start <= cursor) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

function locateCursor(
  value: string,
  cursor: number,
  rows: readonly VisualRow[],
  charWidth: (ch: string) => number,
): { rowIdx: number; visualCol: number } {
  const clamped = Math.max(0, Math.min(cursor, value.length));
  const rowIdx = visualRowOf(rows, clamped);

  const row = rows[rowIdx]!;
  let visualCol = 0;
  for (const [, ch] of clustersOf(value, row.start, Math.min(clamped, row.end))) {
    visualCol += safeCharWidth(ch, charWidth);
  }
  return { rowIdx, visualCol };
}

function cursorForTargetCol(
  value: string,
  rows: readonly VisualRow[],
  targetRowIdx: number,
  targetCol: number,
  charWidth: (ch: string) => number,
): number {
  const row = rows[targetRowIdx]!;
  const soft = isSoftWrappedRow(rows, targetRowIdx);

  let bestCursor = row.start;
  let bestDist = Math.abs(targetCol - 0);

  let col = 0;
  for (const [i, ch] of clustersOf(value, row.start, row.end)) {
    const dist = Math.abs(targetCol - col);
    if (dist < bestDist) {
      bestDist = dist;
      bestCursor = i;
    }
    col += safeCharWidth(ch, charWidth);
  }

  if (!soft) {
    const endDist = Math.abs(targetCol - col);
    if (endDist < bestDist) {
      bestCursor = row.end;
    }
  }

  return bestCursor;
}

/**
 * Move the cursor vertically by one visual row (`-1` up, `+1` down), preserving `desiredCol`
 * across shorter lines and measuring grapheme clusters and chips via `charWidth`.
 * Returns `null` when already on the first (for `-1`) or last (for `+1`) visual row.
 */
export function moveCursorVerticallyVisual(
  value: string,
  cursor: number,
  direction: -1 | 1,
  innerWidth: number,
  options: VerticalMoveOptions = {},
): { cursor: number; desiredCol: number } | null {
  const charWidth = options.charWidth ?? defaultCharWidth;
  const rows =
    options.rows ?? computeVisualRows(value, innerWidth, options.firstLinePrefixCols ?? 0, charWidth);
  const { rowIdx, visualCol } = locateCursor(value, cursor, rows, charWidth);
  const targetRowIdx = rowIdx + direction;
  if (targetRowIdx < 0 || targetRowIdx >= rows.length) {
    return null;
  }
  const desiredCol = options.desiredCol ?? visualCol;
  const nextCursor = cursorForTargetCol(value, rows, targetRowIdx, desiredCol, charWidth);
  return { cursor: nextCursor, desiredCol };
}

export interface VisualPointHit {
  index: number;
  isPastLineEnd: boolean;
  rowEnd: number;
}

/**
 * Map a 0-based visual `(visualRow, visualCol)` coordinate inside wrapped `value`
 * to a string index hit, preserving atomic multi-cell tokens (e.g. image chips).
 */
export function visualPointToHit(
  value: string,
  visualRow: number,
  visualCol: number,
  innerWidth: number,
  options: { firstLinePrefixCols?: number; charWidth?: (ch: string) => number } = {},
): VisualPointHit {
  const charWidth = options.charWidth ?? defaultCharWidth;
  const rows = computeVisualRows(value, innerWidth, options.firstLinePrefixCols ?? 0, charWidth);
  const clampedRowIdx = Math.max(0, Math.min(rows.length - 1, Math.floor(visualRow)));
  const row = rows[clampedRowIdx]!;
  const targetCol = Math.max(0, Math.floor(visualCol));

  let col = 0;
  for (const [i, ch] of clustersOf(value, row.start, row.end)) {
    const w = safeCharWidth(ch, charWidth);
    if (targetCol < col + w) {
      return { index: i, isPastLineEnd: false, rowEnd: row.end };
    }
    col += w;
  }

  return { index: row.end, isPastLineEnd: true, rowEnd: row.end };
}

function nextClusterIndex(value: string, idx: number, maxEnd: number): number {
  for (const [i, ch] of clustersOf(value, idx, maxEnd)) {
    return i + ch.length;
  }
  return idx;
}

/**
 * Compute `{ cursor, selectionAnchor }` from mouse `anchor` and `current` hits.
 */
export function computeMouseSelection(
  value: string,
  anchor: VisualPointHit,
  current: VisualPointHit,
  isDragging: boolean,
): { cursor: number; selectionAnchor: number | null } {
  if (!isDragging) {
    return { cursor: anchor.index, selectionAnchor: null };
  }

  if (current.index > anchor.index) {
    const end = current.isPastLineEnd
      ? current.index
      : nextClusterIndex(value, current.index, current.rowEnd);
    return end === anchor.index
      ? { cursor: anchor.index, selectionAnchor: null }
      : { selectionAnchor: anchor.index, cursor: end };
  }

  if (current.index < anchor.index) {
    const start = anchor.isPastLineEnd
      ? anchor.index
      : nextClusterIndex(value, anchor.index, anchor.rowEnd);
    return start === current.index
      ? { cursor: current.index, selectionAnchor: null }
      : { selectionAnchor: start, cursor: current.index };
  }

  if (!anchor.isPastLineEnd) {
    const end = nextClusterIndex(value, anchor.index, anchor.rowEnd);
    if (end > anchor.index) {
      return { selectionAnchor: anchor.index, cursor: end };
    }
  }

  return { cursor: anchor.index, selectionAnchor: null };
}
