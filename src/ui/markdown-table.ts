import { cellWidth, wrapCells } from "./text-layout.js";

export type TableAlign = "left" | "center" | "right";

export interface ParsedMarkdownTable {
  headers: string[];
  alignments: TableAlign[];
  rows: string[][];
}

export type TableLayoutLine =
  | { kind: "border"; text: string }
  | { kind: "header"; cells: string[] }
  | { kind: "row"; cells: string[] };

export interface TableCardLine {
  header: string;
  value: string;
  isSpacer?: boolean;
}

export type MarkdownTableLayout =
  | {
      mode: "grid";
      colWidths: number[];
      lines: TableLayoutLine[];
      totalRows: number;
    }
  | {
      mode: "cards";
      lines: TableCardLine[];
      totalRows: number;
    };

const SEPARATOR_CELL_RE = /^:?-{1,}:?$/;
const MIN_COL_WIDTH = 4;

/**
 * Split a GFM table row into trimmed cells, ignoring escaped `\|` and pipes inside
 * inline backtick spans (e.g. `` `a | b` ``). Returns `null` if the line has no unescaped pipe.
 */
export function parseTableRowCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) {
    return null;
  }

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  let sawPipe = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      sawPipe = true;
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());

  if (!sawPipe) {
    return null;
  }
  if (trimmed.startsWith("|") && cells.length > 0 && cells[0] === "") {
    cells.shift();
  }
  if (
    trimmed.endsWith("|") &&
    !trimmed.endsWith("\\|") &&
    cells.length > 0 &&
    cells[cells.length - 1] === ""
  ) {
    cells.pop();
  }
  return cells.length >= 2 ? cells : null;
}

/**
 * Parse a GFM separator line (`| :--- | :---: | ---: |`) matching `expectedCols >= 2`.
 */
export function parseTableSeparator(
  line: string,
  expectedCols: number,
): TableAlign[] | null {
  if (expectedCols < 2) {
    return null;
  }
  const cells = parseTableRowCells(line);
  if (!cells || cells.length !== expectedCols) {
    return null;
  }
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!SEPARATOR_CELL_RE.test(cell)) {
      return null;
    }
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (right) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function padCellText(text: string, width: number, align: TableAlign): string {
  const w = cellWidth(text);
  const pad = Math.max(0, width - w);
  if (pad === 0) {
    return text;
  }
  if (align === "right") {
    return " ".repeat(pad) + text;
  }
  if (align === "center") {
    const left = Math.floor(pad / 2);
    const right = pad - left;
    return " ".repeat(left) + text + " ".repeat(right);
  }
  return text + " ".repeat(pad);
}

function borderLine(
  colWidths: readonly number[],
  left: string,
  mid: string,
  right: string,
): string {
  return left + colWidths.map((w) => "─".repeat(w + 2)).join(mid) + right;
}

function solveColumnWidths(
  naturalWidths: readonly number[],
  availableWidth: number,
): number[] {
  const widths = naturalWidths.map((w) => Math.max(MIN_COL_WIDTH, w));
  let total = widths.reduce((sum, w) => sum + w, 0);
  if (total <= availableWidth) {
    return widths;
  }

  // Proportionally shrink only the widest columns so narrow columns keep their natural width.
  while (total > availableWidth) {
    let maxW = MIN_COL_WIDTH;
    for (const w of widths) {
      if (w > maxW) maxW = w;
    }
    if (maxW <= MIN_COL_WIDTH) {
      break;
    }
    let secondMax = MIN_COL_WIDTH;
    let widestCount = 0;
    for (const w of widths) {
      if (w === maxW) {
        widestCount += 1;
      } else if (w > secondMax) {
        secondMax = w;
      }
    }
    const excess = total - availableWidth;
    const step = Math.min(maxW - secondMax, Math.ceil(excess / widestCount));
    const delta = Math.max(1, step);
    for (let i = 0; i < widths.length && total > availableWidth; i += 1) {
      if (widths[i] === maxW) {
        const drop = Math.min(delta, total - availableWidth, widths[i]! - MIN_COL_WIDTH);
        widths[i] = widths[i]! - drop;
        total -= drop;
      }
    }
  }
  return widths;
}

