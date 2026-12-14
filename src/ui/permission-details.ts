import type { CollapsedDiffOp, PendingPermission, PermissionContent, ToolCallDiff } from "../types/acp.js";
import { collapseDiffOps, computeDiffStats, diffLines } from "../util/diff.js";
import { isRecord } from "../util/guards.js";
import { cleanTranscriptText, showControls } from "../util/terminal-text.js";
import { workspaceRelativePath } from "../util/workspace-path.js";
import { resolveSemanticPalette, type SemanticPalette } from "./semantic-colors.js";
import { langFromFilePath, normalizeHighlightLang, syntaxTokenColor, tokenizeCodeLine } from "./syntax-highlight.js";
import { cellWidth, truncateMiddleCells } from "./text-layout.js";
import type { ColorMode } from "./theme.js";

export { diffLines };

/** Styled inline span inside a `PermissionDetailLine` (used for syntax & intra-line diffs). */
export interface DetailSpan {
  text: string;
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dim?: boolean;
}

/** One terminal row of the permission modal's scrollable detail area or inline diff preview. */
export interface PermissionDetailLine {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
  spans?: readonly DetailSpan[];
}

export type DetailLine = PermissionDetailLine;

export interface CompactDiffPreview {
  added: number;
  removed: number;
  lines: DetailLine[];
  /** Retained rows past the cap: a larger view (Ctrl+O, `/view`) shows them. */
  omittedLines: number;
  /** Rows dropped on arrival (a diff over the memory cap): nothing can show them. */
  discardedLines: number;
}

/** Rows `buildCompactDiffPreview` would produce, and the rows dropped on arrival, without highlighting. */
export function countCompactDiffRows(
  diffs: readonly ToolCallDiff[],
  contextLines = 2,
): { rows: number; discarded: number } {
  let rows = diffs.length > 1 ? diffs.length : 0;
  let discarded = 0;
  for (const diff of diffs) {
    if (diff.precomputed) {
      rows += diff.precomputed.ops.length;
      discarded += diff.precomputed.omittedOps ?? 0;
    } else {
      rows += collapseDiffOps(diffLines(diff.oldText, diff.newText), contextLines).length;
    }
  }
  return { rows, discarded };
}

const COMMAND_LABEL = "Command:";
const INPUT_LABEL = "Input:";

/** Drop the rows that only introduce the details, for a modal too short to spare them. */
export function withoutLeadingLabel(lines: readonly PermissionDetailLine[]): PermissionDetailLine[] {
  let start = lines[0]?.text === COMMAND_LABEL || lines[0]?.text === INPUT_LABEL ? 1 : 0;
  if (start === 1 && lines[1]?.text === "{" && lines.length > 2) start = 2;
  return lines.slice(start);
}

const DIFF_CONTEXT_LINES = 3;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** The permission modal's title (shown after "◆ "); the layout budget wraps the same text. */
export function permissionTitle(
  permission: Pick<PendingPermission, "title" | "queuePosition" | "queueLength">,
): string {
  const { queuePosition = 1, queueLength = 1 } = permission;
  const queued = queueLength > 1 ? ` (${queuePosition} of ${queueLength})` : "";
  return `${showControls(permission.title ?? "Approval required")}${queued}`;
}

/** A line of file or tool text as shown: tabs expanded as in the transcript, controls spelled out. */
function displayLine(text: string): string {
  return showControls(text.replace(/\t/g, "  "));
}

function commonPrefixSuffix(a: string, b: string): { prefix: number; suffix: number } {
  const minLen = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < minLen - prefix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) {
    suffix += 1;
  }
  return { prefix, suffix };
}

function buildInlineDiffSpans(
  sign: "-" | "+",
  line: string,
  prefix: number,
  suffix: number,
  color: string | undefined,
  bgColor: string | undefined,
): DetailSpan[] | undefined {
  const midEnd = line.length - suffix;
  if (prefix === 0 && suffix === 0) return undefined;
  if (midEnd <= prefix) return undefined;

  const spans: DetailSpan[] = [{ text: `${sign} ${line.slice(0, prefix)}`, color }];
  spans.push({
    text: line.slice(prefix, midEnd),
    color,
    backgroundColor: bgColor,
    bold: true,
  });
  if (suffix > 0) {
    spans.push({ text: line.slice(midEnd), color });
  }
  return spans;
}

