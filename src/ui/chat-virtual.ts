import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { TaskStep, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import {
  computeUserBubbleMaxWidth,
  entryGutter,
  formatMessageTime,
  FROZEN_CHECKLIST_ROWS,
  systemGutter,
  userBubbleText,
} from "./ChatEntryView.js";
import {
  formatCodeLangHeader,
  formatInlineLineText,
  tableCellSegments,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
  updateIncrementalMarkdown,
  type IncrementalMarkdownState,
  type MarkdownBlock,
} from "./chat-markdown.js";
import type { ViewportLine } from "./chat-selection-model.js";
import { wrapTextInkCompat } from "./chat-selection-paint.js";
import { buildEntryRenderPlan, type ToolActivitySummary } from "./entry-render-plan.js";
import { layoutMarkdownTable } from "./markdown-table.js";
import { checklistWindow, formatChecklistSummary } from "./TaskChecklist.js";
import { TOOL_STATUS_ICONS, toolCallPlainLines } from "./ToolCallRow.js";

export const VIRTUALIZATION_MIN_ENTRIES = 13;
export const VIRTUAL_OVERSCAN_ENTRIES = 2;

export type EntryHeightCache = WeakMap<TranscriptEntry, Map<string, number>>;

interface MarkdownEstimateSlot {
  state: IncrementalMarkdownState;
  layoutKey: string;
  committedCount: number;
  committedRows: number;
}

export interface MarkdownEstimateCache {
  estimate(
    cacheKey: string,
    text: string,
    innerWidth: number,
    options: Pick<EstimateEntryOptions, "workspaceRoot" | "hyperlinksEnabled">,
  ): number;
  clear(): void;
}

const MAX_MARKDOWN_ESTIMATE_SLOTS = 64;

function estimateMarkdownBlockRows(
  block: MarkdownBlock,
  innerWidth: number,
  linkOpts: { workspaceRoot?: string; hyperlinksEnabled: boolean },
): number {
  if (block.kind === "code") {
    const codeWidth = Math.max(1, innerWidth - 2);
    let rows = formatCodeLangHeader(block.lang, codeWidth).length > 0 ? 1 : 0;
    for (const line of block.lines) {
      rows += wrapTextInkCompat(line, codeWidth).length;
    }
    return rows;
  }

  if (block.kind === "table") {
    const layout = layoutMarkdownTable(block.headers, block.alignments, block.rows, innerWidth, (cell) =>
      tableCellSegments(cell, linkOpts),
    );
    return layout.totalRows;
  }

  let rows = 0;
  for (const line of block.lines) {
    const visible = formatInlineLineText(line, linkOpts);
    rows += visible.length === 0 ? 1 : wrapTextInkCompat(visible, innerWidth).length;
  }
  return rows;
}

export function createMarkdownEstimateCache(): MarkdownEstimateCache {
  const slots = new Map<string, MarkdownEstimateSlot>();

  return {
    estimate(cacheKey, text, innerWidth, options) {
      const linkOpts = {
        workspaceRoot: options.workspaceRoot,
        hyperlinksEnabled: Boolean(options.hyperlinksEnabled),
      };
      const layoutKey = `${innerWidth}:${linkOpts.hyperlinksEnabled ? 1 : 0}:${linkOpts.workspaceRoot ?? ""}`;
      const prev = slots.get(cacheKey);
      const nextState = updateIncrementalMarkdown(prev?.state ?? null, text);

      const canReuse =
        prev !== undefined &&
        prev.layoutKey === layoutKey &&
        prev.state.generation === nextState.generation &&
        nextState.committed.length >= prev.committedCount;

      let committedRows = canReuse ? prev.committedRows : 0;
      const startIdx = canReuse ? prev.committedCount : 0;
      for (let i = startIdx; i < nextState.committed.length; i += 1) {
        committedRows += estimateMarkdownBlockRows(nextState.committed[i]!, innerWidth, linkOpts);
      }

      let tailRows = 0;
      for (const block of nextState.tail) {
        tailRows += estimateMarkdownBlockRows(block, innerWidth, linkOpts);
      }

      if (prev !== undefined) slots.delete(cacheKey);
      slots.set(cacheKey, {
        state: nextState,
        layoutKey,
        committedCount: nextState.committed.length,
        committedRows,
      });
      while (slots.size > MAX_MARKDOWN_ESTIMATE_SLOTS) {
        const oldest = slots.keys().next().value;
        if (oldest === undefined) break;
        slots.delete(oldest);
      }

      return committedRows + tailRows;
    },
    clear() {
      slots.clear();
    },
  };
}

export interface EstimateEntryOptions {
  chatDetail: ChatDetail;
  fileIcons: FileIconMode;
  stripChoices: boolean;
  workspaceRoot?: string;
  hyperlinksEnabled?: boolean;
  transcriptExpanded?: boolean;
  markdownCache?: MarkdownEstimateCache;
}

export interface VirtualWindowParams {
  viewportHeight: number;
  scrollTop: number | null;
  headerRows: number;
  width: number;
  chatDetail: ChatDetail;
  fileIcons: FileIconMode;
  holdLastEntry: boolean;
  cache: EntryHeightCache;
  markdownCache?: MarkdownEstimateCache;
  workspaceRoot?: string;
  hyperlinksEnabled?: boolean;
  transcriptExpanded?: boolean;
  expansionOverrides?: ReadonlyMap<string, boolean>;
  overscanEntries?: number;
}

export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  topSpacerRows: number;
  bottomSpacerRows: number;
  totalEntryRows: number;
  virtualized: boolean;
}

