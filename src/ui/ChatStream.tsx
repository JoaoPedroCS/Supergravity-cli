import React, { memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useBoxMetrics, useInput, useStdin, useStdout, type DOMElement } from "ink";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import { subscribeSgrMouse } from "./mouse-events.js";
import { extractSgrMouseWheelEvents } from "./terminal.js";
import {
  extractContentRowsFromViewport,
  extractVisibleRowsFromViewport,
  type SelectionOverlaySlice,
  type ViewportLine,
  getSelectionOverlaySlices,
  useChatMouseSelection,
} from "./chat-selection.js";
import type { AnimationClock } from "./animation-clock.js";
import type { TranscriptEntry } from "../types/acp.js";
import {
  supportsHyperlinks,
  type LinkRenderOptions,
} from "./chat-markdown.js";
import {
  computeUserBubbleMaxWidth,
  TranscriptEntryView,
} from "./ChatEntryView.js";
import {
  computeVirtualWindow,
  entryRowOffset,
  extractUnmountedVirtualRows,
  recordMeasuredEntryHeight,
  type EntryHeightCache,
} from "./chat-virtual.js";
import { cellWidth } from "./text-layout.js";
import { getAbsoluteBoxRect } from "./layout-rect.js";
import type { Match } from "./transcript-search.js";
import { keyHints } from "./shortcuts.js";

export { stripTrailingNumberedChoices } from "./chat-markdown.js";
export { computeUserBubbleMaxWidth, formatToolActivitySummary } from "./ChatEntryView.js";
export {
  classifyToolCallCategory,
  resolveToolCallPillStyle,
  type ToolCallCategory,
  type ToolCallPillStyle,
} from "./ToolCallRow.js";

/** Lines scrolled per mouse wheel notch. */
const MOUSE_WHEEL_STEP = 3;
/** Below this many rows the transcript is hidden rather than shown as a sliver. */
const MIN_VISIBLE_CHAT_ROWS = 3;

export interface ChatStreamHandle {
  getScroll(): ScrollAnchor | null;
  setScroll(anchor: ScrollAnchor | null): void;
  scrollToEntry(entryId: string, line: number): void;
  viewEnd(): { index: number; prefix?: string };
}

export interface ScrollAnchor {
  entryId: string;
  rowOffset: number;
}

function elementChildren(node: DOMElement): DOMElement[] {
  return node.childNodes.filter((child): child is DOMElement => child.nodeName !== "#text");
}

/** The mounted entry that holds content row `row`, and how far into it that row is. */
function findScrollAnchor(
  contentNode: DOMElement,
  entries: readonly TranscriptEntry[],
  firstEntryNodeIndex: number,
  row: number,
): ScrollAnchor | null {
  const nodes = elementChildren(contentNode);
  let anchor: ScrollAnchor | null = null;
  for (let i = 0; i < entries.length; i += 1) {
    const yoga = nodes[firstEntryNodeIndex + i]?.yogaNode;
    if (!yoga) continue;
    const top = Math.round(yoga.getComputedTop());
    if (top > row) break;
    anchor = { entryId: entries[i]!.id, rowOffset: row - top };
  }
  return anchor;
}

/** The content row of `anchor` in the current layout, or null when its entry is unmounted. */
function locateScrollAnchor(
  contentNode: DOMElement,
  entries: readonly TranscriptEntry[],
  firstEntryNodeIndex: number,
  anchor: ScrollAnchor,
): number | null {
  const index = entries.findIndex((entry) => entry.id === anchor.entryId);
  if (index === -1) return null;
  const yoga = elementChildren(contentNode)[firstEntryNodeIndex + index]?.yogaNode;
  if (!yoga) return null;
  const height = Math.round(yoga.getComputedHeight());
  return Math.round(yoga.getComputedTop()) + Math.min(anchor.rowOffset, Math.max(0, height - 1));
}

/**
 * Rows at the top of the viewport that show only the bottom border (and timestamp) of a
 * prompt bubble whose text is scrolled out. The bubble is the first child of a user entry
 * (ChatEntryView's layout).
 */
