import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import {
  computeUserBubbleMaxWidth,
  formatMessageTime,
  FROZEN_CHECKLIST_ROWS,
  isHiddenToolCall,
  summarizeToolActivity,
  entryGutter,
  systemGutter,
  type ToolActivitySummary,
  userBubbleText,
} from "./ChatEntryView.js";
import {
  formatCodeLangHeader,
  formatInlineLineText,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
  updateIncrementalMarkdown,
  type IncrementalMarkdownState,
  type MarkdownBlock,
} from "./chat-markdown.js";
import { layoutMarkdownTable } from "./markdown-table.js";
import type { ViewportLine } from "./chat-selection-model.js";
import { wrapTextInkCompat } from "./chat-selection-paint.js";
import { TOOL_STATUS_ICONS, toolCallPlainLines } from "./ToolCallRow.js";
import { formatChecklistSummary } from "./TaskChecklist.js";
import { buildBalancedRenderItems, finishedThoughtLabel } from "./transcript-groups.js";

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
      formatInlineLineText(cell, linkOpts),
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
  const toolMap = new Map(entry.toolCalls.map((tc) => [tc.toolCallId, tc]));

  let lastTextBlockIdx = -1;
  for (let i = entry.blocks.length - 1; i >= 0; i -= 1) {
    if (entry.blocks[i]?.kind === "text") {
      lastTextBlockIdx = i;
      break;
    }
  }

  const expanded = Boolean(options.transcriptExpanded);
  const isMinimal = !entry.local && !expanded && options.chatDetail === "minimal";
  const isBalanced = !entry.local && !expanded && options.chatDetail === "balanced";
  const blocks: Array<{ kind: "thought" | "text" | "steps" | "tool_call"; rows: number }> = [];

  if (isBalanced) {
    const balancedItems = buildBalancedRenderItems(entry, {
      isStreaming: false,
      stripChoices: options.stripChoices,
    });
    for (const item of balancedItems) {
      if (item.kind === "thought_summary") {
        blocks.push({
          kind: "thought",
          rows: wrapTextInkCompat(item.label, innerWidth).length,
        });
      } else if (item.kind === "action_group" || item.kind === "collapsed_run") {
        blocks.push({
          kind: "tool_call",
          rows: wrapTextInkCompat(item.summary, innerWidth).length,
        });
      } else if (item.kind === "tool_call") {
        blocks.push({
          kind: "tool_call",
          rows: toolRowLines(item.toolCall, innerWidth, options).length,
        });
      } else if (item.kind === "text") {
        blocks.push({
          kind: "text",
          rows: estimateMarkdownRows(item.text, innerWidth, options, `${entry.id}:${item.key}`),
        });
      } else if (item.kind === "steps") {
        blocks.push({
          kind: "steps",
          rows: item.steps.length === 0 ? 0 : 1,
        });
      }
    }
  } else {
    if (isMinimal) {
      const summary = summarizeToolActivity(entry.toolCalls);
      if (summary) {
        blocks.push({ kind: "tool_call", rows: minimalSummaryLines(summary, innerWidth).length });
      }
    }

    for (let i = 0; i < entry.blocks.length; i += 1) {
      const block = entry.blocks[i]!;
      if (block.kind === "thought") {
        const trimmed = block.text.trim();
        if (trimmed.length > 0 && !isMinimal) {
          let rows = wrapTextInkCompat(finishedThoughtLabel(block), innerWidth).length;
          for (const line of trimmed.split(/\r?\n/)) {
            if (line.length > 0) {
              rows += wrapTextInkCompat(line, thoughtWidth).length;
            }
          }
          blocks.push({ kind: "thought", rows });
        }
      } else if (block.kind === "text") {
        const blockText =
          options.stripChoices && i === lastTextBlockIdx ? stripTrailingNumberedChoices(block.text) : block.text;
        if (blockText.length > 0) {
          blocks.push({
            kind: "text",
            rows: estimateMarkdownRows(blockText, innerWidth, options, `${entry.id}:blk-text-${i}`),
          });
        }
      } else if (block.kind === "steps") {
        blocks.push({
          kind: "steps",
          rows: block.steps.length === 0 ? 0 : expanded ? Math.min(FROZEN_CHECKLIST_ROWS, block.steps.length + 1) : 1,
        });
      } else if (block.kind === "tool_call" && !isMinimal) {
        const tc = toolMap.get(block.toolCallId);
        if (tc && !isHiddenToolCall(tc)) {
          blocks.push({
            kind: "tool_call",
            rows: toolRowLines(tc, innerWidth, options).length,
          });
        }
      }
    }

    if (!isMinimal) {
      const placedToolCallIds = new Set(
        entry.blocks.flatMap((block) => (block.kind === "tool_call" ? [block.toolCallId] : [])),
      );
      for (const tc of entry.toolCalls) {
        if (!placedToolCallIds.has(tc.toolCallId) && !isHiddenToolCall(tc)) {
          blocks.push({
            kind: "tool_call",
            rows: toolRowLines(tc, innerWidth, options).length,
          });
        }
      }
    }
  }

  let contentRows = 0;
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const item = blocks[idx]!;
    const prev = idx > 0 ? blocks[idx - 1] : undefined;
    const needsGap = prev !== undefined && !(prev.kind === "tool_call" && item.kind === "tool_call");
    if (needsGap) {
      contentRows += 1;
    }
    contentRows += item.rows;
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

