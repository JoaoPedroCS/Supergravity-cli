import type { PendingPermission, PermissionContent } from "../types/acp.js";
import { isRecord } from "../util/guards.js";
import { cellWidth } from "./text-layout.js";

/** One terminal row of the permission modal's scrollable detail area. */
export interface PermissionDetailLine {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
}

export type DetailLine = PermissionDetailLine;

type DiffOp = { op: " " | "-" | "+"; line: string };

const DIFF_CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 2_000_000;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/**
 * Line diff of `oldText` → `newText` (common prefix/suffix trimmed, LCS on the rest).
 */
export function diffLines(oldText: string | null, newText: string): DiffOp[] {
  const a = oldText === null ? [] : splitLines(oldText);
  const b = splitLines(newText);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const ops: DiffOp[] = a.slice(0, start).map((line) => ({ op: " ", line }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    for (const line of midA) ops.push({ op: "-", line });
    for (const line of midB) ops.push({ op: "+", line });
  } else {
    // lcs[i][j] = LCS length of midA[i..] and midB[j..]
    const lcs: Uint32Array[] = Array.from(
      { length: midA.length + 1 },
      () => new Uint32Array(midB.length + 1),
    );
    for (let i = midA.length - 1; i >= 0; i -= 1) {
      for (let j = midB.length - 1; j >= 0; j -= 1) {
        lcs[i]![j] =
          midA[i] === midB[j]
            ? lcs[i + 1]![j + 1]! + 1
            : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        ops.push({ op: " ", line: midA[i]! });
        i += 1;
        j += 1;
      } else if (i < midA.length && (j >= midB.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
        // Removals come before additions, as in a unified diff.
        ops.push({ op: "-", line: midA[i]! });
        i += 1;
      } else {
        ops.push({ op: "+", line: midB[j]! });
        j += 1;
      }
    }
  }

  for (const line of a.slice(endA)) ops.push({ op: " ", line });
  return ops;
}

/**
 * Collapse long unchanged runs to `DIFF_CONTEXT_LINES` of context. Only unchanged
 * lines are ever elided; every added or removed line stays visible.
 */
function diffToLines(path: string, oldText: string | null, newText: string): DetailLine[] {
  const ops = diffLines(oldText, newText);
  const lines: DetailLine[] = [
    { text: `${oldText === null ? "New file" : "Diff"}: ${path}`, color: "cyan", bold: true },
  ];

  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx]!;
    if (op.op !== " ") {
      lines.push({ text: `${op.op} ${op.line}`, color: op.op === "+" ? "green" : "red" });
      idx += 1;
      continue;
    }
    let runEnd = idx;
    while (runEnd < ops.length && ops[runEnd]!.op === " ") {
      runEnd += 1;
    }
    const keepHead = idx === 0 ? 0 : DIFF_CONTEXT_LINES;
    const keepTail = runEnd === ops.length ? 0 : DIFF_CONTEXT_LINES;
    const runLength = runEnd - idx;
    if (runLength <= keepHead + keepTail + 1) {
      for (let k = idx; k < runEnd; k += 1) {
        lines.push({ text: `  ${ops[k]!.line}`, dim: true });
      }
    } else {
      for (let k = idx; k < idx + keepHead; k += 1) {
        lines.push({ text: `  ${ops[k]!.line}`, dim: true });
      }
      lines.push({ text: `  ⋯ ${runLength - keepHead - keepTail} unchanged lines`, dim: true });
      for (let k = runEnd - keepTail; k < runEnd; k += 1) {
        lines.push({ text: `  ${ops[k]!.line}`, dim: true });
      }
    }
    idx = runEnd;
  }
  return lines;
}

function formatCommand(command: unknown): string | null {
  if (typeof command === "string") {
    return command;
  }
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    return command.join(" ");
  }
  return null;
}

function stringify(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function inputToLines(rawInput: unknown): DetailLine[] {
  if (rawInput === undefined || rawInput === null) {
    return [];
  }
  const lines: DetailLine[] = [];
  let rest: unknown = rawInput;

  if (isRecord(rawInput)) {
    const command = formatCommand(rawInput.command ?? rawInput.cmd);
    if (command !== null) {
      lines.push({ text: "Command:", dim: true });
      for (const line of splitLines(command)) {
        lines.push({ text: `$ ${line}`, bold: true });
      }
      const { command: _c, cmd: _cmd, ...others } = rawInput;
      rest = Object.keys(others).length > 0 ? others : undefined;
    }
  }

  if (rest !== undefined) {
    const text = stringify(rest).trim();
    if (text.length > 0) {
      lines.push({ text: "Input:", dim: true });
      for (const line of splitLines(text)) {
        lines.push({ text: line });
      }
    }
  }
  return lines;
}

function contentToLines(content: PermissionContent[]): DetailLine[] {
  const lines: DetailLine[] = [];
  for (const block of content) {
    if (lines.length > 0) {
      lines.push({ text: "" });
    }
    if (block.kind === "diff") {
      lines.push(...diffToLines(block.path, block.oldText, block.newText));
    } else {
      for (const line of splitLines(block.text)) {
        lines.push({ text: line });
      }
    }
  }
  return lines;
}

/**
 * Hard-wrap a line to `width` columns, preferring to break after a space.
 * Concatenating the pieces gives back the original text exactly.
 */
export function wrapText(text: string, width: number): string[] {
  if (width <= 0 || cellWidth(text) <= width) {
    return [text];
  }
  if (/^[\x00-\x7f]*$/.test(text)) {
    const pieces: string[] = [];
    let start = 0;
    while (text.length - start > width) {
      let end = start + width;
      const lastSpace = text.lastIndexOf(" ", end - 1);
      if (lastSpace >= start + Math.floor(width / 2)) {
        end = lastSpace + 1;
      }
      pieces.push(text.slice(start, end));
      start = end;
    }
    pieces.push(text.slice(start));
    return pieces;
  }
  const chars = Array.from(GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
  const pieces: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = start;
    let lineWidth = 0;
    let lastSpace = -1;
    let widthBeforeLastSpace = 0;
    while (end < chars.length) {
      const segment = chars[end]!;
      const segmentWidth = cellWidth(segment);
      if (lineWidth + segmentWidth > width) {
        break;
      }
      if (segment === " ") {
        lastSpace = end;
        widthBeforeLastSpace = lineWidth;
      }
      lineWidth += segmentWidth;
      end += 1;
    }
    if (end < chars.length && lastSpace >= start && widthBeforeLastSpace >= Math.floor(width / 2)) {
      end = lastSpace + 1;
    } else if (end === start) {
      end += 1;
    }
    pieces.push(chars.slice(start, end).join(""));
    start = end;
  }
  return pieces;
}

/**
 * Build every row of the permission modal's detail area (full command, input and
 * diffs), wrapped to `width`. Nothing is truncated; the modal scrolls instead.
 */
export function buildPermissionDetailLines(
  permission: Pick<PendingPermission, "rawInput" | "content">,
  width: number,
): DetailLine[] {
  const logical = [...inputToLines(permission.rawInput)];
  const content = contentToLines(permission.content ?? []);
  if (logical.length > 0 && content.length > 0) {
    logical.push({ text: "" });
  }
  logical.push(...content);

  const rows: DetailLine[] = [];
  for (const line of logical) {
    for (const piece of wrapText(line.text, width)) {
      rows.push({ ...line, text: piece });
    }
  }
  return rows;
}
