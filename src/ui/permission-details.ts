import type { PendingPermission, PermissionContent } from "../types/acp.js";
import { isRecord } from "../util/guards.js";
import { resolveSemanticPalette, type SemanticPalette } from "./semantic-colors.js";
import { cellWidth } from "./text-layout.js";
import type { ColorMode } from "./theme.js";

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
const MAX_MYERS_EDITS = 2_000;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

function appendMyersDiff(
  ops: DiffOp[],
  a: readonly string[],
  b: readonly string[],
  start: number,
  n: number,
  m: number,
): void {
  if (n === 0) {
    for (let j = 0; j < m; j += 1) ops.push({ op: "+", line: b[start + j]! });
    return;
  }
  if (m === 0) {
    for (let i = 0; i < n; i += 1) ops.push({ op: "-", line: a[start + i]! });
    return;
  }

  const maxD = Math.min(n + m, MAX_MYERS_EDITS);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d += 1) {
    if (d > 0) {
      trace.push(v.slice(offset - (d - 1), offset + d));
    }
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) {
      break;
    }
  }

  if (foundD === -1) {
    for (let i = 0; i < n; i += 1) ops.push({ op: "-", line: a[start + i]! });
    for (let j = 0; j < m; j += 1) ops.push({ op: "+", line: b[start + j]! });
    return;
  }

  const revOps: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d - 1]!;
    const prevOffset = d - 1;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prevV[prevOffset + k - 1]! < prevV[prevOffset + k + 1]!)
        ? k + 1
        : k - 1;
    const prevX = prevV[prevOffset + prevK]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      revOps.push({ op: " ", line: a[start + x]! });
    }
    if (x === prevX) {
      y -= 1;
      revOps.push({ op: "+", line: b[start + y]! });
    } else {
      x -= 1;
      revOps.push({ op: "-", line: a[start + x]! });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    revOps.push({ op: " ", line: a[start + x]! });
  }

  // Emit in forward order, placing removals before additions within each changed hunk.
  let idx = revOps.length - 1;
  while (idx >= 0) {
    if (revOps[idx]!.op === " ") {
      ops.push(revOps[idx]!);
      idx -= 1;
      continue;
    }
    const removals: DiffOp[] = [];
    const additions: DiffOp[] = [];
    while (idx >= 0 && revOps[idx]!.op !== " ") {
      const entry = revOps[idx]!;
      if (entry.op === "-") {
        removals.push(entry);
      } else {
        additions.push(entry);
      }
      idx -= 1;
    }
    for (const r of removals) ops.push(r);
    for (const add of additions) ops.push(add);
  }
}

/**
 * Line diff of `oldText` → `newText` (common prefix/suffix trimmed, Myers O(ND) on the rest).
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

  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i += 1) {
    ops.push({ op: " ", line: a[i]! });
  }
  appendMyersDiff(ops, a, b, start, endA - start, endB - start);
  for (let i = endA; i < a.length; i += 1) {
    ops.push({ op: " ", line: a[i]! });
  }
  return ops;
}

/**
 * Collapse long unchanged runs to `DIFF_CONTEXT_LINES` of context. Only unchanged
 * lines are ever elided; every added or removed line stays visible.
 */
function diffToLines(
  path: string,
  oldText: string | null,
  newText: string,
  semantic: SemanticPalette,
): DetailLine[] {
  const ops = diffLines(oldText, newText);
  const lines: DetailLine[] = [
    { text: `${oldText === null ? "New file" : "Diff"}: ${path}`, color: semantic.filePath, bold: true },
  ];

  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx]!;
    if (op.op !== " ") {
      lines.push({
        text: `${op.op} ${op.line}`,
        color: op.op === "+" ? semantic.diffAdd : semantic.diffRemove,
      });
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

function inputToLines(rawInput: unknown, semantic: SemanticPalette): DetailLine[] {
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
        lines.push({ text: `$ ${line}`, color: semantic.command, bold: true });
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

function contentToLines(
  content: PermissionContent[],
  semantic: SemanticPalette,
): DetailLine[] {
  const lines: DetailLine[] = [];
  for (const block of content) {
    if (lines.length > 0) {
      lines.push({ text: "" });
    }
    if (block.kind === "diff") {
      lines.push(...diffToLines(block.path, block.oldText, block.newText, semantic));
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
  colorMode: ColorMode = "truecolor",
): DetailLine[] {
  const semantic = resolveSemanticPalette(colorMode);
  const logical = [...inputToLines(permission.rawInput, semantic)];
  const content = contentToLines(permission.content ?? [], semantic);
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