function estimateMarkdownRows(
  text: string,
  innerWidth: number,
  options: Pick<EstimateEntryOptions, "workspaceRoot" | "hyperlinksEnabled" | "markdownCache">,
  cacheKey?: string,
): number {
  if (options.markdownCache && cacheKey !== undefined) {
    return options.markdownCache.estimate(cacheKey, text, innerWidth, options);
  }
  const mdBlocks = splitMarkdownBlocks(text);
  const linkOpts = {
    workspaceRoot: options.workspaceRoot,
    hyperlinksEnabled: Boolean(options.hyperlinksEnabled),
  };
  let rows = 0;
  for (const block of mdBlocks) {
    rows += estimateMarkdownBlockRows(block, innerWidth, linkOpts);
  }
  return rows;
}

function minimalSummaryLines(summary: ToolActivitySummary, innerWidth: number): string[] {
  return [
    ...wrapTextInkCompat(`${TOOL_STATUS_ICONS[summary.outcome]} ${summary.text}`, innerWidth),
    ...summary.failureLines.map((line) => `  ${line}`),
  ];
}

function toolRowLines(
  toolCall: ToolCallRecord,
  innerWidth: number,
  options: Pick<EstimateEntryOptions, "chatDetail" | "fileIcons" | "workspaceRoot"> & {
    transcriptExpanded?: boolean;
  },
): string[] {
  return toolCallPlainLines(toolCall, innerWidth, {
    chatDetail: options.chatDetail,
    fileIcons: options.fileIcons,
    workspaceRoot: options.workspaceRoot,
    transcriptExpanded: options.transcriptExpanded,
  });
}

function expandedStepsPlainLines(steps: TaskStep[]): string[] {
  const { start: hidden, end } = checklistWindow(steps, FROZEN_CHECKLIST_ROWS);
  const later = steps.length - end;
  const lines = [formatChecklistSummary(steps)];
  if (hidden > 0) {
    lines.push(`⋮ ${hidden} earlier`);
  }
  for (const step of steps.slice(hidden, end)) {
    lines.push(step.title);
  }
  if (later > 0) {
    lines.push(`⋮ ${later} more`);
  }
  return lines;
}