function countOrphanBubbleRows(
  contentNode: DOMElement,
  entries: readonly TranscriptEntry[],
  firstEntryNodeIndex: number,
  offsetTop: number,
): number {
  const nodes = elementChildren(contentNode);
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]!.role !== "user") continue;
    const entryNode = nodes[firstEntryNodeIndex + i];
    const bubble = entryNode && elementChildren(entryNode)[0];
    if (!entryNode?.yogaNode || !bubble?.yogaNode) continue;
    const top = Math.round(entryNode.yogaNode.getComputedTop());
    const bubbleBottom = top + Math.round(bubble.yogaNode.getComputedHeight()) - 1;
    if (bubbleBottom === offsetTop) {
      return top + Math.round(entryNode.yogaNode.getComputedHeight()) - offsetTop;
    }
  }
  return 0;
}

/** Retain the mapping from joined text to rendered cells, including soft wraps. */
function joinedRows(rows: Map<number, ViewportLine>) {
  const starts: Array<{ row: number; start: number; col: number; text: string }> = [];
  let joined = "";
  for (const [row, line] of rows) {
    const text = line.text.trimStart();
    starts.push({ row, start: joined.length, col: cellWidth(line.text.slice(0, line.text.length - text.length)), text });
    joined += text + (line.joinNext ?? "\n");
  }
  return { joined, starts };
}

/** Search the laid-out block only, so another call with the same output cannot claim a hit. */
function locateMatch(
  viewport: DOMElement | null, content: DOMElement, block: DOMElement, match: Match,
): SelectionOverlaySlice {
  const rect = getAbsoluteBoxRect(block)!;
  const top = Math.round(rect.top - getAbsoluteBoxRect(content)!.top);
  const fallback = { row: top, col: 0, text: "" };
  if (!match.needle || rect.height < 1) return fallback;
  const rows = extractContentRowsFromViewport(viewport, top, top + rect.height - 1);
  const { joined, starts } = joinedRows(rows);
  const lower = joined.toLowerCase();
  let found = lower.indexOf(match.needle);
  for (let n = 0; n < match.occurrence && found >= 0; n++) {
    found = lower.indexOf(match.needle, found + match.needle.length);
  }
  if (found < 0) return fallback;
  const line = starts.findLast((item) => item.start <= found)!;
  const offset = found - line.start;
  const col = line.col + cellWidth(line.text.slice(0, offset));
  // A hit split across rows gets only the marker.
  const text = offset + match.needle.length <= line.text.length
    ? line.text.slice(offset, offset + match.needle.length) : "";
  return { row: line.row, col, text };
}

export interface ChatStreamProps {
  ref?: React.Ref<ChatStreamHandle>;
  match?: Match;
  expansionOverrides?: ReadonlyMap<string, boolean>;
  entries: TranscriptEntry[];
  activeTurn: TranscriptEntry | null;
  hideTrailingChoices: boolean;
  /** Optional node rendered at the very top of the scrollable transcript (e.g. non-sticky header). */
  headerNode?: React.ReactNode;
  /** Whether PageUp/PageDown (and mouse wheel when enabled) scroll the transcript. */
  scrollKeysActive?: boolean;
  /** Whether SGR mouse-wheel scrolling is active (disabled with `--no-mouse`). */
  mouseScrollActive?: boolean;
  /** Workspace root used to display `file://` links as relative paths. */
  workspaceRoot?: string;
  /** Override OSC 8 hyperlink support detection (defaults to terminal env check). */
  hyperlinksEnabled?: boolean;
  /** File-type icon style for tool-call paths (default `unicode`). */
  fileIcons?: FileIconMode;
  /** `minimal` / `balanced` / `detailed` transcript detail level (default `detailed`). */
  chatDetail?: ChatDetail;
  /** Per-session `Ctrl+O` in-place expansion of collapsed thoughts, actions, and diffs. */
  transcriptExpanded?: boolean;
  /** Optional animation clock override (primarily for tests). */
  clock?: AnimationClock;
  /** Optional terminal column override from `<App />` so resize reflows on the first frame. */
  columns?: number;
  /** Called with extracted plain text when the user completes a mouse drag selection. */
  onCopySelection?: (text: string) => void;
}