function formatContextSpans(
  line: string,
  filePath: string,
  semantic: SemanticPalette,
  colorMode: ColorMode,
): DetailSpan[] | undefined {
  if (colorMode === "none" || line.length === 0) return undefined;
  const lang = normalizeHighlightLang(langFromFilePath(filePath));
  if (lang === "plain") return undefined;
  const { tokens } = tokenizeCodeLine(line, lang, false);
  if (tokens.length === 0) return undefined;
  const spans: DetailSpan[] = [{ text: "  ", dim: true }];
  for (const tok of tokens) {
    const color = syntaxTokenColor(tok.kind, semantic);
    spans.push(color ? { text: tok.text, color, dim: true } : { text: tok.text, dim: true });
  }
  return spans;
}

function collapsedOpsToDetailLines(
  filePath: string,
  collapsedOps: readonly CollapsedDiffOp[],
  semantic: SemanticPalette,
  colorMode: ColorMode,
): DetailLine[] {
  const lines: DetailLine[] = [];
  let idx = 0;

  while (idx < collapsedOps.length) {
    const entry = collapsedOps[idx]!;
    if (entry.op === " ") {
      const line = displayLine(entry.line);
      const spans = formatContextSpans(line, filePath, semantic, colorMode);
      lines.push({
        text: `  ${line}`,
        dim: true,
        ...(spans ? { spans } : {}),
      });
      idx += 1;
      continue;
    }

    if (entry.op === "…") {
      lines.push({ text: `  ${displayLine(entry.line)}`, dim: true });
      idx += 1;
      continue;
    }

    // Collect contiguous removal + addition block to pair lines for intra-line emphasis.
    const removals: string[] = [];
    const additions: string[] = [];
    while (idx < collapsedOps.length && collapsedOps[idx]!.op === "-") {
      removals.push(displayLine(collapsedOps[idx]!.line));
      idx += 1;
    }
    while (idx < collapsedOps.length && collapsedOps[idx]!.op === "+") {
      additions.push(displayLine(collapsedOps[idx]!.line));
      idx += 1;
    }

    const pairCount = Math.min(removals.length, additions.length);
    const removeBg = colorMode === "truecolor" ? semantic.diffRemoveBg : undefined;
    const addBg = colorMode === "truecolor" ? semantic.diffAddBg : undefined;

    for (let i = 0; i < removals.length; i += 1) {
      const line = removals[i]!;
      let spans: DetailSpan[] | undefined;
      if (i < pairCount && colorMode !== "none") {
        const { prefix, suffix } = commonPrefixSuffix(line, additions[i]!);
        spans = buildInlineDiffSpans("-", line, prefix, suffix, semantic.diffRemove, removeBg);
      }
      lines.push({
        text: `- ${line}`,
        color: semantic.diffRemove,
        ...(spans ? { spans } : {}),
      });
    }

    for (let i = 0; i < additions.length; i += 1) {
      const line = additions[i]!;
      let spans: DetailSpan[] | undefined;
      if (i < pairCount && colorMode !== "none") {
        const { prefix, suffix } = commonPrefixSuffix(removals[i]!, line);
        spans = buildInlineDiffSpans("+", line, prefix, suffix, semantic.diffAdd, addBg);
      }
      lines.push({
        text: `+ ${line}`,
        color: semantic.diffAdd,
        ...(spans ? { spans } : {}),
      });
    }
  }

  return lines;
}

/**
 * Collapse long unchanged runs to `DIFF_CONTEXT_LINES` of context. Only unchanged
 * lines are ever elided; every added or removed line stays visible.
 */
function diffToLines(
  filePath: string,
  oldText: string | null,
  newText: string,
  semantic: SemanticPalette,
  colorMode: ColorMode,
  workspaceRoot: string | undefined,
): DetailLine[] {
  const ops = diffLines(oldText, newText);
  const collapsed = collapseDiffOps(ops, DIFF_CONTEXT_LINES);
  const header: DetailLine = {
    text: `${oldText === null ? "New file" : "Diff"}: ${showControls(workspaceRelativePath(filePath, workspaceRoot))}`,
    color: semantic.filePath,
    bold: true,
  };
  return [header, ...collapsedOpsToDetailLines(filePath, collapsed, semantic, colorMode)];
}

