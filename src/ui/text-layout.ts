import { useEffect, useState } from "react";
import { useStdout } from "ink";
import stringWidth from "string-width";
import { isRecord } from "../util/guards.js";

const PRINTABLE_ASCII_RE = /^[ -~]*$/;
const SINGLE_PRINTABLE_ASCII_RE = /^[ -~]$/;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function segmentWidth(segment: string): number {
  return SINGLE_PRINTABLE_ASCII_RE.test(segment) ? 1 : stringWidth(segment);
}

/** Terminal cell width of `text`, fast-pathed for printable ASCII. */
export function cellWidth(text: string): number {
  if (text.length === 0) return 0;
  return PRINTABLE_ASCII_RE.test(text) ? text.length : stringWidth(text);
}

/**
 * Truncate `text` to at most `maxWidth` terminal cells in linear time, appending `"…"` if cut.
 */
export function truncateCells(text: string, maxWidth: number): string {
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) {
    return "";
  }
  const limit = Math.floor(maxWidth);
  if (PRINTABLE_ASCII_RE.test(text)) {
    if (text.length <= limit) return text;
    return limit === 1 ? "…" : `${text.slice(0, limit - 1)}…`;
  }

  let totalWidth = 0;
  let cutEnd = 0;
  let cutLocked = false;
  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
    const w = segmentWidth(segment);
    if (!cutLocked) {
      if (totalWidth + w <= limit - 1) {
        cutEnd = index + segment.length;
      } else {
        cutLocked = true;
      }
    }
    totalWidth += w;
    if (totalWidth > limit) {
      return limit === 1 ? "…" : `${text.slice(0, cutEnd)}…`;
    }
  }
  return text;
}

function splitLongToken(
  token: string,
  safeWidth: number,
): { chunks: string[]; lastWidth: number } {
  const chunks: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (const { segment } of GRAPHEME_SEGMENTER.segment(token)) {
    const w = segmentWidth(segment);
    if (current.length > 0 && currentWidth + w > safeWidth) {
      chunks.push(current);
      current = segment;
      currentWidth = w;
    } else {
      current += segment;
      currentWidth += w;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return { chunks, lastWidth: currentWidth };
}

function wrapParagraphCells(paragraph: string, safeWidth: number): string[] {
  const normalized = paragraph.replace(/[ \t]+/g, " ").trim();
  if (normalized.length === 0) {
    return [""];
  }
  if (cellWidth(normalized) <= safeWidth) {
    return [normalized];
  }

  const lines: string[] = [];
  let currentLine = "";
  let currentWidth = 0;

  for (const word of normalized.split(" ")) {
    const wordWidth = cellWidth(word);
    if (currentWidth === 0) {
      if (wordWidth <= safeWidth) {
        currentLine = word;
        currentWidth = wordWidth;
      } else {
        const { chunks, lastWidth } = splitLongToken(word, safeWidth);
        for (let i = 0; i < chunks.length - 1; i += 1) {
          lines.push(chunks[i]!);
        }
        currentLine = chunks[chunks.length - 1] ?? "";
        currentWidth = lastWidth;
      }
      continue;
    }

    if (currentWidth + 1 + wordWidth <= safeWidth) {
      currentLine += ` ${word}`;
      currentWidth += 1 + wordWidth;
      continue;
    }

    lines.push(currentLine);
    if (wordWidth <= safeWidth) {
      currentLine = word;
      currentWidth = wordWidth;
    } else {
      const { chunks, lastWidth } = splitLongToken(word, safeWidth);
      for (let i = 0; i < chunks.length - 1; i += 1) {
        lines.push(chunks[i]!);
      }
      currentLine = chunks[chunks.length - 1] ?? "";
      currentWidth = lastWidth;
    }
  }

  if (currentLine.length > 0 || lines.length === 0) {
    lines.push(currentLine);
  }
  return lines;
}

/**
 * Word-wrap `text` to `maxWidth` terminal cells per line, preserving explicit line breaks.
 */
export function wrapCells(text: string, maxWidth: number): string[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0) {
    return [""];
  }
  const safeWidth = Number.isFinite(maxWidth) ? Math.max(1, Math.floor(maxWidth)) : 1;
  const lines: string[] = [];
  for (const paragraph of normalized.split("\n")) {
    lines.push(...wrapParagraphCells(paragraph, safeWidth));
  }
  return lines.length > 0 ? lines : [""];
}

export interface TerminalSize {
  columns: number;
  rows: number;
}

function validDimension(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function readStdoutSize(stdout: unknown): TerminalSize {
  if (!isRecord(stdout)) {
    return { columns: 80, rows: 24 };
  }
  return {
    columns:
      validDimension(typeof stdout.columns === "number" ? stdout.columns : undefined) ??
      80,
    rows:
      validDimension(typeof stdout.rows === "number" ? stdout.rows : undefined) ?? 24,
  };
}

/**
 * Return `{ columns, rows }`, subscribing to `stdout` resize events only for dimensions
 * that were not explicitly overridden.
 */
export function useTerminalSize(
  overrideColumns?: number,
  overrideRows?: number,
): TerminalSize {
  const { stdout } = useStdout();
  const fixedCols = validDimension(overrideColumns);
  const fixedRows = validDimension(overrideRows);
  const needsLive = fixedCols === undefined || fixedRows === undefined;
  const [, setResizeTick] = useState(0);

  useEffect(() => {
    if (!needsLive || !stdout) {
      return undefined;
    }
    const onResize = () => {
      setResizeTick((tick) => tick + 1);
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [needsLive, stdout]);

  if (!needsLive) {
    return { columns: fixedCols!, rows: fixedRows! };
  }
  const live = readStdoutSize(stdout);
  return {
    columns: fixedCols ?? live.columns,
    rows: fixedRows ?? live.rows,
  };
}

/**
 * Return terminal column width, subscribing to `stdout` resize events only when
 * `overrideColumns` is omitted.
 */
export function useTerminalColumns(overrideColumns?: number): number {
  const { stdout } = useStdout();
  const fixedCols = validDimension(overrideColumns);
  const [, setResizeTick] = useState(0);

  useEffect(() => {
    if (fixedCols !== undefined || !stdout) {
      return undefined;
    }
    const onResize = () => {
      setResizeTick((tick) => tick + 1);
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [fixedCols, stdout]);

  return fixedCols ?? readStdoutSize(stdout).columns;
}