export function estimateEntryRows(entry: TranscriptEntry, width: number, options: EstimateEntryOptions): number {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;

  if (entry.role === "user") {
    const displayText = userBubbleText(entry.text, options.stripChoices);
    const maxUserWidth = computeUserBubbleMaxWidth(safeWidth);
    const innerWidth = Math.max(1, maxUserWidth - 4);
    const textRows = displayText.length === 0 ? 0 : wrapTextInkCompat(displayText, innerWidth).length;
    const timestampRows = entry.timestamp !== undefined && formatMessageTime(entry.timestamp).length > 0 ? 1 : 0;
    return textRows + timestampRows + 3;
  }

  if (entry.role === "system" && !entry.local) {
    const displayText = options.stripChoices ? stripTrailingNumberedChoices(entry.text) : entry.text;
    const innerWidth = Math.max(1, safeWidth - 2);
    const textRows = displayText.length === 0 ? 0 : wrapTextInkCompat(displayText, innerWidth).length;
    return Math.max(1, textRows) + 1;
  }

  const innerWidth = Math.max(1, safeWidth - 2);
  const thoughtWidth = Math.max(1, innerWidth - 2);
  const expanded = Boolean(options.transcriptExpanded);
  const plan = buildEntryRenderPlan(entry, {
    chatDetail: options.chatDetail,
    stripChoices: options.stripChoices,
    transcriptExpanded: expanded,
    isStreaming: false,
  });

  let contentRows = 0;
  for (const item of plan) {
    if (item.needsGap) contentRows += 1;
    switch (item.kind) {
      case "thought": {
        let rows = wrapTextInkCompat(item.label, innerWidth).length;
        for (const line of item.thought.split(/\r?\n/)) {
          if (line.length > 0) {
            rows += wrapTextInkCompat(line, thoughtWidth).length;
          }
        }
        contentRows += rows;
        break;
      }
      case "thought_summary":
        contentRows += wrapTextInkCompat(item.label, innerWidth).length;
        break;
      case "focused_thinking":
        contentRows += 1;
        break;
      case "tool_summary":
        contentRows += minimalSummaryLines(item.summary, innerWidth).length;
        break;
      case "action_group":
      case "collapsed_run":
        contentRows += wrapTextInkCompat(item.summary, innerWidth).length;
        break;
      case "tool_call":
        contentRows += toolRowLines(item.toolCall, innerWidth, options).length;
        break;
      case "text":
        contentRows += estimateMarkdownRows(item.text, innerWidth, options, `${entry.id}:${item.key}`);
        break;
      case "steps":
        contentRows += expanded ? Math.min(FROZEN_CHECKLIST_ROWS, item.steps.length + 1) : 1;
        break;
    }
  }

  const timestampRows = entry.timestamp !== undefined && formatMessageTime(entry.timestamp).length > 0 ? 1 : 0;

  return Math.max(1, contentRows) + timestampRows + 1;
}

function buildEntryCacheKey(width: number, options: EstimateEntryOptions): string {
  return `${width}:${options.chatDetail}:${options.transcriptExpanded ? 1 : 0}:${options.fileIcons}:${options.stripChoices}:${options.hyperlinksEnabled ? 1 : 0}:${options.workspaceRoot ?? ""}`;
}

export function recordMeasuredEntryHeight(
  cache: EntryHeightCache,
  entry: TranscriptEntry,
  width: number,
  options: EstimateEntryOptions,
  measuredRows: number,
): void {
  if (!Number.isFinite(measuredRows) || measuredRows <= 0) {
    return;
  }
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;
  const key = buildEntryCacheKey(safeWidth, options);
  let byKey = cache.get(entry);
  if (!byKey) {
    byKey = new Map();
    cache.set(entry, byKey);
  }
  byKey.set(key, Math.round(measuredRows));
}

function getCachedEntryRows(
  entry: TranscriptEntry,
  width: number,
  options: EstimateEntryOptions,
  cache: EntryHeightCache,
): number {
  const key = buildEntryCacheKey(width, options);
  let byKey = cache.get(entry);
  if (byKey) {
    const hit = byKey.get(key);
    if (hit !== undefined) {
      return hit;
    }
  } else {
    byKey = new Map();
    cache.set(entry, byKey);
  }
  const rows = estimateEntryRows(entry, width, options);
  byKey.set(key, rows);
  return rows;
}