function extractMarkdownPlainLines(
  text: string,
  innerWidth: number,
  options: Pick<EstimateEntryOptions, "workspaceRoot" | "hyperlinksEnabled">,
): string[] {
  const mdBlocks = splitMarkdownBlocks(text);
  const linkOpts = {
    workspaceRoot: options.workspaceRoot,
    hyperlinksEnabled: Boolean(options.hyperlinksEnabled),
  };
  const lines: string[] = [];

  for (const block of mdBlocks) {
    if (block.kind === "code") {
      const codeWidth = Math.max(1, innerWidth - 2);
      const langHeader = formatCodeLangHeader(block.lang, codeWidth);
      if (langHeader.length > 0) lines.push(`  ${langHeader}`);
      for (const line of block.lines) {
        lines.push(...wrapTextInkCompat(line, codeWidth).map((row) => `  ${row}`));
      }
      continue;
    }

    if (block.kind === "table") {
      const layout = layoutMarkdownTable(block.headers, block.alignments, block.rows, innerWidth, (cell) =>
        formatInlineLineText(cell, linkOpts),
      );
      if (layout.mode === "cards") {
        for (const line of layout.lines) {
          const header = line.header ? `${line.header}: ` : "";
          lines.push(line.isSpacer ? "" : `▎ ${header}${line.value}`);
        }
      } else {
        for (const line of layout.lines) {
          lines.push(line.kind === "border" ? line.text : `│ ${line.cells.join(" │ ")} │`);
        }
      }
      continue;
    }

    for (const line of block.lines) {
      const visible = formatInlineLineText(line, linkOpts);
      lines.push(...(visible.length === 0 ? [""] : wrapTextInkCompat(visible, innerWidth)));
    }
  }

  return lines;
}

