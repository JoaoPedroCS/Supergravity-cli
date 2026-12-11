import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import {
  computeUserBubbleMaxWidth,
  formatMessageTime,
  formatToolActivitySummary,
  FROZEN_CHECKLIST_ROWS,
  isHiddenToolCall,
  toolActivityMark,
} from "./ChatEntryView.js";
import {
  formatInlineLineText,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
} from "./chat-markdown.js";
import { iconForPath } from "./file-icons.js";
import { layoutMarkdownTable } from "./markdown-table.js";
import { buildCompactDiffPreview } from "./permission-details.js";
import { wrapTextInkCompat, type ViewportLine } from "./chat-selection.js";
import {
  outputPreviewLines,
  relativeToolPath,
  resolveInlineDiffMaxLines,
  resolveToolCallPillStyle,
  toolCallBadge,
} from "./ToolCallRow.js";
import { buildBalancedRenderItems } from "./transcript-groups.js";

/** Entries at or below this count mount directly without spacer virtualization. */
export const VIRTUALIZATION_MIN_ENTRIES = 13;
/** Extra entries mounted above and below the visible viewport window. */
export const VIRTUAL_OVERSCAN_ENTRIES = 2;

export type EntryHeightCache = WeakMap<TranscriptEntry, Map<string, number>>;

export interface EstimateEntryOptions {
  chatDetail: ChatDetail;
  fileIcons: FileIconMode;
  stripChoices: boolean;
  workspaceRoot?: string;
  hyperlinksEnabled?: boolean;
  transcriptExpanded?: boolean;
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
  workspaceRoot?: string;
  hyperlinksEnabled?: boolean;
  transcriptExpanded?: boolean;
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
  options: Pick<EstimateEntryOptions, "workspaceRoot" | "hyperlinksEnabled">,
): number {
  const mdBlocks = splitMarkdownBlocks(text);
  const linkOpts = {
    workspaceRoot: options.workspaceRoot,
    hyperlinksEnabled: Boolean(options.hyperlinksEnabled),
  };
  let rows = 0;

  for (const block of mdBlocks) {
    if (block.kind === "code") {
      // CODE_RAIL_BORDER: left rail (1) + paddingLeft(1) = 2 cols, 0 top/bottom borders.
      const codeWidth = Math.max(1, innerWidth - 2);
      if (block.lang.length > 0) {
        rows += wrapTextInkCompat(block.lang, codeWidth).length;
      }
      for (const line of block.lines) {
        rows += wrapTextInkCompat(line, codeWidth).length;
      }
      continue;
    }

    if (block.kind === "table") {
      const layout = layoutMarkdownTable(
        block.headers,
        block.alignments,
        block.rows,
        innerWidth,
        (cell) => formatInlineLineText(cell, linkOpts),
      );
      rows += layout.totalRows;
      continue;
    }

    for (const line of block.lines) {
      if (line.length === 0) {
        continue;
      }
      const visible = formatInlineLineText(line, linkOpts);
      if (visible.length > 0) {
        rows += wrapTextInkCompat(visible, innerWidth).length;
      }
    }
  }

  return rows;
}