/** Compute total added/removed line counts across a tool call's diffs. */
export function computeToolDiffStats(diffs: readonly ToolCallDiff[] | undefined): { added: number; removed: number } {
  if (!diffs || diffs.length === 0) {
    return { added: 0, removed: 0 };
  }
  let added = 0;
  let removed = 0;
  for (const diff of diffs) {
    if (diff.precomputed) {
      added += diff.precomputed.added;
      removed += diff.precomputed.removed;
    } else {
      const stats = computeDiffStats(diffLines(diff.oldText, diff.newText));
      added += stats.added;
      removed += stats.removed;
    }
  }
  return { added, removed };
}

/** Size both columns before clipping so the gutter stays put when expanded. */
function numberDiffRows(ops: readonly CollapsedDiffOp[], lines: DetailLine[]): void {
  let old = 0;
  let next = 0;
  for (const op of ops) {
    if (op.op !== "+") old += op.op === "…" ? op.unchanged : 1;
    if (op.op !== "-") next += op.op === "…" ? op.unchanged : 1;
  }
  const digits = String(Math.max(old, next)).length;
  old = 1;
  next = 1;
  for (const [index, line] of lines.entries()) {
    const op = ops[index]!;
    if (op.op === "…") {
      old += op.unchanged;
      next += op.unchanged;
      continue;
    }
    const left = op.op === "+" ? "" : String(old++);
    const right = op.op === "-" ? "" : String(next++);
    const gutter = `${left.padStart(digits)} ${right.padStart(digits)} `;
    line.text = gutter + line.text;
    if (line.spans) line.spans = [{ text: gutter, dim: true }, ...line.spans];
  }
}

/**
 * Build a bounded inline diff preview for transcript rendering (sharing syntax-colored
 * context and intra-line emphasis with `PermissionModal`).
 */
export function buildCompactDiffPreview(
  diffs: readonly ToolCallDiff[],
  options: {
    maxLines: number;
    colorMode: ColorMode;
    semantic?: SemanticPalette;
    workspaceRoot?: string;
    contextLines?: number;
    width?: number;
  },
): CompactDiffPreview {
  const semantic = options.semantic ?? resolveSemanticPalette(options.colorMode);
  const contextLines = options.contextLines ?? 2;
  let added = 0;
  let removed = 0;
  let discardedLines = 0;
  const lines: DetailLine[] = [];
  const cap = Math.max(0, options.maxLines);
  let total = 0;

  for (const diff of diffs) {
    const ops = diff.precomputed ? [] : diffLines(diff.oldText, diff.newText);
    const stats = diff.precomputed ?? computeDiffStats(ops);
    const collapsed = diff.precomputed?.ops ?? collapseDiffOps(ops, contextLines);
    discardedLines += diff.precomputed?.omittedOps ?? 0;
    added += stats.added;
    removed += stats.removed;

    if (diffs.length > 1) {
      total++;
      if (lines.length < cap) {
        const path = workspaceRelativePath(cleanTranscriptText(diff.path), options.workspaceRoot);
        const counts = ` +${stats.added} −${stats.removed}`;
        const room = Math.max(1, (options.width ?? Infinity) - cellWidth(counts));
        lines.push({
          text: truncateMiddleCells(path || "?", room) + counts,
          color: semantic.filePath,
          bold: true,
        });
      }
    }
    total += collapsed.length;
    if (lines.length >= cap) continue;
    const visible = collapsed.slice(0, cap - lines.length);
    const rows = collapsedOpsToDetailLines(diff.path, visible, semantic, options.colorMode);
    numberDiffRows(collapsed, rows);
    lines.push(...rows);
  }

  return { added, removed, lines, omittedLines: total - lines.length, discardedLines };
}

/** Input keys that hold a shell command; agy 1.5 sends `CommandLine`. */
const COMMAND_KEYS = ["command", "cmd", "CommandLine"] as const;