type RowParams = Omit<VirtualWindowParams, "scrollTop" | "overscanEntries">;

function entryOptions(entry: TranscriptEntry, last: boolean, params: RowParams): EstimateEntryOptions {
  return {
    chatDetail: params.chatDetail,
    fileIcons: params.fileIcons,
    stripChoices: entry.hideNumberedChoices === true || (params.holdLastEntry && last),
    workspaceRoot: params.workspaceRoot,
    hyperlinksEnabled: params.hyperlinksEnabled,
    transcriptExpanded: params.expansionOverrides?.get(entry.id) ?? params.transcriptExpanded,
    markdownCache: params.markdownCache,
  };
}

export function entryRowOffset(
  entries: readonly TranscriptEntry[],
  index: number,
  params: RowParams,
  offsets?: number[],
): number {
  const width = Number.isFinite(params.width) && params.width > 0 ? Math.floor(params.width) : 80;
  let top = 0;
  for (let i = 0; i < index; i++) {
    const entry = entries[i]!;
    top += getCachedEntryRows(entry, width, entryOptions(entry, i === entries.length - 1, params), params.cache);
    if (offsets) offsets[i + 1] = top;
  }
  return top;
}

export function computeVirtualWindow(entries: readonly TranscriptEntry[], params: VirtualWindowParams): VirtualWindow {
  const n = entries.length;
  const safeViewportHeight =
    Number.isFinite(params.viewportHeight) && params.viewportHeight > 0 ? Math.floor(params.viewportHeight) : 0;
  const safeHeaderRows =
    Number.isFinite(params.headerRows) && params.headerRows > 0 ? Math.floor(params.headerRows) : 0;
  const overscan = Math.max(0, params.overscanEntries ?? VIRTUAL_OVERSCAN_ENTRIES);

  if (n < VIRTUALIZATION_MIN_ENTRIES) {
    const totalEntryRows = entryRowOffset(entries, n, params);
    return {
      startIndex: 0,
      endIndex: n,
      topSpacerRows: 0,
      bottomSpacerRows: 0,
      totalEntryRows,
      virtualized: false,
    };
  }

  const offsets = new Array<number>(n + 1);
  offsets[0] = 0;
  const totalEntryRows = entryRowOffset(entries, n, params, offsets);
  const effectiveHeight = Math.max(1, safeViewportHeight);

  let entryViewTop: number;
  let entryViewBottom: number;
  if (params.scrollTop === null) {
    entryViewBottom = totalEntryRows;
    entryViewTop = Math.max(0, totalEntryRows - effectiveHeight);
  } else {
    const viewTop = Math.max(0, Math.floor(params.scrollTop));
    const viewBottom = viewTop + effectiveHeight;
    entryViewTop = Math.max(0, viewTop - safeHeaderRows);
    entryViewBottom = Math.max(0, viewBottom - safeHeaderRows);
  }

  let lo = 0;
  let hi = n - 1;
  let firstVisible = n;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! > entryViewTop) {
      firstVisible = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  lo = firstVisible;
  hi = n;
  let endVisible = n;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! >= entryViewBottom) {
      endVisible = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(n, Math.max(firstVisible + 1, endVisible) + overscan);
  const topSpacerRows = offsets[startIndex]!;
  const bottomSpacerRows = totalEntryRows - offsets[endIndex]!;

  return {
    startIndex,
    endIndex,
    topSpacerRows,
    bottomSpacerRows,
    totalEntryRows,
    virtualized: true,
  };
}

function* yieldArray<T>(items: readonly T[], reverse: boolean): Generator<T> {
  if (reverse) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      yield items[i]!;
    }
    return;
  }
  for (let i = 0; i < items.length; i += 1) {
    yield items[i]!;
  }
}

