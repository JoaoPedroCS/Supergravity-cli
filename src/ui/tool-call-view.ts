/**
 * `/view`: the full content of one tool call. Picks the call, builds its rows, and does the
 * pager arithmetic. No React here, so the rules are testable on their own.
 */
import wrapAnsi from "wrap-ansi";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { SessionState, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { collapseDiffOps, diffLines, type CollapsedDiffOp } from "../util/diff.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { workspaceRelativePath } from "../util/workspace-path.js";
import { isHiddenToolCall } from "./ChatEntryView.js";
import { countCompactDiffRows } from "./permission-details.js";
import { cellWidth, expandTabsInkCompat } from "./text-layout.js";
import { classifyToolCallCategory, fittedToolHeader, oneLine, resolveInlineDiffMaxLines } from "./ToolCallRow.js";
import {
  commandLines,
  OUTPUT_LOSS_TEXT,
  outputItems,
  toolCallCommand,
  toolCallOutputSource,
  toolOutputPreview,
} from "./tool-output.js";
import { buildBalancedRenderItems } from "./transcript-groups.js";

/** Which call the viewer shows; resolved against the live session on every render. */
export interface ToolViewTarget {
  sessionId: string;
  entryId: string;
  toolCallId: string;
  initialLine?: number;
  initialOffset?: number;
}

/** How the transcript currently shows tool rows: decides which calls hide content. */
export interface TranscriptView {
  /** Columns of a tool row (the assistant block width). */
  width: number;
  chatDetail: ChatDetail;
  workspaceRoot: string;
  fileIcons: FileIconMode;
  expanded: boolean;
  overrides?: ReadonlyMap<string, boolean>;
}

/** Tool rows sit beside the assistant gutter: two columns narrower than the transcript. */
export function transcriptToolRowWidth(columns: number): number {
  return Math.max(1, columns - 2);
}

interface ViewableCall {
  entry: TranscriptEntry;
  toolCall: ToolCallRecord;
}

/** Visible calls in timeline order: completed entries, then the active turn. */
export function listViewableCalls(session: SessionState): ViewableCall[] {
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

/** True when the viewer would show something the transcript row does not. */
export function hidesContent(toolCall: ToolCallRecord, shownAsRow: boolean, view: TranscriptView): boolean {
  if (!shownAsRow) return true;
  const detailed = toolCall.local || view.chatDetail === "detailed" || view.expanded;
  if (!view.expanded && classifyToolCallCategory(toolCall) === "execute") {
    const command = toolCallCommand(toolCall);
    if (command) {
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
    // Not shown at all (a success outside detailed views), shortened, or cut at the edge.
    if (preview.rows.length === 0 || preview.hidden > 0) return true;
    if (preview.rows.some((line) => cellWidth(line) > view.width - 2)) return true;
  }
  return false;
}

/**
 * The call `/view` opens: the newest one that hides content in the transcript, else the
 * newest call. Stops at the first match.
 */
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

/** The target's call in the live session, with its position among the viewable calls. */
export function resolveViewTarget(
  session: SessionState | null,
  target: ToolViewTarget,
): { toolCall: ToolCallRecord; index: number; calls: ViewableCall[] } | null {
  if (!session || session.sessionId !== target.sessionId) return null;
  const calls = listViewableCalls(session);
  const index = calls.findIndex((c) => c.entry.id === target.entryId && c.toolCall.toolCallId === target.toolCallId);
  return index < 0 ? null : { toolCall: calls[index]!.toolCall, index, calls };
}

// ---- document ----

export type ViewTone = "add" | "remove" | "context" | "path" | "command" | "faint" | "error" | "plain";

export interface ViewLine {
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

/** Every row of a call: the full command, each diff with its path, then the output. */
export function buildToolCallDocument(toolCall: ToolCallRecord, workspaceRoot?: string): ViewLine[] {
  const lines: ViewLine[] = [];
  const command = toolCallCommand(toolCall);
  if (command !== null && classifyToolCallCategory(toolCall) === "execute") {
    commandLines(command).forEach((text, i) =>
      lines.push({ text: `${i === 0 ? "$ " : "  "}${text}`, tone: "command" }),
    );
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

// ---- pager ----

export interface PagerPosition {
  line: number;
  offset: number;
}

/** Wrapped rows of a document at one width, computed a line at a time and cached. */
export class WrappedDocument {
  private readonly cache = new Map<number, string[]>();

  constructor(
    readonly lines: readonly ViewLine[],
    readonly width: number,
  ) {}

  get lineCount(): number {
    return this.lines.length;
  }

  /** Map the UTF-16 offset of a search hit to a wrapped row. */
  position(line: number, char: number): PagerPosition {
    const rows = this.rows(line);
    let offset = 0;
    while (offset + 1 < rows.length && char >= rows[offset]!.length) {
      char -= rows[offset++]!.length;
    }
    return { line, offset };
  }

  rows(index: number): string[] {
    let rows = this.cache.get(index);
    if (!rows) {
      const text = this.lines[index]?.text ?? "";
      rows =
        text.length === 0 || cellWidth(text) <= this.width
          ? [text]
          : wrapAnsi(text, Math.max(1, this.width), { trim: false, hard: true, wordWrap: false }).split("\n");
      this.cache.set(index, rows);
    }
    return rows;
  }
}

export const PAGER_START: PagerPosition = { line: 0, offset: 0 };

/** Move by `delta` rows, clamped to the first and the last row. */
export function moveRows(doc: WrappedDocument, from: PagerPosition, delta: number): PagerPosition {
  let { line, offset } = from;
  let left = delta;
  while (left > 0) {
    const rows = doc.rows(line).length;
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
      offset = doc.rows(line).length - 1;
    } else break;
    left += 1;
  }
  return { line, offset };
}

/** The top position that puts the last row at the bottom of a `height`-row page. */
export function endPosition(doc: WrappedDocument, height: number): PagerPosition {
  if (doc.lineCount === 0) return PAGER_START;
  const last = doc.lineCount - 1;
  return moveRows(doc, { line: last, offset: doc.rows(last).length - 1 }, -(Math.max(1, height) - 1));
}

export function comparePositions(a: PagerPosition, b: PagerPosition): number {
  return a.line !== b.line ? a.line - b.line : a.offset - b.offset;
}

/** Keep a page full: never scroll past the end position. */
export function clampTop(doc: WrappedDocument, pos: PagerPosition, height: number): PagerPosition {
  const end = endPosition(doc, height);
  if (comparePositions(pos, end) > 0) return end;
  // A wider terminal or a shorter replacement line can remove a wrap boundary.
  return { line: pos.line, offset: Math.min(pos.offset, doc.rows(pos.line).length - 1) };
}

export function isAtEnd(doc: WrappedDocument, pos: PagerPosition, height: number): boolean {
  return comparePositions(pos, endPosition(doc, height)) >= 0;
}

/** The rows of one page, each with the line it belongs to. */
export function pageRows(
  doc: WrappedDocument,
  top: PagerPosition,
  height: number,
): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = [];
  let { line, offset } = top;
  while (out.length < height && line < doc.lineCount) {
    const rows = doc.rows(line);
    if (offset < rows.length) {
      out.push({ line, text: rows[offset]! });
      offset += 1;
    } else {
      line += 1;
      offset = 0;
    }
  }
  return out;
}