function estimateToolCallRows(
  toolCall: ToolCallRecord,
  innerWidth: number,
  options: Pick<EstimateEntryOptions, "chatDetail" | "fileIcons" | "workspaceRoot"> & {
    transcriptExpanded?: boolean;
  },
): number {
  const expanded = Boolean(options.transcriptExpanded);
  const detailed = options.chatDetail === "detailed" || expanded;
  const style = resolveToolCallPillStyle(toolCall, undefined, "none");
  const baseLabel = toolCall.title || toolCall.name;
  const label = toolCall.subagent?.role ?? toolCall.summary ?? baseLabel;
  const rawPaths = toolCall.diffPaths ?? toolCall.locations ?? [];
  const paths = rawPaths.map((p) => relativeToolPath(p, options.workspaceRoot));
  const pathLabel =
    paths.length > 0 ? `${paths[0]}${paths.length > 1 ? ` +${paths.length - 1}` : ""}` : undefined;
  const pathIcon = rawPaths.length > 0 ? iconForPath(rawPaths[0]!, options.fileIcons) : "";
  const diffPreview =
    toolCall.diffs && toolCall.diffs.length > 0
      ? buildCompactDiffPreview(toolCall.diffs, {
          maxLines: resolveInlineDiffMaxLines(options.chatDetail, expanded),
          colorMode: "none",
          workspaceRoot: options.workspaceRoot,
        })
      : null;

  const headerParts = [
    `${style.statusIcon}${style.glyph ? ` ${style.glyph}` : ""} ${label}`,
  ];
  if (pathLabel && !(label.includes(pathLabel) || baseLabel.includes(pathLabel))) {
    headerParts.push(pathIcon ? `${pathIcon} ${pathLabel}` : pathLabel);
  }
  if (diffPreview && (diffPreview.added > 0 || diffPreview.removed > 0)) {
    const statParts: string[] = [];
    if (diffPreview.added > 0) statParts.push(`+${diffPreview.added}`);
    if (diffPreview.removed > 0) statParts.push(`−${diffPreview.removed}`);
    headerParts.push(statParts.join(" "));
  }
  if (typeof toolCall.exitCode === "number" && toolCall.exitCode !== 0) {
    headerParts.push(`exit ${toolCall.exitCode}`);
  }
  headerParts.push(`[${toolCallBadge(toolCall)}]`);

  let rows = wrapTextInkCompat(headerParts.join(" "), innerWidth).length;
  if (detailed) {
    if (toolCall.summary !== undefined && baseLabel.length > 0) {
      rows += 1;
    }
  }
  if (diffPreview && diffPreview.lines.length > 0) {
    const railWidth = Math.max(1, innerWidth - 2);
    for (const line of diffPreview.lines) {
      rows += wrapTextInkCompat(line.text.length > 0 ? line.text : " ", railWidth).length;
    }
    if (diffPreview.omittedLines > 0) {
      rows += wrapTextInkCompat(
        `… +${diffPreview.omittedLines} more diff lines (ctrl+o to expand)`,
        railWidth,
      ).length;
    }
  }
  if (detailed) {
    rows += outputPreviewLines(toolCall.rawOutput, expanded ? 200 : undefined).length;
  }
  return rows;
}

/**
 * Estimate the rendered terminal row height (including `marginBottom={1}`) of a completed
 * `TranscriptEntry` at `width` columns.
 */
export function estimateEntryRows(
  entry: TranscriptEntry,
  width: number,
  options: EstimateEntryOptions,
): number {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;

  if (entry.role === "user") {
    const displayText = options.stripChoices
      ? stripTrailingNumberedChoices(entry.text)
      : entry.text;
    const maxUserWidth = computeUserBubbleMaxWidth(safeWidth);
    const innerWidth = Math.max(1, maxUserWidth - 4);
    const textRows =
      displayText.length === 0 ? 0 : wrapTextInkCompat(displayText, innerWidth).length;
    const timestampRows =
      entry.timestamp !== undefined && formatMessageTime(entry.timestamp).length > 0 ? 1 : 0;
    // Top/bottom round borders (2) + optional timestamp (1) + marginBottom(1).
    return textRows + timestampRows + 3;
  }

  if (entry.role === "system") {
    const displayText = options.stripChoices
      ? stripTrailingNumberedChoices(entry.text)
      : entry.text;
    const innerWidth = Math.max(1, safeWidth - 9);
    const textRows =
      displayText.length === 0 ? 0 : wrapTextInkCompat(displayText, innerWidth).length;
    return Math.max(1, textRows) + 1;
  }

  // Assistant entry: "◆" (1) + gap(1) leaves width - 2 for blocks, plus marginBottom(1).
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
  const isMinimal = !expanded && options.chatDetail === "minimal";
  const isBalanced = !expanded && options.chatDetail === "balanced";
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
          rows: estimateToolCallRows(item.toolCall, innerWidth, options),
        });
      } else if (item.kind === "text") {
        blocks.push({
          kind: "text",
          rows: estimateMarkdownRows(item.text, innerWidth, options),
        });
      } else if (item.kind === "steps") {
        blocks.push({
          kind: "steps",
          rows:
            item.steps.length === 0
              ? 0
              : Math.min(FROZEN_CHECKLIST_ROWS, item.steps.length + 1),
        });
      }
    }
  } else {
    if (isMinimal) {
      const summary = formatToolActivitySummary(entry.toolCalls);
      if (summary.length > 0) {
        blocks.push({
          kind: "tool_call",
          rows: wrapTextInkCompat(`✓ ${summary}`, innerWidth).length,
        });
      }
    }

    for (let i = 0; i < entry.blocks.length; i += 1) {
      const block = entry.blocks[i]!;
      if (block.kind === "thought") {
        const trimmed = block.text.trim();
        if (trimmed.length > 0 && !isMinimal) {
          let rows = wrapTextInkCompat("· Thinking…", innerWidth).length;
          for (const line of trimmed.split(/\r?\n/)) {
            if (line.length > 0) {
              rows += wrapTextInkCompat(line, thoughtWidth).length;
            }
          }
          blocks.push({ kind: "thought", rows });
        }
      } else if (block.kind === "text") {
        const blockText =
          options.stripChoices && i === lastTextBlockIdx
            ? stripTrailingNumberedChoices(block.text)
            : block.text;
        if (blockText.length > 0) {
          blocks.push({
            kind: "text",
            rows: estimateMarkdownRows(blockText, innerWidth, options),
          });
        }
      } else if (block.kind === "steps") {
        blocks.push({
          kind: "steps",
          rows:
            block.steps.length === 0
              ? 0
              : Math.min(FROZEN_CHECKLIST_ROWS, block.steps.length + 1),
        });
      } else if (block.kind === "tool_call" && !isMinimal) {
        const tc = toolMap.get(block.toolCallId);
        if (tc && !isHiddenToolCall(tc)) {
          blocks.push({
            kind: "tool_call",
            rows: estimateToolCallRows(tc, innerWidth, options),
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
            rows: estimateToolCallRows(tc, innerWidth, options),
          });
        }
      }
    }
  }

  let contentRows = 0;
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const item = blocks[idx]!;
    const prev = idx > 0 ? blocks[idx - 1] : undefined;
    const needsGap =
      prev !== undefined && !(prev.kind === "tool_call" && item.kind === "tool_call");
    if (needsGap) {
      contentRows += 1;
    }
    contentRows += item.rows;
  }

  const timestampRows =
    entry.timestamp !== undefined && formatMessageTime(entry.timestamp).length > 0 ? 1 : 0;

  return Math.max(1, contentRows) + timestampRows + 1;
}