function formatCommand(command: unknown): string | null {
  if (typeof command === "string") {
    return command;
  }
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    // Quote arguments that would otherwise blur where one ends and the next starts.
    return command.map((part) => (part === "" || /[\s"'\\]/.test(part) ? JSON.stringify(part) : part)).join(" ");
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

function inputToLines(rawInput: unknown, semantic: SemanticPalette): { command: DetailLine[]; input: DetailLine[] } {
  const command: DetailLine[] = [];
  const input: DetailLine[] = [];
  if (rawInput === undefined || rawInput === null) {
    return { command, input };
  }
  let rest: unknown = rawInput;

  if (isRecord(rawInput)) {
    const commandKey = COMMAND_KEYS.find((key) => formatCommand(rawInput[key]) !== null);
    const commandText = commandKey === undefined ? null : formatCommand(rawInput[commandKey]);
    if (commandText !== null) {
      command.push({ text: COMMAND_LABEL, dim: true });
      // Only real newlines split the command; a lone `\r` is spelled out instead.
      for (const line of commandText.split(/\r?\n/)) {
        command.push({ text: `$ ${showControls(line)}`, color: semantic.command, bold: true });
      }
      // Only the key shown above is left out, so a request with two of them hides neither.
      const others = Object.entries(rawInput).filter(([key]) => key !== commandKey);
      rest = others.length > 0 ? Object.fromEntries(others) : undefined;
    }
  }

  if (rest !== undefined) {
    const text = stringify(rest).trim();
    if (text.length > 0) {
      input.push({ text: INPUT_LABEL, dim: true });
      for (const line of splitLines(text)) {
        input.push({ text: displayLine(line) });
      }
    }
  }
  return { command, input };
}

function contentToLines(
  content: PermissionContent[],
  semantic: SemanticPalette,
  colorMode: ColorMode,
  workspaceRoot: string | undefined,
): DetailLine[] {
  const lines: DetailLine[] = [];
  for (const block of content) {
    if (lines.length > 0) {
      lines.push({ text: "" });
    }
    if (block.kind === "diff") {
      lines.push(...diffToLines(block.path, block.oldText, block.newText, semantic, colorMode, workspaceRoot));
    } else {
      for (const line of splitLines(block.text)) {
        lines.push({ text: displayLine(line) });
      }
    }
  }
  return lines;
}

function sliceSpansForPieces(spans: readonly DetailSpan[], pieces: readonly string[]): DetailSpan[][] {
  const result: DetailSpan[][] = [];
  let spanIdx = 0;
  let spanOffset = 0;

  for (const piece of pieces) {
    let remaining = piece.length;
    const pieceSpans: DetailSpan[] = [];
    while (remaining > 0 && spanIdx < spans.length) {
      const span = spans[spanIdx]!;
      const available = span.text.length - spanOffset;
      const take = Math.min(remaining, available);
      if (take > 0) {
        pieceSpans.push({ ...span, text: span.text.slice(spanOffset, spanOffset + take) });
        spanOffset += take;
        remaining -= take;
      }
      if (spanOffset >= span.text.length) {
        spanIdx += 1;
        spanOffset = 0;
      }
    }
    result.push(pieceSpans);
  }
  return result;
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
 * Build every row of the permission modal's detail area, wrapped to `width`:
 * the command and diffs first, then the raw input. Nothing is truncated; the
 * modal scrolls instead. Diff headers show paths under `workspaceRoot` relative;
 * the raw input stays verbatim.
 */
export function buildPermissionDetailLines(
  permission: Pick<PendingPermission, "rawInput" | "content">,
  width: number,
  colorMode: ColorMode = "truecolor",
  workspaceRoot?: string,
  semantic?: SemanticPalette,
): DetailLine[] {
  const palette = semantic ?? resolveSemanticPalette(colorMode);
  const { command, input } = inputToLines(permission.rawInput, palette);
  const content = contentToLines(permission.content ?? [], palette, colorMode, workspaceRoot);
  const logical = [command, content, input]
    .filter((group) => group.length > 0)
    .flatMap((group, index) => (index === 0 ? group : [{ text: "" }, ...group]));

  const rows: DetailLine[] = [];
  for (const line of logical) {
    const pieces = wrapText(line.text, width);
    if (line.spans && pieces.length === 1) {
      rows.push({ ...line, text: pieces[0]! });
    } else if (line.spans) {
      const sliced = sliceSpansForPieces(line.spans, pieces);
      for (let i = 0; i < pieces.length; i += 1) {
        rows.push({ ...line, text: pieces[i]!, spans: sliced[i] });
      }
    } else {
      for (const piece of pieces) {
        rows.push({ ...line, text: piece });
      }
    }
  }
  return rows;
}
