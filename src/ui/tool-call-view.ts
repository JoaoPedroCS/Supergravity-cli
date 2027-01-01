import wrapAnsi from "wrap-ansi";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { SessionState, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { type CollapsedDiffOp, collapseDiffOps, diffLines } from "../util/diff.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { workspaceRelativePath } from "../util/workspace-path.js";
import { isHiddenToolCall } from "./ChatEntryView.js";
import { countCompactDiffRows, type DetailSpan, sliceSpansForPieces } from "./permission-details.js";
import { classifyToolCallCategory, fittedToolHeader, oneLine, resolveInlineDiffMaxLines } from "./ToolCallRow.js";
import { cellWidth, expandTabsInkCompat } from "./text-layout.js";
import {
  COMMAND_LOSS_TEXT,
  commandItems,
  commandLines,
  OUTPUT_LOSS_TEXT,
  outputItems,
  toolCallCommandSource,
  toolCallOutputSource,
  toolOutputPreview,
} from "./tool-output.js";
import { buildBalancedRenderItems } from "./transcript-groups.js";

export interface ToolViewTarget {
  sessionId: string;
  entryId: string;
  toolCallId: string;
  initialLine?: number;
  initialOffset?: number;
}

export interface TranscriptView {
  width: number;
  chatDetail: ChatDetail;
  workspaceRoot: string;
  fileIcons: FileIconMode;
  expanded: boolean;
  overrides?: ReadonlyMap<string, boolean>;
}

export function transcriptToolRowWidth(columns: number): number {
  return Math.max(1, columns - 2);
}

interface ViewableCall {
  entry: TranscriptEntry;
  toolCall: ToolCallRecord;
}

export type ViewableSession = Pick<SessionState, "sessionId" | "entries" | "activeTurn">;

export function listViewableCalls(session: Pick<SessionState, "entries" | "activeTurn">): ViewableCall[] {
  const out: ViewableCall[] = [];
  const entries = session.activeTurn ? [...session.entries, session.activeTurn] : session.entries;
  for (const entry of entries) {
    if (entry.hidden || (entry.role !== "assistant" && !entry.local)) continue;
    for (const toolCall of entry.toolCalls) {
      if (!isHiddenToolCall(toolCall)) out.push({ entry, toolCall });
    }
  }
  return out;
}

function pillIds(entry: TranscriptEntry, isStreaming: boolean): Set<string> {
  const ids = new Set<string>();
  for (const item of buildBalancedRenderItems(entry, { isStreaming, stripChoices: false })) {
    if (item.kind === "tool_call") ids.add(item.toolCall.toolCallId);
  }
  return ids;
}

export function hidesContent(toolCall: ToolCallRecord, shownAsRow: boolean, view: TranscriptView): boolean {
  if (!shownAsRow) return true;
  const detailed = toolCall.local || view.chatDetail === "detailed" || view.expanded;
  if (!view.expanded && classifyToolCallCategory(toolCall) === "execute") {
    const command = toolCallCommandSource(toolCall);
    if (command) {
      if (command.cut !== undefined) return true;
      const header = fittedToolHeader(toolCall, view.width, {
        workspaceRoot: view.workspaceRoot,
        fileIcons: view.fileIcons,
        colorMode: "none",
      });
      const clean = commandLines(command).join("\n");
      const separate = detailed && header.commandLine === clean && cellWidth(clean) <= view.width - 2;
      if (!separate && !header.label.includes(clean)) return true;
    }
  }
  if (toolCall.diffs && toolCall.diffs.length > 0) {
    const { rows } = countCompactDiffRows(toolCall.diffs);
    if (rows > resolveInlineDiffMaxLines(view.chatDetail, view.expanded)) return true;
  }
  const source = toolCallOutputSource(toolCall);
  if (source !== null) {
    const preview = toolOutputPreview(toolCall, detailed, view.expanded);
    if (preview.rows.length === 0 || preview.hidden > 0) return true;
    if (preview.rows.some((line) => cellWidth(line) > view.width - 2)) return true;
  }
  return false;
}

export function pickViewTarget(session: SessionState, view: TranscriptView): ToolViewTarget | null {
  let newest: ToolViewTarget | null = null;
  for (let i = session.entries.length; i >= 0; i--) {
    const entry = i === session.entries.length ? session.activeTurn : session.entries[i];
    if (!entry || entry.hidden || (entry.role !== "assistant" && !entry.local)) continue;
    const expanded = view.overrides?.get(entry.id) ?? view.expanded;
    const minimal = !entry.local && !expanded && view.chatDetail === "minimal";
    const balanced = !entry.local && !expanded && view.chatDetail === "balanced";
    const pills = balanced ? pillIds(entry, entry === session.activeTurn) : null;
    for (let j = entry.toolCalls.length - 1; j >= 0; j--) {
      const toolCall = entry.toolCalls[j]!;
      if (isHiddenToolCall(toolCall)) continue;
      const target = { sessionId: session.sessionId, entryId: entry.id, toolCallId: toolCall.toolCallId };
      newest ??= target;
      const shownAsRow = !minimal && (!pills || pills.has(toolCall.toolCallId));
      if (hidesContent(toolCall, shownAsRow, { ...view, expanded })) return target;
    }
  }
  return newest;
}

export function resolveViewTarget(
  session: ViewableSession | null,
  target: ToolViewTarget,
): { toolCall: ToolCallRecord; index: number; calls: ViewableCall[] } | null {
  if (!session || session.sessionId !== target.sessionId) return null;
  const calls = listViewableCalls(session);
  const index = calls.findIndex((c) => c.entry.id === target.entryId && c.toolCall.toolCallId === target.toolCallId);
  return index < 0 ? null : { toolCall: calls[index]!.toolCall, index, calls };
}

export type ViewTone = "add" | "remove" | "context" | "path" | "command" | "faint" | "error" | "plain";

export interface ViewLine {
  spans?: readonly DetailSpan[];
  text: string;
  tone: ViewTone;
  bold?: boolean;
}

function cleanLines(text: string): string[] {
  return expandTabsInkCompat(cleanTranscriptText(text, { keepLayout: true }).replace(/\r\n?/g, "\n")).split("\n");
}

function opLines(ops: readonly CollapsedDiffOp[]): ViewLine[] {
  return ops.map((op) => {
    const [line] = cleanLines(op.line);
    const text = line ?? "";
    if (op.op === "+") return { text: `+ ${text}`, tone: "add" };
    if (op.op === "-") return { text: `- ${text}`, tone: "remove" };
    if (op.op === "…") return { text: `  ${text}`, tone: "faint" };
    return { text: `  ${text}`, tone: "context" };
  });
}

export function buildToolCallDocument(toolCall: ToolCallRecord, workspaceRoot?: string): ViewLine[] {
  const lines: ViewLine[] = [];
  const command = toolCallCommandSource(toolCall);
  if (command !== null && classifyToolCallCategory(toolCall) === "execute") {
    let firstLine = true;
    for (const item of commandItems(command)) {
      if (item.kind === "loss") {
        lines.push({ text: COMMAND_LOSS_TEXT, tone: "faint" });
      } else {
        lines.push({ text: `${firstLine ? "$ " : "  "}${item.text}`, tone: "command" });
        firstLine = false;
      }
    }
  }
  for (const diff of toolCall.diffs ?? []) {
    if (lines.length > 0) lines.push({ text: "", tone: "plain" });
    lines.push({
      text: oneLine(workspaceRelativePath(diff.path, workspaceRoot)) || "(unnamed)",
      tone: "path",
      bold: true,
    });
    if (diff.precomputed) {
      lines.push(...opLines(diff.precomputed.ops));
      const lost = diff.precomputed.omittedOps ?? 0;
      if (lost > 0) {
        lines.push({ text: `… ${lost} more diff lines were not kept (too large to store)`, tone: "faint" });
      }
    } else {
      lines.push(...opLines(collapseDiffOps(diffLines(diff.oldText, diff.newText), 3)));
    }
  }
  const source = toolCallOutputSource(toolCall);
  if (source !== null) {
    if (lines.length > 0) lines.push({ text: "", tone: "plain" });
    const items = outputItems(
      { ...source, text: source.cut === undefined ? source.text.replace(/\r?\n$/, "") : source.text },
      true,
    );
    for (const item of items) {
      lines.push(item.kind === "line" ? { text: item.text, tone: "plain" } : { text: OUTPUT_LOSS_TEXT, tone: "faint" });
    }
  }
  if (toolCall.exitCode !== undefined) {
    lines.push({ text: `exit ${toolCall.exitCode}`, tone: toolCall.exitCode === 0 ? "faint" : "error" });
  }
  if (lines.length === 0) lines.push({ text: "(no content)", tone: "faint" });
  return lines;
}

export function formatToolCallDocument(toolCall: ToolCallRecord, workspaceRoot?: string): string {
  return buildToolCallDocument(toolCall, workspaceRoot)
    .map((line) => line.text)
    .join("\n");
}

export interface PagerPosition {
  line: number;
  offset: number;
}

const PRINTABLE_ASCII_RE = /^[ -~]*$/;

function countWrappedRows(text: string, width: number): number {
  const safeWidth = Math.max(1, width);
  if (text.length === 0) return 1;
  if (PRINTABLE_ASCII_RE.test(text)) {
    return Math.ceil(text.length / safeWidth);
  }
  if (cellWidth(text) <= safeWidth) return 1;
  const wrapped = wrapAnsi(text, safeWidth, { trim: false, hard: true, wordWrap: false });
  let count = 1;
  for (let idx = wrapped.indexOf("\n"); idx !== -1; idx = wrapped.indexOf("\n", idx + 1)) {
    count += 1;
  }
  return count;
}

const wrappedRowPrefixCache = new WeakMap<readonly ViewLine[], Map<number, number[]>>();

export class WrappedDocument {
  private readonly cache = new Map<number, string[]>();
  private cachedPrefixes: number[] | null = null;

  constructor(
    readonly lines: readonly ViewLine[],
    readonly width: number,
  ) {}

  get lineCount(): number {
    return this.lines.length;
  }

  rowCount(index: number): number {
    const cached = this.cache.get(index);
    if (cached) return cached.length;
    if (this.cachedPrefixes && index >= 0 && index < this.lines.length) {
      return this.cachedPrefixes[index + 1]! - this.cachedPrefixes[index]!;
    }
    return countWrappedRows(this.lines[index]?.text ?? "", this.width);
  }

  exceedsRows(limit: number): boolean {
    if (limit < 0) return true;
    if (this.lines.length > limit) return true;
    if (this.cachedPrefixes) {
      return (this.cachedPrefixes[this.lines.length] ?? 0) > limit;
    }
    const cached = wrappedRowPrefixCache.get(this.lines)?.get(this.width);
    if (cached) {
      this.cachedPrefixes = cached;
      return (cached[this.lines.length] ?? 0) > limit;
    }
    let sum = 0;
    for (let i = 0; i < this.lines.length; i += 1) {
      sum += this.rowCount(i);
      if (sum > limit) return true;
    }
    return false;
  }

  private prefixSums(): number[] {
    if (this.cachedPrefixes) {
      return this.cachedPrefixes;
    }
    let byWidth = wrappedRowPrefixCache.get(this.lines);
    if (!byWidth) {
      byWidth = new Map();
      wrappedRowPrefixCache.set(this.lines, byWidth);
    }
    let prefixes = byWidth.get(this.width);
    if (!prefixes) {
      prefixes = new Array<number>(this.lines.length + 1);
      prefixes[0] = 0;
      for (let i = 0; i < this.lines.length; i += 1) {
        prefixes[i + 1] = prefixes[i]! + this.rowCount(i);
      }
      byWidth.set(this.width, prefixes);
    }
    this.cachedPrefixes = prefixes;
    return prefixes;
  }

  get totalRows(): number {
    return this.prefixSums()[this.lines.length] ?? 0;
  }

  rowIndex(pos: PagerPosition): number {
    if (this.lines.length === 0) return 0;
    const line = Math.max(0, Math.min(this.lines.length - 1, pos.line));
    const prefixes = this.prefixSums();
    const maxOffset = Math.max(0, prefixes[line + 1]! - prefixes[line]! - 1);
    const offset = Math.max(0, Math.min(maxOffset, pos.offset));
    return prefixes[line]! + offset;
  }

  position(line: number, char: number): PagerPosition {
    const rows = this.rows(line);
    let offset = 0;
    while (offset + 1 < rows.length && char >= rows[offset]!.length) {
      char -= rows[offset++]!.length;
    }
    return { line, offset };
  }

  private readonly styles = new Map<number, DetailSpan[][]>();
  spans(index: number, offset: number) {
    const spans = this.lines[index]?.spans;
    if (!spans) return;
    let rows = this.styles.get(index);
    if (!rows) {
      rows = sliceSpansForPieces(spans, this.rows(index));
      this.styles.set(index, rows);
    }
    return rows[offset];
  }

  rows(index: number): string[] {
    let rows = this.cache.get(index);
    if (!rows) {
      const text = this.lines[index]?.text ?? "";
      const safeWidth = Math.max(1, this.width);
      if (text.length === 0) {
        rows = [""];
      } else if (PRINTABLE_ASCII_RE.test(text)) {
        if (text.length <= safeWidth) {
          rows = [text];
        } else {
          rows = [];
          for (let i = 0; i < text.length; i += safeWidth) {
            rows.push(text.slice(i, i + safeWidth));
          }
        }
      } else if (cellWidth(text) <= safeWidth) {
        rows = [text];
      } else {
        rows = wrapAnsi(text, safeWidth, { trim: false, hard: true, wordWrap: false }).split("\n");
      }
      this.cache.set(index, rows);
    }
    return rows;
  }
}

export function resolvePagerDocument(
  lines: readonly ViewLine[],
  width: number,
  height: number,
): { doc: WrappedDocument; contentWidth: number; showScrollbar: boolean } {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(0, Math.floor(height));
  if (safeWidth > 2 && safeHeight > 0) {
    if (lines.length > safeHeight) {
      const contentWidth = safeWidth - 1;
      return {
        doc: new WrappedDocument(lines, contentWidth),
        contentWidth,
        showScrollbar: true,
      };
    }
    const fullDoc = new WrappedDocument(lines, safeWidth);
    if (fullDoc.exceedsRows(safeHeight)) {
      const contentWidth = safeWidth - 1;
      return {
        doc: new WrappedDocument(lines, contentWidth),
        contentWidth,
        showScrollbar: true,
      };
    }
    return { doc: fullDoc, contentWidth: safeWidth, showScrollbar: false };
  }
  return { doc: new WrappedDocument(lines, safeWidth), contentWidth: safeWidth, showScrollbar: false };
}

export const PAGER_START: PagerPosition = { line: 0, offset: 0 };

export function moveRows(doc: WrappedDocument, from: PagerPosition, delta: number): PagerPosition {
  let { line, offset } = from;
  let left = delta;
  while (left > 0) {
    const rows = doc.rowCount(line);
    if (offset + 1 < rows) offset += 1;
    else if (line + 1 < doc.lineCount) {
      line += 1;
      offset = 0;
    } else break;
    left -= 1;
  }
  while (left < 0) {
    if (offset > 0) offset -= 1;
    else if (line > 0) {
      line -= 1;
      offset = doc.rowCount(line) - 1;
    } else break;
    left += 1;
  }
  return { line, offset };
}

export function endPosition(doc: WrappedDocument, height: number): PagerPosition {
  if (doc.lineCount === 0) return PAGER_START;
  const last = doc.lineCount - 1;
  return moveRows(doc, { line: last, offset: doc.rowCount(last) - 1 }, -(Math.max(1, height) - 1));
}

export function comparePositions(a: PagerPosition, b: PagerPosition): number {
  return a.line !== b.line ? a.line - b.line : a.offset - b.offset;
}

export function clampTop(doc: WrappedDocument, pos: PagerPosition, height: number): PagerPosition {
  const end = endPosition(doc, height);
  if (comparePositions(pos, end) > 0) return end;
  return { line: pos.line, offset: Math.min(pos.offset, doc.rowCount(pos.line) - 1) };
}

export function isAtEnd(doc: WrappedDocument, pos: PagerPosition, height: number): boolean {
  return comparePositions(pos, endPosition(doc, height)) >= 0;
}

export function pageRows(
  doc: WrappedDocument,
  top: PagerPosition,
  height: number,
): Array<{ line: number; text: string; spans?: DetailSpan[] }> {
  const out: Array<{ line: number; text: string; spans?: DetailSpan[] }> = [];
  let { line, offset } = top;
  while (out.length < height && line < doc.lineCount) {
    const rows = doc.rows(line);
    if (offset < rows.length) {
      const spans = doc.spans(line, offset);
      out.push({ line, text: rows[offset]!, ...(spans ? { spans } : {}) });
      offset += 1;
    } else {
      line += 1;
      offset = 0;
    }
  }
  return out;
}