function buildEntryCacheKey(width: number, options: EstimateEntryOptions): string {
  return `${width}:${options.chatDetail}:${options.transcriptExpanded ? 1 : 0}:${options.fileIcons}:${options.stripChoices}:${options.hyperlinksEnabled ? 1 : 0}:${options.workspaceRoot ?? ""}`;
}

/**
 * Store an actual Yoga-measured row height (including marginBottom) for a mounted entry
 * so future spacer calculations match its rendered height without drift.
 */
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

/**
 * Compute the sliced visible entry window `[startIndex, endIndex)` and top/bottom spacer
 * heights for `ChatStream`. Bypasses virtualization when `entries.length <= 12`.
 */
export function computeVirtualWindow(
  entries: readonly TranscriptEntry[],
  params: VirtualWindowParams,
): VirtualWindow {
  const n = entries.length;
  const safeWidth = Number.isFinite(params.width) && params.width > 0 ? Math.floor(params.width) : 80;
  const safeViewportHeight =
    Number.isFinite(params.viewportHeight) && params.viewportHeight > 0
      ? Math.floor(params.viewportHeight)
      : 0;
  const safeHeaderRows =
    Number.isFinite(params.headerRows) && params.headerRows > 0
      ? Math.floor(params.headerRows)
      : 0;
  const overscan = Math.max(0, params.overscanEntries ?? VIRTUAL_OVERSCAN_ENTRIES);

  if (n < VIRTUALIZATION_MIN_ENTRIES) {
    let totalEntryRows = 0;
    for (let i = 0; i < n; i += 1) {
      const entry = entries[i]!;
      const stripChoices =
        entry.hideNumberedChoices === true || (params.holdLastEntry && i === n - 1);
      totalEntryRows += getCachedEntryRows(
        entry,
        safeWidth,
        {
          chatDetail: params.chatDetail,
          fileIcons: params.fileIcons,
          stripChoices,
          workspaceRoot: params.workspaceRoot,
          hyperlinksEnabled: params.hyperlinksEnabled,
          transcriptExpanded: params.transcriptExpanded,
        },
        params.cache,
      );
    }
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
  for (let i = 0; i < n; i += 1) {
    const entry = entries[i]!;
    const stripChoices =
      entry.hideNumberedChoices === true || (params.holdLastEntry && i === n - 1);
    const rows = getCachedEntryRows(
      entry,
      safeWidth,
      {
        chatDetail: params.chatDetail,
        fileIcons: params.fileIcons,
        stripChoices,
        workspaceRoot: params.workspaceRoot,
        hyperlinksEnabled: params.hyperlinksEnabled,
        transcriptExpanded: params.transcriptExpanded,
      },
      params.cache,
    );
    offsets[i + 1] = offsets[i]! + rows;
  }

  const totalEntryRows = offsets[n]!;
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

  // First entry whose bottom edge extends past entryViewTop.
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

  // First entry whose top edge starts at or below entryViewBottom.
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

/**
 * Recompute `scrollTop` when toggling `transcriptExpanded` while scrolled up so the
 * top visible entry stays anchored at the top of the viewport.
 */
export function computeAnchoredScrollTop(
  entries: readonly TranscriptEntry[],
  params: Omit<VirtualWindowParams, "scrollTop" | "overscanEntries" | "transcriptExpanded"> & {
    scrollTop: number;
    prevExpanded: boolean;
    nextExpanded: boolean;
  },
): number {
  const n = entries.length;
  if (n === 0) return params.scrollTop;
  const safeWidth = Number.isFinite(params.width) && params.width > 0 ? Math.floor(params.width) : 80;
  const safeHeaderRows =
    Number.isFinite(params.headerRows) && params.headerRows > 0
      ? Math.floor(params.headerRows)
      : 0;
  const entryViewTop = Math.max(0, Math.floor(params.scrollTop) - safeHeaderRows);

  let prevOffset = 0;
  let anchorIndex = n - 1;
  let intraEntryOffset = 0;
  for (let i = 0; i < n; i += 1) {
    const entry = entries[i]!;
    const stripChoices =
      entry.hideNumberedChoices === true || (params.holdLastEntry && i === n - 1);
    const rows = getCachedEntryRows(
      entry,
      safeWidth,
      {
        chatDetail: params.chatDetail,
        fileIcons: params.fileIcons,
        stripChoices,
        workspaceRoot: params.workspaceRoot,
        hyperlinksEnabled: params.hyperlinksEnabled,
        transcriptExpanded: params.prevExpanded,
      },
      params.cache,
    );
    if (prevOffset + rows > entryViewTop) {
      anchorIndex = i;
      intraEntryOffset = entryViewTop - prevOffset;
      break;
    }
    prevOffset += rows;
  }

  let nextOffset = 0;
  for (let i = 0; i < anchorIndex; i += 1) {
    const entry = entries[i]!;
    const stripChoices =
      entry.hideNumberedChoices === true || (params.holdLastEntry && i === n - 1);
    nextOffset += getCachedEntryRows(
      entry,
      safeWidth,
      {
        chatDetail: params.chatDetail,
        fileIcons: params.fileIcons,
        stripChoices,
        workspaceRoot: params.workspaceRoot,
        hyperlinksEnabled: params.hyperlinksEnabled,
        transcriptExpanded: params.nextExpanded,
      },
      params.cache,
    );
  }
  return safeHeaderRows + nextOffset + intraEntryOffset;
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
      if (block.lang.length > 0) {
        lines.push(...wrapTextInkCompat(block.lang, codeWidth).map((line) => `  ${line}`));
      }
      for (const line of block.lines) {
        lines.push(...wrapTextInkCompat(line, codeWidth).map((row) => `  ${row}`));
      }
      continue;
    }

    if (block.kind === "table") {
      const layout = layoutMarkdownTable(
        block.headers,
        block.alignments,
        block.rows,
        innerWidth,
        (cell) => formatInlineLineText(cell, linkOpts),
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
      if (line.length === 0) continue;
      const visible = formatInlineLineText(line, linkOpts);
      if (visible.length > 0) {
        lines.push(...wrapTextInkCompat(visible, innerWidth));
      }
    }
  }

  return lines;
}

function renderEntryPlainLines(
  entry: TranscriptEntry,
  width: number,
  options: EstimateEntryOptions,
): string[] {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;

  if (entry.role === "user") {
    const displayText = options.stripChoices
      ? stripTrailingNumberedChoices(entry.text)
      : entry.text;
    const maxUserWidth = computeUserBubbleMaxWidth(safeWidth);
    const innerWidth = Math.max(1, maxUserWidth - 4);
    const body = displayText.length === 0 ? [] : wrapTextInkCompat(displayText, innerWidth);
    const lines = ["", ...body, ""];
    const timeLabel = entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";
    if (timeLabel.length > 0) lines.push(timeLabel);
    lines.push("");
    return lines;
  }

  if (entry.role === "system") {
    const displayText = options.stripChoices
      ? stripTrailingNumberedChoices(entry.text)
      : entry.text;
    const innerWidth = Math.max(1, safeWidth - 2);
    const wrapped = displayText.length === 0 ? [""] : wrapTextInkCompat(displayText, innerWidth);
    const gutter = entry.tone === "error" ? "✗" : "·";
    const lines = wrapped.map((line, i) => `${i === 0 ? gutter : " "} ${line}`);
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
  const isMinimal = !expanded && options.chatDetail === "minimal";
  const isBalanced = !expanded && options.chatDetail === "balanced";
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
        blocks.push({
          kind: "tool_call",
          lines: wrapTextInkCompat(item.summary, innerWidth) });
      } else if (item.kind === "tool_call") {
        const label =
          item.toolCall.subagent?.role ??
          item.toolCall.summary ??
          (item.toolCall.title || item.toolCall.name);
        blocks.push({
          kind: "tool_call",
          lines: wrapTextInkCompat(label, innerWidth) });
      } else if (item.kind === "text") {
        blocks.push({ kind: "text", lines: extractMarkdownPlainLines(item.text, innerWidth, options) });
      } else if (item.kind === "steps" && item.steps.length > 0) {
        blocks.push({ kind: "steps", lines: item.steps.map((s) => s.title) });
      }
    }
  } else {
    if (isMinimal) {
      const summary = formatToolActivitySummary(entry.toolCalls);
      if (summary.length > 0) {
        blocks.push({
          kind: "tool_call",
          lines: wrapTextInkCompat(`${toolActivityMark(entry.toolCalls)} ${summary}`, innerWidth),
        });
      }
    }
    for (let i = 0; i < entry.blocks.length; i += 1) {
      const block = entry.blocks[i]!;
      if (block.kind === "thought") {
        const trimmed = block.text.trim();
        if (trimmed.length > 0 && !isMinimal) {
          const thoughtLines = [...wrapTextInkCompat("· Thinking…", innerWidth)];
          for (const line of trimmed.split(/\r?\n/)) {
            if (line.length > 0) {
              thoughtLines.push(...wrapTextInkCompat(line, thoughtWidth).map((l) => `  ${l}`));
            }
          }
          blocks.push({ kind: "thought", lines: thoughtLines });
        }
      } else if (block.kind === "text") {
        const blockText =
          options.stripChoices && i === lastTextBlockIdx
            ? stripTrailingNumberedChoices(block.text)
            : block.text;
        if (blockText.length > 0) {
          blocks.push({
            kind: "text",
            lines: extractMarkdownPlainLines(blockText, innerWidth, options),
          });
        }
      } else if (block.kind === "steps" && block.steps.length > 0) {
        blocks.push({ kind: "steps", lines: block.steps.map((s) => s.title) });
      } else if (block.kind === "tool_call" && !isMinimal) {
        const tc = toolMap.get(block.toolCallId);
        if (tc && !isHiddenToolCall(tc)) {
          const label = tc.subagent?.role ?? tc.summary ?? (tc.title || tc.name);
          blocks.push({
          kind: "tool_call",
          lines: wrapTextInkCompat(label, innerWidth) });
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
    idx === 0 ? `◆ ${line}` : line.length > 0 ? `  ${line}` : "",
  );
  const timeLabel = entry.timestamp !== undefined ? formatMessageTime(entry.timestamp) : "";
  if (timeLabel.length > 0) {
    prefixed.push(`  ${timeLabel}`);
  }
  prefixed.push("");
  return prefixed;
}

/**
 * Fallback plain-text row extraction for unmounted virtualized entries
 * (`i < window.startIndex || i >= window.endIndex`) intersecting `[startRow, endRow]`.
 */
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
    Number.isFinite(params.headerRows) && params.headerRows > 0
      ? Math.floor(params.headerRows)
      : 0;
  const n = entries.length;
  let rowCursor = safeHeaderRows;

  for (let i = 0; i < n; i += 1) {
    const entry = entries[i]!;
    const stripChoices =
      entry.hideNumberedChoices === true || (params.holdLastEntry && i === n - 1);
    const entryOpts: EstimateEntryOptions = {
      chatDetail: params.chatDetail,
      fileIcons: params.fileIcons,
      stripChoices,
      workspaceRoot: params.workspaceRoot,
      hyperlinksEnabled: params.hyperlinksEnabled,
      transcriptExpanded: params.transcriptExpanded,
    };
    const rows = getCachedEntryRows(entry, safeWidth, entryOpts, params.cache);
    const entryTop = rowCursor;
    const entryBottom = entryTop + rows - 1;
    rowCursor += rows;

    if (entryBottom < startRow) continue;
    if (entryTop > endRow) break;
    // Mounted entries are extracted from Yoga directly.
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
