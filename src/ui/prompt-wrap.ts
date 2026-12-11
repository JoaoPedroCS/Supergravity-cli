export interface VisualRow {
  start: number;
  end: number;
  visualLen: number;
}

export interface VerticalMoveOptions {
  desiredCol?: number;
  firstLinePrefixCols?: number;
  charWidth?: (ch: string) => number;
}

const defaultCharWidth = (): number => 1;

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

  let i = 0;
  while (i < value.length) {
    const cp = value.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const len = ch.length;

    if (ch === "\n") {
      rows.push({ start: rowStart, end: i, visualLen: col });
      rowStart = i + len;
      col = 0;
      maxCols = rowMaxWidth(rows.length);
      i += len;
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
    i += len;
  }

  rows.push({ start: rowStart, end: value.length, visualLen: col });
  return rows;
}

function isSoftWrappedRow(rows: readonly VisualRow[], rowIndex: number): boolean {
  return rowIndex + 1 < rows.length && rows[rowIndex + 1]!.start === rows[rowIndex]!.end;
}

function locateCursor(
  value: string,
  cursor: number,
  rows: readonly VisualRow[],
  charWidth: (ch: string) => number,
): { rowIdx: number; visualCol: number } {
  const clamped = Math.max(0, Math.min(cursor, value.length));
  let rowIdx = rows.length - 1;
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r]!;
    const soft = isSoftWrappedRow(rows, r);
    if (soft ? clamped >= row.start && clamped < row.end : clamped >= row.start && clamped <= row.end) {
      rowIdx = r;
      break;
    }
  }

  const row = rows[rowIdx]!;
  let visualCol = 0;
  let i = row.start;
  while (i < clamped && i < row.end) {
    const ch = String.fromCodePoint(value.codePointAt(i)!);
    visualCol += safeCharWidth(ch, charWidth);
    i += ch.length;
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
  let i = row.start;
  while (i < row.end) {
    const dist = Math.abs(targetCol - col);
    if (dist < bestDist) {
      bestDist = dist;
      bestCursor = i;
    }
    const ch = String.fromCodePoint(value.codePointAt(i)!);
    col += safeCharWidth(ch, charWidth);
    i += ch.length;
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
 * across shorter lines and measuring codepoints/chips via `charWidth`.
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
  const rows = computeVisualRows(value, innerWidth, options.firstLinePrefixCols ?? 0, charWidth);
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
  let i = row.start;
  while (i < row.end) {
    const ch = String.fromCodePoint(value.codePointAt(i)!);
    const w = safeCharWidth(ch, charWidth);
    if (targetCol < col + w) {
      return { index: i, isPastLineEnd: false, rowEnd: row.end };
    }
    col += w;
    i += ch.length;
  }

  return { index: row.end, isPastLineEnd: true, rowEnd: row.end };
}

function nextCodepointIndex(value: string, idx: number, maxEnd: number): number {
  if (idx >= maxEnd) {
    return idx;
  }
  const cp = value.codePointAt(idx);
  return cp === undefined ? idx : Math.min(maxEnd, idx + String.fromCodePoint(cp).length);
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
      : nextCodepointIndex(value, current.index, current.rowEnd);
    return end === anchor.index
      ? { cursor: anchor.index, selectionAnchor: null }
      : { selectionAnchor: anchor.index, cursor: end };
  }

  if (current.index < anchor.index) {
    const start = anchor.isPastLineEnd
      ? anchor.index
      : nextCodepointIndex(value, anchor.index, anchor.rowEnd);
    return start === current.index
      ? { cursor: current.index, selectionAnchor: null }
      : { selectionAnchor: start, cursor: current.index };
  }

  if (!anchor.isPastLineEnd) {
    const end = nextCodepointIndex(value, anchor.index, anchor.rowEnd);
    if (end > anchor.index) {
      return { selectionAnchor: anchor.index, cursor: end };
    }
  }

  return { cursor: anchor.index, selectionAnchor: null };
}