function* iterateMarkdownPlainLines(
  text: string,
  innerWidth: number,
  options: Pick<EstimateEntryOptions, "workspaceRoot" | "hyperlinksEnabled">,
  reverse: boolean,
): Generator<string> {
  const mdBlocks = splitMarkdownBlocks(text);
  const linkOpts = {
    workspaceRoot: options.workspaceRoot,
    hyperlinksEnabled: Boolean(options.hyperlinksEnabled),
  };

  for (const block of yieldArray(mdBlocks, reverse)) {
    if (block.kind === "code") {
      const codeWidth = Math.max(1, innerWidth - 2);
      const langHeader = formatCodeLangHeader(block.lang, codeWidth);
      if (!reverse && langHeader.length > 0) {
        yield `  ${langHeader}`;
      }
      for (const line of yieldArray(block.lines, reverse)) {
        for (const row of yieldArray(wrapTextInkCompat(line, codeWidth), reverse)) {
          yield row.length > 0 ? `  ${row}` : "";
        }
      }
      if (reverse && langHeader.length > 0) {
        yield `  ${langHeader}`;
      }
      continue;
    }

    if (block.kind === "table") {
      const layout = layoutMarkdownTable(block.headers, block.alignments, block.rows, innerWidth, (cell) =>
        tableCellSegments(cell, linkOpts),
      );
      if (layout.mode === "cards") {
        for (const line of yieldArray(layout.lines, reverse)) {
          const header = line.header ? `${line.header}: ` : "";
          yield line.isSpacer ? "" : `▎ ${header}${line.value}`;
        }
      } else {
        for (const line of yieldArray(layout.lines, reverse)) {
          yield line.kind === "border" ? line.text : `│ ${line.cells.join(" │ ")} │`;
        }
      }
      continue;
    }

    for (const line of yieldArray(block.lines, reverse)) {
      const visible = formatInlineLineText(line, linkOpts);
      if (visible.length === 0) {
        yield "";
      } else {
        yield* yieldArray(wrapTextInkCompat(visible, innerWidth), reverse);
      }
    }
  }
}

function* iteratePlanItemLines(
  item: ReturnType<typeof buildEntryRenderPlan>[number],
  innerWidth: number,
  thoughtWidth: number,
  expanded: boolean,
  options: EstimateEntryOptions,
  reverse: boolean,
): Generator<string> {
  switch (item.kind) {
    case "thought": {
      const labelRows = wrapTextInkCompat(item.label, innerWidth);
      const thoughtLines = item.thought.split(/\r?\n/);
      if (!reverse) {
        yield* yieldArray(labelRows, false);
        for (const line of thoughtLines) {
          if (line.length > 0) {
            for (const wrapped of wrapTextInkCompat(line, thoughtWidth)) {
              yield `  ${wrapped}`;
            }
          }
        }
      } else {
        for (let i = thoughtLines.length - 1; i >= 0; i -= 1) {
          const line = thoughtLines[i]!;
          if (line.length > 0) {
            for (const wrapped of yieldArray(wrapTextInkCompat(line, thoughtWidth), true)) {
              yield `  ${wrapped}`;
            }
          }
        }
        yield* yieldArray(labelRows, true);
      }
      break;
    }
    case "thought_summary":
    case "action_group":
    case "collapsed_run":
      yield* yieldArray(
        wrapTextInkCompat(item.kind === "thought_summary" ? item.label : item.summary, innerWidth),
        reverse,
      );
      break;
    case "focused_thinking":
      yield item.label ?? "Thinking…";
      break;
    case "tool_summary":
      yield* yieldArray(minimalSummaryLines(item.summary, innerWidth), reverse);
      break;
    case "tool_call":
      yield* yieldArray(toolRowLines(item.toolCall, innerWidth, options), reverse);
      break;
    case "text":
      yield* iterateMarkdownPlainLines(item.text, innerWidth, options, reverse);
      break;
    case "steps":
      yield* yieldArray(expanded ? expandedStepsPlainLines(item.steps) : [formatChecklistSummary(item.steps)], reverse);
      break;
  }
}