/**
 * Render the whole transcript in a scrollable viewport that follows the tail while
 * streaming. PageUp/PageDown scroll; scrolling back to the bottom resumes following.
 * A pending `ask_question` turn has its trailing numbered choices hidden until the
 * picker is answered or dismissed (Esc restores them).
 */
export const ChatStream = memo(function ChatStream({
  ref,
  match,
  expansionOverrides,
  entries,
  activeTurn,
  hideTrailingChoices,
  headerNode,
  scrollKeysActive = true,
  mouseScrollActive = true,
  workspaceRoot,
  hyperlinksEnabled,
  fileIcons = "unicode",
  chatDetail = "detailed",
  transcriptExpanded = false,
  clock,
  columns,
  onCopySelection,
}: ChatStreamProps): React.JSX.Element {
  const visibleTranscriptEntries = useMemo(
    () => entries.filter((entry) => !entry.hidden),
    [entries],
  );
  const visibleActiveTurn = activeTurn && !activeTurn.hidden ? activeTurn : null;
  const linkOptions = useMemo<LinkRenderOptions>(
    () => ({
      workspaceRoot,
      hyperlinksEnabled: hyperlinksEnabled ?? supportsHyperlinks(),
      fileIcons,
      chatDetail,
    }),
    [workspaceRoot, hyperlinksEnabled, fileIcons, chatDetail],
  );
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const headerRef = useRef<DOMElement>(null);
  const viewport = useBoxMetrics(viewportRef);
  const content = useBoxMetrics(contentRef);
  const headerMetrics = useBoxMetrics(headerRef);
  const entryHeightCacheRef = useRef<EntryHeightCache>(new WeakMap());

  // null = follow the tail; otherwise the pinned top row of the viewport.
  const [pinnedTop, setPinnedTop] = useState<number | null>(null);
  // A newly submitted prompt always brings the view back to the tail.
  const lastUserEntryId = visibleTranscriptEntries.findLast((entry) => entry.role === "user")?.id;
  const [followedUserEntryId, setFollowedUserEntryId] = useState(lastUserEntryId);
  if (lastUserEntryId !== followedUserEntryId) {
    setFollowedUserEntryId(lastUserEntryId);
    setPinnedTop(null);
  }

  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const stdoutColumns = (stdout as { columns?: number } | undefined)?.columns ?? 80;
  const stdoutRows = (stdout as { rows?: number } | undefined)?.rows ?? 24;
  const contentWidth =
    columns !== undefined && columns > 0
      ? columns
      : viewport.hasMeasured && viewport.width > 0
        ? viewport.width
        : stdoutColumns;
  const viewportHeight =
    viewport.hasMeasured && viewport.height > 0 ? viewport.height : stdoutRows;
  const headerRows = headerNode && headerMetrics.hasMeasured ? headerMetrics.height : 0;
  const maxUserWidth = computeUserBubbleMaxWidth(contentWidth);
  const maxScroll = Math.max(0, content.height - viewport.height);
  const maxScrollRef = useRef(maxScroll);
  maxScrollRef.current = maxScroll;
  const offsetTop = pinnedTop === null ? maxScroll : Math.min(pinnedTop, maxScroll);
  const liveOffsetRef = useRef(offsetTop);
  liveOffsetRef.current = offsetTop;
  const rowsBelow = maxScroll - offsetTop;
  // The transcript when the view was pinned, to tell the reader that output arrived since.
  const [pinnedTranscript, setPinnedTranscript] = useState<{
    entryCount: number;
    activeTurn: TranscriptEntry | null;
  } | null>(null);
  if ((pinnedTop === null) !== (pinnedTranscript === null)) {
    setPinnedTranscript(
      pinnedTop === null
        ? null
        : { entryCount: visibleTranscriptEntries.length, activeTurn: visibleActiveTurn },
    );
  }
  const hasNewOutput =
    pinnedTranscript !== null &&
    (pinnedTranscript.entryCount !== visibleTranscriptEntries.length ||
      pinnedTranscript.activeTurn !== visibleActiveTurn);
  const scrollHint = ` ↓ ${rowsBelow} more lines${hasNewOutput ? " · new output" : ""} · ${keyHints("jumpLatest")} `;
  const virtualScrollTop = pinnedTop === null ? null : offsetTop;

  // Ink drops unrecognized CSI sequences (including SGR mouse reports) before `useInput`,
  // so observe mouse wheel events from `stdin` data events directly.
  useEffect(() => {
    if (!scrollKeysActive || !mouseScrollActive || !stdin) {
      return undefined;
    }
    return subscribeSgrMouse(stdin, (chunk) => {
      const events = extractSgrMouseWheelEvents(chunk);
      if (events.length === 0) {
        return;
      }
      const limit = maxScrollRef.current;
      let next = Math.min(liveOffsetRef.current, limit);
      for (const dir of events) {
        next =
          dir === "up"
            ? Math.max(0, next - MOUSE_WHEEL_STEP)
            : Math.min(limit, next + MOUSE_WHEEL_STEP);
      }
      liveOffsetRef.current = next;
      setPinnedTop(next >= limit ? null : next);
    });
  }, [stdin, scrollKeysActive, mouseScrollActive]);

  const lastEntry =
    visibleTranscriptEntries.length > 0
      ? visibleTranscriptEntries[visibleTranscriptEntries.length - 1]
      : undefined;
  const holdLastEntry =
    hideTrailingChoices &&
    visibleActiveTurn === null &&
    lastEntry !== undefined &&
    lastEntry.role === "assistant";

  const rowParams = {
    viewportHeight, headerRows, width: contentWidth, chatDetail, fileIcons, holdLastEntry,
    cache: entryHeightCacheRef.current, workspaceRoot, hyperlinksEnabled: linkOptions.hyperlinksEnabled,
    transcriptExpanded, expansionOverrides,
  };
  const expanded = (entry: TranscriptEntry) => expansionOverrides?.get(entry.id) ?? transcriptExpanded;

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow(visibleTranscriptEntries, {
        ...rowParams,
        scrollTop: virtualScrollTop,
      }),
    [
      visibleTranscriptEntries,
      viewportHeight,
      virtualScrollTop,
      headerRows,
      contentWidth,
      chatDetail,
      fileIcons,
      holdLastEntry,
      workspaceRoot,
      linkOptions.hyperlinksEnabled,
      transcriptExpanded,
      expansionOverrides,
    ],
  );
  const visibleEntries =
    virtualWindow.startIndex === 0 && virtualWindow.endIndex === visibleTranscriptEntries.length
      ? visibleTranscriptEntries
      : visibleTranscriptEntries.slice(virtualWindow.startIndex, virtualWindow.endIndex);
  const firstEntryNodeIndex = (headerNode ? 1 : 0) + (virtualWindow.topSpacerRows > 0 ? 1 : 0);
  const [orphanBubbleRows, setOrphanBubbleRows] = useState(0);
  useEffect(() => {
    const contentNode = contentRef.current;
    const rows = contentNode
      ? Math.min(
          viewportHeight,
          countOrphanBubbleRows(contentNode, visibleEntries, firstEntryNodeIndex, offsetTop),
        )
      : 0;
    if (rows !== orphanBubbleRows) setOrphanBubbleRows(rows);
  });
  // Keep the entry at the top of a scrolled-up view in place when a width, detail or
  // Ctrl+O change reflows every row above it.
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const layoutKey = `${contentWidth}|${chatDetail}|${transcriptExpanded}`;
  const anchoredLayoutKeyRef = useRef(layoutKey);
  useEffect(() => {
    const contentNode = contentRef.current;
    if (pinnedTop === null || !contentNode) {
      scrollAnchorRef.current = null;
      anchoredLayoutKeyRef.current = layoutKey;
      return;
    }
    const laidOut =
      Math.round(contentNode.yogaNode?.getComputedWidth() ?? 0) === contentWidth;
    const anchor = scrollAnchorRef.current;
    if (anchoredLayoutKeyRef.current !== layoutKey) {
      if (!laidOut) return;
      anchoredLayoutKeyRef.current = layoutKey;
      const top = anchor
        ? locateScrollAnchor(contentNode, visibleEntries, firstEntryNodeIndex, anchor)
        : null;
      if (top !== null && top !== pinnedTop) {
        // The measured content height still reflects the old width here; bound by the live layout.
        const liveMaxScroll = Math.max(
          0,
          Math.round(contentNode.yogaNode?.getComputedHeight() ?? 0) - viewport.height,
        );
        setPinnedTop(top >= liveMaxScroll ? null : top);
        return;
      }
    }
    scrollAnchorRef.current = findScrollAnchor(
      contentNode,
      visibleEntries,
      firstEntryNodeIndex,
      offsetTop,
    );
  });
  const matchRef = useRef<DOMElement>(null);
  const [mark, setMark] = useState<SelectionOverlaySlice | null>(null);
  const [jump, setJump] = useState<ScrollAnchor | null>(null);
  const mounted = visibleActiveTurn && !virtualWindow.bottomSpacerRows
    ? [...visibleEntries, visibleActiveTurn] : visibleEntries;

  function anchorAt(row: number): ScrollAnchor | null {
    if (!contentRef.current) return null;
    return findScrollAnchor(contentRef.current, mounted, firstEntryNodeIndex, row);
  }

  useImperativeHandle(ref, () => ({
    getScroll: () => pinnedTop === null ? null : anchorAt(offsetTop) ?? { entryId: "", rowOffset: offsetTop },
    setScroll(anchor) {
      setJump(anchor);
      if (!anchor) setPinnedTop(null);
    },
    scrollToEntry(entryId, line) {
      setJump({ entryId, rowOffset: line });
    },
    viewEnd() {
      if (pinnedTop === null) return { index: visibleTranscriptEntries.length };
      const end = offsetTop + viewportHeight - 2; // the last row holds the scroll hint
      const last = anchorAt(end);
      if (!last) return { index: -1 };
      const index = virtualWindow.startIndex + mounted.findIndex((entry) => entry.id === last.entryId);
      const rows = extractContentRowsFromViewport(viewportRef.current, end - last.rowOffset, end);
      return { index, prefix: joinedRows(rows).joined.toLowerCase() };
    },
  }));

  // A new hit or a change in wrapping requests a jump. Ordinary scrolling and
  // streaming updates leave the reader where they are.
  useLayoutEffect(() => {
    setMark(null);
    if (match) setJump({ entryId: match.entryId, rowOffset: 0 });
  }, [match?.key, match?.needle, contentWidth, expansionOverrides]);

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!jump || !node) return;
    const index = visibleTranscriptEntries.findIndex((entry) => entry.id === jump.entryId);
    const active = visibleActiveTurn?.id === jump.entryId;
    if (index < 0 && !active) {
      setPinnedTop(jump.entryId ? null : jump.rowOffset);
      setJump(null);
      return;
    }
    const local = mounted.findIndex((entry) => entry.id === jump.entryId);
    if (local < 0) {
      // Mount the estimated window first, then correct against the actual Yoga rows.
      const before = active ? visibleTranscriptEntries.length : index;
      setPinnedTop(Math.max(0, headerRows + entryRowOffset(visibleTranscriptEntries, before, rowParams) - 1));
      return;
    }
    const entryNode = elementChildren(node)[firstEntryNodeIndex + local];
    const top = locateScrollAnchor(node, mounted, firstEntryNodeIndex, jump);
    if (top === null || !entryNode?.yogaNode) return;
    if (match?.entryId === jump.entryId) {
      const hit = locateMatch(viewportRef.current, node, matchRef.current ?? entryNode, match);
      setMark(hit);
      setPinnedTop(Math.max(0, hit.row - 1));
    } else {
      setPinnedTop(top);
    }
    setJump(null);
  });

  const tooShort =
    viewport.hasMeasured && viewport.height < MIN_VISIBLE_CHAT_ROWS && maxScroll > 0;
  const maskedRows = tooShort ? viewport.height : orphanBubbleRows;

  // Record actual Yoga-measured heights of mounted entries so unmounting them into
  // topSpacerRows/bottomSpacerRows preserves row alignment without estimation drift.
  useEffect(() => {
    const contentNode = contentRef.current;
    if (!contentNode || !content.hasMeasured || visibleEntries.length === 0) {
      return;
    }
    const contentYogaWidth = contentNode.yogaNode
      ? Math.round(contentNode.yogaNode.getComputedWidth())
      : 0;
    if (contentYogaWidth !== contentWidth) {
      return;
    }
    const entryNodes = elementChildren(contentNode);
    for (let i = 0; i < visibleEntries.length; i += 1) {
      const child = entryNodes[firstEntryNodeIndex + i];
      const yoga = child?.yogaNode;
      if (!child || !yoga) continue;
      const height = Math.round(yoga.getComputedHeight());
      if (height <= 0 || Math.round(yoga.getComputedWidth()) <= 0) continue;
      const marginBottom =
        typeof child.style?.marginBottom === "number" ? child.style.marginBottom : 0;
      const entry = visibleEntries[i]!;
      const entryIndex = virtualWindow.startIndex + i;
      const stripChoices =
        entry.hideNumberedChoices === true ||
        (holdLastEntry && entryIndex === visibleTranscriptEntries.length - 1);
      recordMeasuredEntryHeight(
        entryHeightCacheRef.current,
        entry,
        contentWidth,
        {
          chatDetail,
          fileIcons,
          stripChoices,
          workspaceRoot,
          hyperlinksEnabled: linkOptions.hyperlinksEnabled,
          transcriptExpanded: expanded(entry),
        },
        height + marginBottom,
      );
    }
  }, [
    content.hasMeasured,
    content.height,
    visibleEntries,
    virtualWindow.startIndex,
    firstEntryNodeIndex,
    contentWidth,
    chatDetail,
    fileIcons,
    holdLastEntry,
    visibleTranscriptEntries.length,
    workspaceRoot,
    linkOptions.hyperlinksEnabled,
    transcriptExpanded,
    expansionOverrides,
  ]);

  const activeTurnCacheDep = virtualWindow.bottomSpacerRows > 0 ? null : visibleActiveTurn;
  const selectionCacheKey = useMemo(
    () => ({}),
    [
      offsetTop,
      entries,
      activeTurnCacheDep,
      contentWidth,
      viewportHeight,
      chatDetail,
      transcriptExpanded,
      expansionOverrides,
      fileIcons,
      hideTrailingChoices,
    ],
  );
  const { selection, visibleLines } = useChatMouseSelection({
    enabled: scrollKeysActive && mouseScrollActive,
    stdin,
    viewportRef,
    getVisibleLines: () =>
      extractVisibleRowsFromViewport(viewportRef.current).map((line, row) =>
        row < maskedRows ? { text: "" } : line,
      ),
    scrollOffset: offsetTop,
    getScrollOffset: () => liveOffsetRef.current,
    getFallbackContentRows: (startRow, endRow) =>
      extractUnmountedVirtualRows(
        visibleTranscriptEntries,
        rowParams,
        virtualWindow,
        startRow,
        endRow,
      ),
    onSelectCopy: onCopySelection,
    cacheKey: selectionCacheKey,
  });
  const maxOverlayRows = viewport.hasMeasured ? viewport.height : viewportHeight;
  const selectionSlices = useMemo(
    () =>
      selection
        ? getSelectionOverlaySlices(visibleLines, selection).filter(
            (slice) => slice.row >= maskedRows && slice.row < maxOverlayRows,
          )
        : [],
    [selection, visibleLines, maskedRows, maxOverlayRows],
  );

  const markRow = mark ? mark.row - offsetTop : -1;
  const showMark = match && mark && markRow >= maskedRows && markRow < maxOverlayRows;
  // During a jump the viewport ref still describes the preceding frame. Use
  // the text measured at the destination, not a slice of that stale viewport.
  const highlight = showMark && mark.text && !selection ? [{ ...mark, row: markRow }] : [];

  useInput(
    (_input, key) => {
      if (key.ctrl && (key.home || key.end)) {
        setPinnedTop(key.home && maxScroll > 0 ? 0 : null);
        return;
      }
      if (!key.pageUp && !key.pageDown) {
        return;
      }
      const page = Math.max(1, viewport.height - 2);
      if (key.pageUp) {
        setPinnedTop(Math.max(0, offsetTop - page));
        return;
      }
      const nextTop = offsetTop + page;
      setPinnedTop(nextTop >= maxScroll ? null : nextTop);
    },
    { isActive: scrollKeysActive },
  );

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      overflow="hidden"
    >
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        overflow="hidden"
      >
        <Box
          ref={viewportRef}
          flexDirection="column"
          flexGrow={1}
          flexShrink={1}
          minHeight={0}
          overflow="hidden"
          contentOffsetY={offsetTop}
        >
          <Box ref={contentRef} flexDirection="column" flexShrink={0}>
            {headerNode ? (
              <Box ref={headerRef} flexDirection="column" flexShrink={0}>
                {headerNode}
              </Box>
            ) : null}
            {virtualWindow.topSpacerRows > 0 ? (
              <Box height={virtualWindow.topSpacerRows} flexShrink={0} />
            ) : null}
            {visibleEntries.map((entry, offset) => {
              const index = virtualWindow.startIndex + offset;
              return (
                <TranscriptEntryView
                  key={entry.id}
                  entry={entry}
                  stripChoices={
                    entry.hideNumberedChoices === true ||
                    (holdLastEntry && index === visibleTranscriptEntries.length - 1)
                  }
                  linkOptions={linkOptions}
                  clock={clock}
                  maxUserWidth={entry.role === "user" ? maxUserWidth : undefined}
                  contentWidth={contentWidth}
                  transcriptExpanded={expanded(entry)}
                  matchBlock={match?.entryId === entry.id ? match.block : undefined}
                  matchRef={matchRef}
                />
              );
            })}
            {virtualWindow.bottomSpacerRows > 0 ? (
              <Box height={virtualWindow.bottomSpacerRows} flexShrink={0} />
            ) : null}
            {visibleActiveTurn ? (
              <TranscriptEntryView
                key={visibleActiveTurn.id}
                entry={visibleActiveTurn}
                stripChoices={
                  hideTrailingChoices || visibleActiveTurn.hideNumberedChoices === true
                }
                isStreaming={true}
                linkOptions={linkOptions}
                clock={clock}
                maxUserWidth={visibleActiveTurn.role === "user" ? maxUserWidth : undefined}
                contentWidth={contentWidth}
                transcriptExpanded={expanded(visibleActiveTurn)}
                matchBlock={match?.entryId === visibleActiveTurn.id ? match.block : undefined}
                matchRef={matchRef}
              />
            ) : null}
          </Box>
        </Box>
        {maskedRows > 0 ? (
          <Box position="absolute" top={0} left={0} width="100%" flexDirection="column">
            {Array.from({ length: maskedRows }, (_, row) => (
              <Text key={row}>{" ".repeat(contentWidth)}</Text>
            ))}
          </Box>
        ) : null}
        {showMark ? (
          <Box position="absolute" top={markRow} left={0}>
            <Text bold>▶</Text>
          </Box>
        ) : null}
        {[...selectionSlices, ...highlight].map((slice) => (
          <Box
            key={`sel-${slice.row}`}
            position="absolute"
            top={slice.row}
            left={slice.col}
          >
            <Text inverse>{slice.text}</Text>
          </Box>
        ))}
      </Box>
      {rowsBelow > 0 && !tooShort ? (
        <Box position="absolute" bottom={0} left={0} width="100%" height={1}>
          <Text wrap="truncate">
            <Text inverse>{scrollHint}</Text>
            {" ".repeat(Math.max(0, contentWidth - cellWidth(scrollHint)))}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
});