export interface PromptViewport {
  rows: VisualRow[];
  cursorRow: number;
  startRow: number;
  endRow: number;
  hiddenAbove: number;
  hiddenBelow: number;
}

export interface VisualRowSegments {
  before: string;
  highlighted: string | null;
  after: string;
}

/** Maximum visible text rows inside the prompt box (~1/3 of terminal height minus borders). */
export function maxPromptTextRows(terminalRows: number): number {
  const safeRows = Number.isFinite(terminalRows) ? Math.max(1, Math.floor(terminalRows)) : 24;
  return Math.max(3, Math.floor(safeRows / 3) - 2);
}

/**
 * Compute a windowed slice of wrapped visual rows that fits inside `maxVisibleRows`
 * (including any `▲ N more` / `▼ N more` overflow indicators) and always keeps
 * the cursor's visual row in view.
 */
export function computePromptViewport(
  value: string,
  cursor: number,
  innerWidth: number,
  maxVisibleRows: number,
  prevStartRow = 0,
  charWidth: (ch: string) => number = defaultCharWidth,
): PromptViewport {
  const rows = computeVisualRows(value, innerWidth, 0, charWidth);
  const { rowIdx: cursorRow } = locateCursor(value, cursor, rows, charWidth);
  const cap = Math.max(3, Math.floor(maxVisibleRows));

  if (rows.length <= cap) {
    return {
      rows,
      cursorRow,
      startRow: 0,
      endRow: rows.length,
      hiddenAbove: 0,
      hiddenBelow: 0,
    };
  }

  const endForStart = (s: number): number => {
    if (s <= 0) {
      return Math.min(rows.length, cap - 1);
    }
    if (rows.length - s <= cap - 1) {
      return rows.length;
    }
    return s + Math.max(1, cap - 2);
  };

  let start = Math.max(0, Math.min(Math.floor(prevStartRow), rows.length - 1));
  if (cursorRow < start) {
    start = cursorRow;
  }

  let end = endForStart(start);
  if (cursorRow >= end) {
    if (cursorRow >= rows.length - 2) {
      start = Math.max(0, rows.length - (cap - 1));
    } else {
      const middleCap = Math.max(1, cap - 2);
      start = Math.max(0, cursorRow - middleCap + 1);
    }
  }

  if (start > 0 && rows.length - start < cap - 1) {
    start = Math.max(0, rows.length - (cap - 1));
  }
  if (start === 1 && cursorRow < cap - 1) {
    start = 0;
  }

  end = endForStart(start);
  return {
    rows,
    cursorRow,
    startRow: start,
    endRow: end,
    hiddenAbove: start,
    hiddenBelow: rows.length - end,
  };
}

/** Split a visual row into before / highlighted (cursor or selection) / after slices. */
export function sliceVisualRowSegments(
  value: string,
  row: VisualRow,
  rowIdx: number,
  cursorRow: number,
  cursor: number,
  selection: { start: number; end: number } | null,
): VisualRowSegments {
  if (selection) {
    const selStart = Math.max(row.start, selection.start);
    const selEnd = Math.min(row.end, selection.end);
    if (selStart < selEnd) {
      return {
        before: value.slice(row.start, selStart),
        highlighted: value.slice(selStart, selEnd),
        after: value.slice(selEnd, row.end),
      };
    }
    return { before: value.slice(row.start, row.end), highlighted: null, after: "" };
  }

  if (rowIdx === cursorRow) {
    const clamped = Math.max(row.start, Math.min(cursor, row.end));
    const before = value.slice(row.start, clamped);
    if (clamped < row.end) {
      const nextIdx = nextCodepointIndex(value, clamped, row.end);
      return {
        before,
        highlighted: value.slice(clamped, nextIdx),
        after: value.slice(nextIdx, row.end),
      };
    }
    return { before, highlighted: " ", after: "" };
  }

  return { before: value.slice(row.start, row.end), highlighted: null, after: "" };
}