function* iterateEntryPlainLines(
  entry: TranscriptEntry,
  width: number,
  options: EstimateEntryOptions & { isStreaming?: boolean },
  reverse: boolean,
): Generator<string> {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;

  if (entry.role === "user") {
    const displayText = userBubbleText(entry.text, options.stripChoices);
    const maxUserWidth = computeUserBubbleMaxWidth(safeWidth);
    const innerWidth = Math.max(1, maxUserWidth - 4);
    const body = displayText.length === 0 ? [] : wrapTextInkCompat(displayText, innerWidth);
    const timeLabel = entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";
    if (!reverse) {
      yield "";
      yield* yieldArray(body, false);
      yield "";
      if (timeLabel.length > 0) yield timeLabel;
      yield "";
      return;
    }
    yield "";
    if (timeLabel.length > 0) yield timeLabel;
    yield "";
    yield* yieldArray(body, true);
    yield "";
    return;
  }

  if (entry.role === "system" && !entry.local) {
    const displayText = options.stripChoices ? stripTrailingNumberedChoices(entry.text) : entry.text;
    const innerWidth = Math.max(1, safeWidth - 2);
    const wrapped = displayText.length === 0 ? [""] : wrapTextInkCompat(displayText, innerWidth);
    const gutter = systemGutter(entry);
    if (!reverse) {
      for (let i = 0; i < wrapped.length; i += 1) {
        yield `${i === 0 ? gutter : " "} ${wrapped[i]!}`;
      }
      yield "";
      return;
    }
    yield "";
    for (let i = wrapped.length - 1; i >= 0; i -= 1) {
      yield `${i === 0 ? gutter : " "} ${wrapped[i]!}`;
    }
    return;
  }

  const innerWidth = Math.max(1, safeWidth - 2);
  const thoughtWidth = Math.max(1, innerWidth - 2);
  const expanded = Boolean(options.transcriptExpanded);
  const plan = buildEntryRenderPlan(entry, {
    chatDetail: options.chatDetail,
    stripChoices: options.stripChoices,
    transcriptExpanded: expanded,
    isStreaming: Boolean(options.isStreaming),
  });
  const gutter = entryGutter(entry);
  const timeLabel = entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";

  if (!reverse) {
    let first = true;
    for (const item of plan) {
      if (item.needsGap) {
        yield first ? `${gutter} ` : "";
        first = false;
      }
      for (const line of iteratePlanItemLines(item, innerWidth, thoughtWidth, expanded, options, false)) {
        yield first ? `${gutter} ${line}` : line.length > 0 ? `  ${line}` : "";
        first = false;
      }
    }
    if (first) {
      yield `${gutter} `;
    }
    if (timeLabel.length > 0) {
      yield `  ${timeLabel}`;
    }
    yield "";
    return;
  }

  yield "";
  if (timeLabel.length > 0) {
    yield `  ${timeLabel}`;
  }
  let pending: string | undefined;
  for (let i = plan.length - 1; i >= 0; i -= 1) {
    const item = plan[i]!;
    for (const line of iteratePlanItemLines(item, innerWidth, thoughtWidth, expanded, options, true)) {
      if (pending !== undefined) {
        yield pending.length > 0 ? `  ${pending}` : "";
      }
      pending = line;
    }
    if (item.needsGap) {
      if (pending !== undefined) {
        yield pending.length > 0 ? `  ${pending}` : "";
      }
      pending = "";
    }
  }
  yield `${gutter} ${pending ?? ""}`;
}

function renderEntryPlainLines(entry: TranscriptEntry, width: number, options: EstimateEntryOptions): string[] {
  return Array.from(iterateEntryPlainLines(entry, width, options, false));
}