function renderEntryPlainLines(entry: TranscriptEntry, width: number, options: EstimateEntryOptions): string[] {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;

  if (entry.role === "user") {
    const displayText = userBubbleText(entry.text, options.stripChoices);
    const maxUserWidth = computeUserBubbleMaxWidth(safeWidth);
    const innerWidth = Math.max(1, maxUserWidth - 4);
    const body = displayText.length === 0 ? [] : wrapTextInkCompat(displayText, innerWidth);
    const lines = ["", ...body, ""];
    const timeLabel = entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";
    if (timeLabel.length > 0) lines.push(timeLabel);
    lines.push("");
    return lines;
  }

  if (entry.role === "system" && !entry.local) {
    const displayText = options.stripChoices ? stripTrailingNumberedChoices(entry.text) : entry.text;
    const innerWidth = Math.max(1, safeWidth - 2);
    const wrapped = displayText.length === 0 ? [""] : wrapTextInkCompat(displayText, innerWidth);
    const lines = wrapped.map((line, i) => `${i === 0 ? systemGutter(entry) : " "} ${line}`);
    lines.push("");
    return lines;
  }

  const innerWidth = Math.max(1, safeWidth - 2);
  const thoughtWidth = Math.max(1, innerWidth - 2);
  const toolMap = new Map(entry.toolCalls.map((tc) => [tc.toolCallId, tc]));
  let lastTextBlockIdx = -1;
  for (let i = entry.blocks.length - 1; i >= 0; i -= 1) {
    if (entry.blocks[i]?.kind === "text") {
      lastTextBlockIdx = i;
      break;
    }
  }

  const expanded = Boolean(options.transcriptExpanded);
  const isMinimal = !entry.local && !expanded && options.chatDetail === "minimal";
  const isBalanced = !entry.local && !expanded && options.chatDetail === "balanced";
  const blocks: Array<{ kind: "thought" | "text" | "steps" | "tool_call"; lines: string[] }> = [];

  if (isBalanced) {
    const balancedItems = buildBalancedRenderItems(entry, {
      isStreaming: false,
      stripChoices: options.stripChoices,
    });
    for (const item of balancedItems) {
      if (item.kind === "thought_summary") {
        blocks.push({ kind: "thought", lines: wrapTextInkCompat(item.label, innerWidth) });
      } else if (item.kind === "action_group" || item.kind === "collapsed_run") {
        blocks.push({ kind: "tool_call", lines: wrapTextInkCompat(item.summary, innerWidth) });
      } else if (item.kind === "tool_call") {
        blocks.push({ kind: "tool_call", lines: toolRowLines(item.toolCall, innerWidth, options) });
      } else if (item.kind === "text") {
        blocks.push({ kind: "text", lines: extractMarkdownPlainLines(item.text, innerWidth, options) });
      } else if (item.kind === "steps" && item.steps.length > 0) {
        blocks.push({ kind: "steps", lines: [formatChecklistSummary(item.steps)] });
      }
    }
  } else {
    if (isMinimal) {
      const summary = summarizeToolActivity(entry.toolCalls);
      if (summary) {
        blocks.push({ kind: "tool_call", lines: minimalSummaryLines(summary, innerWidth) });
      }
    }
    for (let i = 0; i < entry.blocks.length; i += 1) {
      const block = entry.blocks[i]!;
      if (block.kind === "thought") {
        const trimmed = block.text.trim();
        if (trimmed.length > 0 && !isMinimal) {
          const thoughtLines = [...wrapTextInkCompat(finishedThoughtLabel(block), innerWidth)];
          for (const line of trimmed.split(/\r?\n/)) {
            if (line.length > 0) {
              thoughtLines.push(...wrapTextInkCompat(line, thoughtWidth).map((l) => `  ${l}`));
            }
          }
          blocks.push({ kind: "thought", lines: thoughtLines });
        }
      } else if (block.kind === "text") {
        const blockText =
          options.stripChoices && i === lastTextBlockIdx ? stripTrailingNumberedChoices(block.text) : block.text;
        if (blockText.length > 0) {
          blocks.push({
            kind: "text",
            lines: extractMarkdownPlainLines(blockText, innerWidth, options),
          });
        }
      } else if (block.kind === "steps" && block.steps.length > 0) {
        blocks.push({
          kind: "steps",
          lines: options.transcriptExpanded ? block.steps.map((s) => s.title) : [formatChecklistSummary(block.steps)],
        });
      } else if (block.kind === "tool_call" && !isMinimal) {
        const tc = toolMap.get(block.toolCallId);
        if (tc && !isHiddenToolCall(tc)) {
          blocks.push({ kind: "tool_call", lines: toolRowLines(tc, innerWidth, options) });
        }
      }
    }
    if (!isMinimal) {
      const placedToolCallIds = new Set(
        entry.blocks.flatMap((block) => (block.kind === "tool_call" ? [block.toolCallId] : [])),
      );
      for (const tc of entry.toolCalls) {
        if (!placedToolCallIds.has(tc.toolCallId) && !isHiddenToolCall(tc)) {
          blocks.push({ kind: "tool_call", lines: toolRowLines(tc, innerWidth, options) });
        }
      }
    }
  }

  const contentLines: string[] = [];
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const item = blocks[idx]!;
    const prev = idx > 0 ? blocks[idx - 1] : undefined;
    if (prev !== undefined && !(prev.kind === "tool_call" && item.kind === "tool_call")) {
      contentLines.push("");
    }
    contentLines.push(...item.lines);
  }
  if (contentLines.length === 0) {
    contentLines.push("");
  }

  const prefixed = contentLines.map((line, idx) =>
    idx === 0 ? `${entryGutter(entry)} ${line}` : line.length > 0 ? `  ${line}` : "",
  );
  const timeLabel = entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";
  if (timeLabel.length > 0) {
    prefixed.push(`  ${timeLabel}`);
  }
  prefixed.push("");
  return prefixed;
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
