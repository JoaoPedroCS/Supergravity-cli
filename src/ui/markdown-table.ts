import type { TextSegment } from "./chat-markdown-parse.js";
import { cellWidth, wrapCells } from "./text-layout.js";

export type TableAlign = "left" | "center" | "right";

export interface ParsedMarkdownTable {
  headers: string[];
  alignments: TableAlign[];
  rows: string[][];
}

export type TableLayoutLine =
  | { kind: "border"; text: string }
  | { kind: "header"; cells: string[]; segments: TextSegment[][] }
  | { kind: "row"; cells: string[]; segments: TextSegment[][] };

export interface TableCardLine {
  header: string;
  value: string;
  isSpacer?: boolean;
  segments: TextSegment[];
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

export function tableLineText(line: TableCardLine | TableLayoutLine): string {
  if ("kind" in line) return line.kind === "border" ? line.text : `│ ${line.cells.join(" │ ")} │`;
  return line.isSpacer ? "" : "▎ " + line.segments.map((segment) => segment.text).join("");
}

const SEPARATOR_CELL_RE = /^:?-{1,}:?$/;
const MIN_COL_WIDTH = 4;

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
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|") && cells.length > 0 && cells[cells.length - 1] === "") {
    cells.pop();
  }
  return cells.length >= 2 ? cells : null;
}

export function parseTableSeparator(line: string, expectedCols: number): TableAlign[] | null {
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

function borderLine(colWidths: readonly number[], left: string, mid: string, right: string): string {
  return left + colWidths.map((w) => "─".repeat(w + 2)).join(mid) + right;
}

function solveColumnWidths(naturalWidths: readonly number[], availableWidth: number): number[] {
  const widths = naturalWidths.map((w) => Math.max(MIN_COL_WIDTH, w));
  let total = widths.reduce((sum, w) => sum + w, 0);
  if (total <= availableWidth) {
    return widths;
  }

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

interface Cell {
  text: string;
  segments: TextSegment[];
}

function makeCell(segments: TextSegment[]): Cell {
  const normalized: TextSegment[] = [];
  let space = false;
  for (const segment of segments) {
    let text: string = segment.text.replace(/[ \t]+/g, " ");
    if (space && text.startsWith(" ")) text = text.slice(1);
    if (!text) continue;
    normalized.push({ ...segment, text });
    space = text.endsWith(" ");
  }
  return { text: normalized.map((s) => s.text).join(""), segments: normalized };
}

function wrapStyled(cell: Cell, width: number, align?: TableAlign): Cell[] {
  let offset = 0,
    index = 0,
    start = 0;
  return wrapCells(cell.text, width).map((piece) => {
    const text = align ? padCellText(piece, width, align) : piece;
    const segments: TextSegment[] = [];
    const indent = text.indexOf(piece);
    if (indent > 0) segments.push({ text: text.slice(0, indent) });
    offset = cell.text.indexOf(piece, offset);
    const end = offset + piece.length;
    while (index < cell.segments.length && start < end) {
      const segment = cell.segments[index]!;
      const next = start + segment.text.length;
      if (next > offset)
        segments.push({ ...segment, text: segment.text.slice(Math.max(0, offset - start), end - start) });
      if (next > end) break;
      start = next;
      index++;
    }
    offset = end;
    const pad = text.slice(indent + piece.length);
    if (pad) segments.push({ text: pad });
    return { text, segments };
  });
}

function layoutCards(headers: Cell[], rows: Cell[][], maxWidth: number): MarkdownTableLayout {
  const lines: TableCardLine[] = [];
  for (const row of rows) {
    if (lines.length) lines.push({ header: "", value: "", isSpacer: true, segments: [] });
    for (const [i, header] of headers.entries()) {
      const prefix = header.text ? header.text + ": " : "";
      const combined = makeCell([
        ...(prefix ? [...header.segments.map((s) => ({ ...s, bold: true as const })), { text: ": " }] : []),
        ...row[i]!.segments,
      ]);
      for (const [j, line] of wrapStyled(combined, Math.max(1, maxWidth - 2)).entries()) {
        const hasHeader = j === 0 && line.text.startsWith(prefix);
        lines.push({
          header: hasHeader ? header.text : "",
          value: hasHeader ? line.text.slice(prefix.length) : line.text,
          segments: line.segments,
        });
      }
    }
  }
  return { mode: "cards", lines, totalRows: lines.length };
}

function longestWordWidth(text: string): number {
  let longest = 0;
  for (const word of text.split(/\s+/)) {
    longest = Math.max(longest, cellWidth(word));
  }
  return longest;
}

export function layoutMarkdownTable(
  headers: readonly string[],
  alignments: readonly TableAlign[],
  rows: readonly (readonly string[])[],
  maxWidth: number,
  formatCell: (cell: string) => TextSegment[] = (text) => [{ text }],
): MarkdownTableLayout {
  const colCount = headers.length;
  const safeMaxWidth = Math.max(1, Math.floor(maxWidth));
  const formattedHeaders = headers.map((h) => makeCell(formatCell(h)));
  const formattedRows = rows.map((row) =>
    Array.from({ length: colCount }, (_, idx) => makeCell(formatCell(row[idx] ?? ""))),
  );

  const chrome = 3 * colCount + 1;
  const available = safeMaxWidth - chrome;

  if (colCount === 0 || available < colCount * MIN_COL_WIDTH) {
    return layoutCards(formattedHeaders, formattedRows, safeMaxWidth);
  }

  const naturalWidths = formattedHeaders.map((h) => cellWidth(h.text));
  const wordWidths = formattedHeaders.map((h) => longestWordWidth(h.text));
  for (const row of formattedRows) {
    for (let c = 0; c < colCount; c += 1) {
      naturalWidths[c] = Math.max(naturalWidths[c]!, cellWidth(row[c]!.text));
      wordWidths[c] = Math.max(wordWidths[c]!, longestWordWidth(row[c]!.text));
    }
  }

  const colWidths = solveColumnWidths(naturalWidths, available);
  const cardInnerWidth = Math.max(4, safeMaxWidth - 2);
  const cardsKeepWords = colWidths.some((width, c) => width < wordWidths[c]! && wordWidths[c]! <= cardInnerWidth);
  if (cardsKeepWords) {
    return layoutCards(formattedHeaders, formattedRows, safeMaxWidth);
  }
  const lines: TableLayoutLine[] = [];

  const pushRow = (kind: "header" | "row", rowCells: readonly Cell[]) => {
    const wrappedPerCol = rowCells.map((cell, c) => wrapStyled(cell, colWidths[c]!, alignments[c] ?? "left"));
    let height = 1;
    for (const w of wrappedPerCol) {
      if (w.length > height) height = w.length;
    }
    for (let lineIdx = 0; lineIdx < height; lineIdx += 1) {
      const padded = wrappedPerCol.map((w, c) => {
        const cell = w[lineIdx];
        if (cell) return cell;
        const text = " ".repeat(colWidths[c]!);
        return { text, segments: [{ text }] };
      });
      lines.push({ kind, cells: padded.map((c) => c.text), segments: padded.map((c) => c.segments) });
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
