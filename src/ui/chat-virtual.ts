import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import type { ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import {
  computeUserBubbleMaxWidth,
  formatMessageTime,
  formatToolActivitySummary,
  FROZEN_CHECKLIST_ROWS,
  isHiddenToolCall,
  outputPreviewLines,
  relativeToolPath,
  resolveToolCallPillStyle,
} from "./ChatEntryView.js";
import {
  formatInlineLineText,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
} from "./chat-markdown.js";
import { iconForPath } from "./file-icons.js";
import { wrapTextInkCompat } from "./chat-selection.js";
import { wrapCells } from "./text-layout.js";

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
      // Single border top + bottom = 2 rows; left/right border + paddingX(1) = 4 cols.
      const codeWidth = Math.max(1, innerWidth - 4);
      rows += 2;
      if (block.lang.length > 0) {
        rows += wrapTextInkCompat(block.lang, codeWidth).length;
      }
      for (const line of block.lines) {
        if (line.length > 0) {
          rows += wrapTextInkCompat(line, codeWidth).length;
        }
      }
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
  options: Pick<EstimateEntryOptions, "chatDetail" | "fileIcons" | "workspaceRoot">,
): number {
  const style = resolveToolCallPillStyle(toolCall, undefined, "none");
  const baseLabel = toolCall.title || toolCall.name;
  const label = toolCall.subagent?.role ?? toolCall.summary ?? baseLabel;
  const rawPaths = toolCall.diffPaths ?? toolCall.locations ?? [];
  const paths = rawPaths.map((p) => relativeToolPath(p, options.workspaceRoot));
  const pathLabel =
    paths.length > 0 ? `${paths[0]}${paths.length > 1 ? ` +${paths.length - 1}` : ""}` : undefined;
  const pathIcon = rawPaths.length > 0 ? iconForPath(rawPaths[0]!, options.fileIcons) : "";

  const headerParts = [
    `${style.statusIcon}${style.glyph ? ` ${style.glyph}` : ""} ${label}`,
  ];
  if (pathLabel && !(label.includes(pathLabel) || baseLabel.includes(pathLabel))) {
    headerParts.push(pathIcon ? `${pathIcon} ${pathLabel}` : pathLabel);
  }
  if (typeof toolCall.exitCode === "number" && toolCall.exitCode !== 0) {
    headerParts.push(`✗ exit ${toolCall.exitCode}`);
  }
  headerParts.push(`[${toolCall.status}]`);

  let rows = wrapCells(headerParts.join(" "), innerWidth).length;
  if (options.chatDetail === "detailed") {
    if (toolCall.summary !== undefined && baseLabel.length > 0) {
      rows += 1;
    }
    rows += outputPreviewLines(toolCall.rawOutput).length;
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
    const textRows = displayText.length === 0 ? 0 : wrapCells(displayText, innerWidth).length;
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
    const textRows = displayText.length === 0 ? 0 : wrapCells(displayText, innerWidth).length;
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

  const isFocused = options.chatDetail === "focused";
  const blocks: Array<{ kind: "thought" | "text" | "steps" | "tool_call"; rows: number }> = [];
  if (isFocused) {
    const summary = formatToolActivitySummary(entry.toolCalls);
    if (summary.length > 0) {
      blocks.push({
        kind: "tool_call",
        rows: wrapCells(`✓ ${summary}`, innerWidth).length,
      });
    }
  }

  for (let i = 0; i < entry.blocks.length; i += 1) {
    const block = entry.blocks[i]!;
    if (block.kind === "thought") {
      const trimmed = block.text.trim();
      if (trimmed.length > 0 && !isFocused) {
        let rows = wrapCells("· Thinking…", innerWidth).length;
        for (const line of trimmed.split(/\r?\n/)) {
          if (line.length > 0) {
            rows += wrapCells(line, thoughtWidth).length;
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
    } else if (block.kind === "tool_call" && !isFocused) {
      const tc = toolMap.get(block.toolCallId);
      if (tc && !isHiddenToolCall(tc)) {
        blocks.push({
          kind: "tool_call",
          rows: estimateToolCallRows(tc, innerWidth, options),
        });
      }
    }
  }

  if (!isFocused) {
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

function getCachedEntryRows(
  entry: TranscriptEntry,
  width: number,
  options: EstimateEntryOptions,
  cache: EntryHeightCache,
): number {
  const key = `${width}:${options.chatDetail}:${options.fileIcons}:${options.stripChoices}:${options.hyperlinksEnabled ? 1 : 0}:${options.workspaceRoot ?? ""}`;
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