function layoutCards(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  maxWidth: number,
): MarkdownTableLayout {
  const cardLines: TableCardLine[] = [];
  const innerWidth = Math.max(4, maxWidth - 2);
  for (let r = 0; r < rows.length; r += 1) {
    if (r > 0) {
      cardLines.push({ header: "", value: "", isSpacer: true });
    }
    const row = rows[r]!;
    for (let c = 0; c < headers.length; c += 1) {
      const header = headers[c] ?? "";
      const value = row[c] ?? "";
      const combined = header ? `${header}: ${value}` : value;
      const wrapped = wrapCells(combined, innerWidth);
      for (let wIdx = 0; wIdx < wrapped.length; wIdx += 1) {
        if (wIdx === 0 && header) {
          const prefix = `${header}: `;
          const line = wrapped[0]!;
          if (line.startsWith(prefix)) {
            cardLines.push({ header, value: line.slice(prefix.length) });
          } else {
            cardLines.push({ header: "", value: line });
          }
        } else {
          cardLines.push({ header: "", value: wrapped[wIdx] ?? "" });
        }
      }
    }
  }
  return {
    mode: "cards",
    lines: cardLines,
    totalRows: cardLines.length,
  };
}

function longestWordWidth(text: string): number {
  let longest = 0;
  for (const word of text.split(/\s+/)) {
    longest = Math.max(longest, cellWidth(word));
  }
  return longest;
}

/**
 * Compute responsive layout for a GFM table at `maxWidth` columns.
 * Falls back to stacked key-value cards (`▎ Header: Value`) when the terminal is too
 * narrow to give every column at least 4 cells or its longest word.
 */
export function layoutMarkdownTable(
  headers: readonly string[],
  alignments: readonly TableAlign[],
  rows: readonly (readonly string[])[],
  maxWidth: number,
  formatCell: (cell: string) => string = (cell) => cell,
): MarkdownTableLayout {
  const colCount = headers.length;
  const safeMaxWidth = Math.max(8, Math.floor(maxWidth));
  const formattedHeaders = headers.map((h) => formatCell(h));
  const formattedRows = rows.map((row) =>
    Array.from({ length: colCount }, (_, idx) => formatCell(row[idx] ?? "")),
  );

  const chrome = 3 * colCount + 1;
  const available = safeMaxWidth - chrome;

  if (colCount === 0 || available < colCount * MIN_COL_WIDTH) {
    return layoutCards(formattedHeaders, formattedRows, safeMaxWidth);
  }

  const naturalWidths = formattedHeaders.map((h) => cellWidth(h));
  const wordWidths = formattedHeaders.map((h) => longestWordWidth(h));
  for (const row of formattedRows) {
    for (let c = 0; c < colCount; c += 1) {
      naturalWidths[c] = Math.max(naturalWidths[c]!, cellWidth(row[c] ?? ""));
      wordWidths[c] = Math.max(wordWidths[c]!, longestWordWidth(row[c] ?? ""));
    }
  }

  const colWidths = solveColumnWidths(naturalWidths, available);
  const cardInnerWidth = Math.max(4, safeMaxWidth - 2);
  const cardsKeepWords = colWidths.some(
    (width, c) => width < wordWidths[c]! && wordWidths[c]! <= cardInnerWidth,
  );
  if (cardsKeepWords) {
    return layoutCards(formattedHeaders, formattedRows, safeMaxWidth);
  }
  const lines: TableLayoutLine[] = [];

  const pushRow = (kind: "header" | "row", rowCells: readonly string[]) => {
    const wrappedPerCol = rowCells.map((cell, c) =>
      wrapCells(cell, colWidths[c]!),
    );
    let height = 1;
    for (const w of wrappedPerCol) {
      if (w.length > height) height = w.length;
    }
    for (let lineIdx = 0; lineIdx < height; lineIdx += 1) {
      const padded = wrappedPerCol.map((w, c) =>
        padCellText(w[lineIdx] ?? "", colWidths[c]!, alignments[c] ?? "left"),
      );
      lines.push({ kind, cells: padded });
    }
  };

  lines.push({ kind: "border", text: borderLine(colWidths, "┌", "┬", "┐") });
  pushRow("header", formattedHeaders);
  lines.push({ kind: "border", text: borderLine(colWidths, "├", "┼", "┤") });
  for (const row of formattedRows) {
    pushRow("row", row);
  }
  lines.push({ kind: "border", text: borderLine(colWidths, "└", "┴", "┘") });

  return {
    mode: "grid",
    colWidths,
    lines,
    totalRows: lines.length,
  };
}