export interface TranscriptPlainLineOptions {
  width: number;
  chatDetail: ChatDetail;
  fileIcons: FileIconMode;
  workspaceRoot?: string;
  transcriptExpanded?: boolean;
  expansionOverrides?: ReadonlyMap<string, boolean>;
  holdLastEntry?: boolean;
  activeEntryId?: string;
  reverse?: boolean;
}

export function* iterateTranscriptPlainLines(
  entries: readonly TranscriptEntry[],
  options: TranscriptPlainLineOptions,
): Generator<string> {
  const visible = entries.filter((entry) => !entry.hidden);
  const safeWidth = Number.isFinite(options.width) && options.width > 0 ? Math.floor(options.width) : 80;
  const reverse = options.reverse === true;
  const lastIndex = visible.length - 1;

  if (reverse) {
    for (let i = lastIndex; i >= 0; i -= 1) {
      const entry = visible[i]!;
      for (const line of iterateEntryPlainLines(
        entry,
        safeWidth,
        {
          chatDetail: options.chatDetail,
          fileIcons: options.fileIcons,
          stripChoices: entry.hideNumberedChoices === true || (Boolean(options.holdLastEntry) && i === lastIndex),
          workspaceRoot: options.workspaceRoot,
          hyperlinksEnabled: false,
          transcriptExpanded: options.expansionOverrides?.get(entry.id) ?? options.transcriptExpanded,
          isStreaming: options.activeEntryId !== undefined && entry.id === options.activeEntryId,
        },
        true,
      )) {
        yield stripTerminalControls(line);
      }
    }
    return;
  }

  for (let i = 0; i < visible.length; i += 1) {
    const entry = visible[i]!;
    for (const line of iterateEntryPlainLines(
      entry,
      safeWidth,
      {
        chatDetail: options.chatDetail,
        fileIcons: options.fileIcons,
        stripChoices: entry.hideNumberedChoices === true || (Boolean(options.holdLastEntry) && i === lastIndex),
        workspaceRoot: options.workspaceRoot,
        hyperlinksEnabled: false,
        transcriptExpanded: options.expansionOverrides?.get(entry.id) ?? options.transcriptExpanded,
        isStreaming: options.activeEntryId !== undefined && entry.id === options.activeEntryId,
      },
      false,
    )) {
      yield stripTerminalControls(line);
    }
  }
}

export function extractUnmountedVirtualRows(
  entries: readonly TranscriptEntry[],
  params: Omit<VirtualWindowParams, "scrollTop" | "overscanEntries">,
  window: Pick<VirtualWindow, "startIndex" | "endIndex" | "virtualized">,
  startRow: number,
  endRow: number,
): Map<number, ViewportLine> {
  const out = new Map<number, ViewportLine>();
  if (!window.virtualized || entries.length === 0 || endRow < startRow) {
    return out;
  }
  const safeWidth = Number.isFinite(params.width) && params.width > 0 ? Math.floor(params.width) : 80;
  const safeHeaderRows =
    Number.isFinite(params.headerRows) && params.headerRows > 0 ? Math.floor(params.headerRows) : 0;
  const n = entries.length;
  let rowCursor = safeHeaderRows;

  for (let i = 0; i < n; i += 1) {
    const entry = entries[i]!;
    const entryOpts = entryOptions(entry, i === n - 1, params);
    const rows = getCachedEntryRows(entry, safeWidth, entryOpts, params.cache);
    const entryTop = rowCursor;
    const entryBottom = entryTop + rows - 1;
    rowCursor += rows;

    if (entryBottom < startRow) continue;
    if (entryTop > endRow) break;
    if (i >= window.startIndex && i < window.endIndex) continue;

    const plainLines = renderEntryPlainLines(entry, safeWidth, entryOpts);
    const from = Math.max(entryTop, startRow);
    const to = Math.min(entryBottom, endRow);
    for (let r = from; r <= to; r += 1) {
      const localIdx = r - entryTop;
      out.set(r, { text: plainLines[localIdx] ?? "" });
    }
  }

  return out;
}
