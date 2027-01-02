import React, {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Box, Text, useBoxMetrics, useStdin, useStdout, type DOMElement } from "ink";
import { useSafeInput } from "./input-adapter.js";
import { useShowHints } from "./hint-preference.js";
import { noteRender } from "./app/render-observer.js";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import { subscribeSgrMouse } from "./mouse-events.js";
import { extractSgrMouseWheelEvents } from "./terminal.js";
import { type SelectionOverlaySlice, type ViewportLine, getSelectionOverlaySlices } from "./chat-selection-model.js";
import { extractContentRowsFromViewport, extractVisibleRowsFromViewport } from "./chat-selection-paint.js";
import { useChatMouseSelection } from "./use-chat-mouse-selection.js";
import type { AnimationClock } from "./animation-clock.js";
import type { TranscriptEntry } from "../types/acp.js";
import { supportsHyperlinks, type LinkRenderOptions } from "./chat-markdown.js";
import { computeUserBubbleMaxWidth, TranscriptEntryView } from "./ChatEntryView.js";
import {
  computeVirtualWindow,
  createMarkdownEstimateCache,
  entryRowOffset,
  extractUnmountedVirtualRows,
  recordMeasuredEntryHeight,
  type EntryHeightCache,
  type MarkdownEstimateCache,
} from "./chat-virtual.js";
import { cellWidth } from "./text-layout.js";
import { getAbsoluteBoxRect } from "./layout-rect.js";
import { Scrollbar } from "./Scrollbar.js";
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

const MOUSE_WHEEL_STEP = 3;
const MIN_VISIBLE_CHAT_ROWS = 3;

export interface ChatStreamHandle {
  getScroll(): ScrollAnchor | null;
  setScroll(anchor: ScrollAnchor | null): void;
  scrollToEntry(entryId: string, line: number): void;
  viewEnd(): { index: number; prefix?: string };
  contentWidth(): number;
}

export interface ScrollAnchor {
  entryId: string;
  rowOffset: number;
}

function elementChildren(node: DOMElement): DOMElement[] {
  return node.childNodes.filter((child): child is DOMElement => child.nodeName !== "#text");
}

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

function joinedRows(rows: Map<number, ViewportLine>) {
  const starts: Array<{ row: number; start: number; col: number; text: string }> = [];
  let joined = "";
  for (const [row, line] of rows) {
    const text = line.text.trimStart();
    starts.push({
      row,
      start: joined.length,
      col: cellWidth(line.text.slice(0, line.text.length - text.length)),
      text,
    });
    joined += text + (line.joinNext ?? "\n");
  }
  return { joined, starts };
}

function locateMatch(
  viewport: DOMElement | null,
  content: DOMElement,
  block: DOMElement,
  match: Match,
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
  const text =
    offset + match.needle.length <= line.text.length ? line.text.slice(offset, offset + match.needle.length) : "";
  return { row: line.row, col, text };
}

export interface ChatStreamProps {
  ref?: React.Ref<ChatStreamHandle>;
  match?: Match;
  expansionOverrides?: ReadonlyMap<string, boolean>;
  entries: TranscriptEntry[];
  activeTurn: TranscriptEntry | null;
  hideTrailingChoices: boolean;
  headerNode?: React.ReactNode;
  scrollKeysActive?: boolean;
  isScrollKeySuppressed?: () => boolean;
  mouseScrollActive?: boolean;
  workspaceRoot?: string;
  hyperlinksEnabled?: boolean;
  fileIcons?: FileIconMode;
  chatDetail?: ChatDetail;
  transcriptExpanded?: boolean;
  clock?: AnimationClock;
  columns?: number;
  onContentWidth?: (width: number) => void;
  onCopySelection?: (text: string) => void;
}

export const ChatStream = memo(function ChatStream({
  ref,
  match,
  expansionOverrides,
  entries,
  activeTurn,
  hideTrailingChoices,
  headerNode,
  scrollKeysActive = true,
  isScrollKeySuppressed,
  mouseScrollActive = true,
  workspaceRoot,
  hyperlinksEnabled,
  fileIcons = "unicode",
  chatDetail = "detailed",
  transcriptExpanded = false,
  clock,
  columns,
  onContentWidth,
  onCopySelection,
}: ChatStreamProps): React.JSX.Element {
  noteRender("chatStream");
  const visibleTranscriptEntries = useMemo(() => entries.filter((entry) => !entry.hidden), [entries]);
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
  const outerRef = useRef<DOMElement>(null);
  const viewportRef = useRef<DOMElement>(null);
  const contentRef = useRef<DOMElement>(null);
  const headerRef = useRef<DOMElement>(null);
  const outer = useBoxMetrics(outerRef);
  const viewport = useBoxMetrics(viewportRef);
  const content = useBoxMetrics(contentRef);
  const headerMetrics = useBoxMetrics(headerRef);
  const entryHeightCacheRef = useRef<EntryHeightCache>(new WeakMap());
  const markdownEstimateCacheRef = useRef<MarkdownEstimateCache>(createMarkdownEstimateCache());

  const [pinnedTop, setPinnedTop] = useState<number | null>(null);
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
  const outerWidth =
    columns !== undefined && columns > 0 ? columns : outer.hasMeasured && outer.width > 0 ? outer.width : stdoutColumns;
  const outerHeight = outer.hasMeasured && outer.height > 0 ? outer.height : stdoutRows;
  const viewportHeight = viewport.hasMeasured && viewport.height > 0 ? viewport.height : outerHeight;
  const headerRows = headerNode && headerMetrics.hasMeasured ? headerMetrics.height : 0;
  const maxScroll = Math.max(0, content.height - viewport.height);
  const offsetTop = pinnedTop === null ? maxScroll : Math.min(pinnedTop, maxScroll);
  const rowsBelow = maxScroll - offsetTop;
  const canReservePillRow = outerHeight > MIN_VISIBLE_CHAT_ROWS;
  const showScrollPill = rowsBelow > 0 && canReservePillRow;
  const tooShort = viewport.hasMeasured && viewport.height < MIN_VISIBLE_CHAT_ROWS && maxScroll > 0;
  const squeezed = viewport.hasMeasured && (viewport.height === 0 || tooShort);
  const scrollbarLayoutToken = useMemo(
    () => ({
      outerWidth,
      outerHeight,
      headerRows,
      visibleTranscriptEntries,
      visibleActiveTurn,
      chatDetail,
      fileIcons,
      hideTrailingChoices,
      workspaceRoot,
      hyperlinksEnabled: linkOptions.hyperlinksEnabled,
      transcriptExpanded,
      expansionOverrides,
    }),
    [
      outerWidth,
      outerHeight,
      headerRows,
      visibleTranscriptEntries,
      visibleActiveTurn,
      chatDetail,
      fileIcons,
      hideTrailingChoices,
      workspaceRoot,
      linkOptions.hyperlinksEnabled,
      transcriptExpanded,
      expansionOverrides,
    ],
  );
  const scrollbarLatchRef = useRef<{ token: object; reserved: boolean }>({
    token: scrollbarLayoutToken,
    reserved: false,
  });
  const committedScrollbarRef = useRef<{ token: object; reserved: boolean } | null>(null);
  if (scrollbarLatchRef.current.token !== scrollbarLayoutToken) {
    scrollbarLatchRef.current = { token: scrollbarLayoutToken, reserved: false };
  }
  const lastShowScrollbarRef = useRef(false);
  const measuredScrollbar =
    outerWidth >= 4 && viewport.hasMeasured && viewport.height > 0 && content.height > viewport.height && !tooShort;
  if (
    measuredScrollbar &&
    !squeezed &&
    committedScrollbarRef.current !== null &&
    committedScrollbarRef.current.token === scrollbarLayoutToken &&
    !committedScrollbarRef.current.reserved
  ) {
    scrollbarLatchRef.current.reserved = true;
  }
  const showScrollbar = squeezed
    ? lastShowScrollbarRef.current
    : measuredScrollbar || (outerWidth >= 4 && scrollbarLatchRef.current.reserved);
  lastShowScrollbarRef.current = showScrollbar;
  const contentWidth = showScrollbar ? Math.max(1, outerWidth - 1) : outerWidth;
  useLayoutEffect(() => {
    committedScrollbarRef.current = { token: scrollbarLayoutToken, reserved: showScrollbar };
  });
  useLayoutEffect(() => {
    onContentWidth?.(contentWidth);
  }, [contentWidth, onContentWidth]);
  const contentWidthRef = useRef(contentWidth);
  contentWidthRef.current = contentWidth;
  const maxUserWidth = computeUserBubbleMaxWidth(contentWidth);
  const scrollStateRef = useRef({
    pinnedTop,
    offsetTop,
    maxScroll,
    contentHeight: content.height,
    outerHeight,
    canReservePillRow,
  });
  scrollStateRef.current = {
    pinnedTop,
    offsetTop,
    maxScroll,
    contentHeight: content.height,
    outerHeight,
    canReservePillRow,
  };
  const liveOffsetRef = useRef(offsetTop);
  liveOffsetRef.current = offsetTop;
  const [pinnedTranscript, setPinnedTranscript] = useState<{
    entryCount: number;
    activeTurn: TranscriptEntry | null;
  } | null>(null);
  if ((pinnedTop === null) !== (pinnedTranscript === null)) {
    setPinnedTranscript(
      pinnedTop === null ? null : { entryCount: visibleTranscriptEntries.length, activeTurn: visibleActiveTurn },
    );
  }
  const hasNewOutput =
    pinnedTranscript !== null &&
    (pinnedTranscript.entryCount !== visibleTranscriptEntries.length ||
      pinnedTranscript.activeTurn !== visibleActiveTurn);
  const latest = useShowHints() ? ` · ${keyHints("jumpLatest")}` : "";
  const scrollHint = ` ↓ ${rowsBelow} more lines${hasNewOutput ? " · new output" : ""}${latest} `;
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
      const state = scrollStateRef.current;
      const scrolledViewport = state.canReservePillRow ? state.outerHeight - 1 : state.outerHeight;
      let pinned = state.pinnedTop !== null;
      let limit = pinned ? state.maxScroll : Math.max(0, state.contentHeight - scrolledViewport);
      let next = pinned ? Math.min(liveOffsetRef.current, limit) : limit;
      for (const dir of events) {
        if (!pinned) {
          if (dir !== "up" || state.maxScroll <= 0) {
            continue;
          }
          pinned = true;
          limit = Math.max(0, state.contentHeight - scrolledViewport);
          next = Math.max(0, limit - MOUSE_WHEEL_STEP);
          continue;
        }
        next = dir === "up" ? Math.max(0, next - MOUSE_WHEEL_STEP) : Math.min(limit, next + MOUSE_WHEEL_STEP);
      }
      if (!pinned) return;
      liveOffsetRef.current = next;
      setPinnedTop(next >= limit ? null : next);
    });
  }, [stdin, scrollKeysActive, mouseScrollActive]);

  const lastEntry =
    visibleTranscriptEntries.length > 0 ? visibleTranscriptEntries[visibleTranscriptEntries.length - 1] : undefined;
  const holdLastEntry =
    hideTrailingChoices && visibleActiveTurn === null && lastEntry !== undefined && lastEntry.role === "assistant";

  const rowParams = useMemo(
    () => ({
      viewportHeight,
      headerRows,
      width: contentWidth,
      chatDetail,
      fileIcons,
      holdLastEntry,
      cache: entryHeightCacheRef.current,
      markdownCache: markdownEstimateCacheRef.current,
      workspaceRoot,
      hyperlinksEnabled: linkOptions.hyperlinksEnabled,
      transcriptExpanded,
      expansionOverrides,
    }),
    [
      viewportHeight,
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
  const expanded = useCallback(
    (entry: TranscriptEntry) => expansionOverrides?.get(entry.id) ?? transcriptExpanded,
    [expansionOverrides, transcriptExpanded],
  );

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow(visibleTranscriptEntries, {
        ...rowParams,
        scrollTop: virtualScrollTop,
      }),
    [visibleTranscriptEntries, rowParams, virtualScrollTop],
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
      ? Math.min(viewportHeight, countOrphanBubbleRows(contentNode, visibleEntries, firstEntryNodeIndex, offsetTop))
      : 0;
    if (rows !== orphanBubbleRows) setOrphanBubbleRows(rows);
  });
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
    if (squeezed) {
      return;
    }
    const laidOut = Math.round(contentNode.yogaNode?.getComputedWidth() ?? 0) === contentWidth;
    const anchor = scrollAnchorRef.current;
    if (anchoredLayoutKeyRef.current !== layoutKey) {
      if (!laidOut) return;
      anchoredLayoutKeyRef.current = layoutKey;
      const top = anchor ? locateScrollAnchor(contentNode, visibleEntries, firstEntryNodeIndex, anchor) : null;
      if (top !== null && top !== pinnedTop) {
        // The measured content height still reflects the old width here; bound by the live layout.
        const liveMaxScroll = Math.max(0, Math.round(contentNode.yogaNode?.getComputedHeight() ?? 0) - viewport.height);
        setPinnedTop(top >= liveMaxScroll ? null : top);
        return;
      }
    }
    scrollAnchorRef.current = findScrollAnchor(contentNode, visibleEntries, firstEntryNodeIndex, offsetTop);
  });
  const matchRef = useRef<DOMElement>(null);
  const [mark, setMark] = useState<SelectionOverlaySlice | null>(null);
  const [jump, setJump] = useState<ScrollAnchor | null>(null);
  const mounted =
    visibleActiveTurn && !virtualWindow.bottomSpacerRows ? [...visibleEntries, visibleActiveTurn] : visibleEntries;

  function anchorAt(row: number): ScrollAnchor | null {
    if (!contentRef.current) return null;
    return findScrollAnchor(contentRef.current, mounted, firstEntryNodeIndex, row);
  }

  useImperativeHandle(ref, () => ({
    getScroll: () => (pinnedTop === null ? null : (anchorAt(offsetTop) ?? { entryId: "", rowOffset: offsetTop })),
    setScroll(anchor) {
      setJump(anchor);
      if (!anchor) setPinnedTop(null);
    },
    scrollToEntry(entryId, line) {
      setJump({ entryId, rowOffset: line });
    },
    viewEnd() {
      if (pinnedTop === null) return { index: visibleTranscriptEntries.length };
      const end = offsetTop + viewportHeight - 1;
      const last = anchorAt(end);
      if (!last) return { index: -1 };
      const index = virtualWindow.startIndex + mounted.findIndex((entry) => entry.id === last.entryId);
      const rows = extractContentRowsFromViewport(viewportRef.current, end - last.rowOffset, end);
      return { index, prefix: joinedRows(rows).joined.toLowerCase() };
    },
    contentWidth: () => contentWidthRef.current,
  }));

  const matchEntryId = match?.entryId;
  const matchKey = match?.key;
  const matchNeedle = match?.needle;
  useLayoutEffect(() => {
    void matchKey;
    void matchNeedle;
    void contentWidth;
    void expansionOverrides;
    setMark(null);
    if (matchEntryId !== undefined) setJump({ entryId: matchEntryId, rowOffset: 0 });
  }, [matchEntryId, matchKey, matchNeedle, contentWidth, expansionOverrides]);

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

  const maskedRows = tooShort ? viewport.height : orphanBubbleRows;

  useEffect(() => {
    const contentNode = contentRef.current;
    if (!contentNode || !content.hasMeasured || content.height <= 0 || visibleEntries.length === 0) {
      return;
    }
    const contentYogaWidth = contentNode.yogaNode ? Math.round(contentNode.yogaNode.getComputedWidth()) : 0;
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
      const marginBottom = typeof child.style?.marginBottom === "number" ? child.style.marginBottom : 0;
      const entry = visibleEntries[i]!;
      const entryIndex = virtualWindow.startIndex + i;
      const stripChoices =
        entry.hideNumberedChoices === true || (holdLastEntry && entryIndex === visibleTranscriptEntries.length - 1);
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
    expanded,
  ]);

  const activeTurnCacheDep = virtualWindow.bottomSpacerRows > 0 ? null : visibleActiveTurn;
  const selectionCacheKey = useMemo(
    () => ({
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
    }),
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
      extractVisibleRowsFromViewport(viewportRef.current).map((line, row) => (row < maskedRows ? { text: "" } : line)),
    scrollOffset: offsetTop,
    getScrollOffset: () => liveOffsetRef.current,
    getFallbackContentRows: (startRow, endRow) =>
      extractUnmountedVirtualRows(visibleTranscriptEntries, rowParams, virtualWindow, startRow, endRow),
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

  useSafeInput(
    (_input, key) => {
      if (key.ctrl && (key.home || key.end)) {
        setPinnedTop(key.home && maxScroll > 0 ? 0 : null);
        return;
      }
      if (!key.pageUp && !key.pageDown) {
        return;
      }
      if (key.pageUp) {
        if (pinnedTop === null) {
          if (maxScroll <= 0) return;
          const scrolledViewport = canReservePillRow ? outerHeight - 1 : outerHeight;
          const scrolledMax = Math.max(0, content.height - scrolledViewport);
          const page = Math.max(1, scrolledViewport - 2);
          setPinnedTop(Math.max(0, Math.min(maxScroll - 1, scrolledMax - page)));
          return;
        }
        const page = Math.max(1, viewport.height - 2);
        setPinnedTop(Math.max(0, offsetTop - page));
        return;
      }
      const page = Math.max(1, viewport.height - 2);
      const nextTop = offsetTop + page;
      setPinnedTop(nextTop >= maxScroll ? null : nextTop);
    },
    {
      isActive: scrollKeysActive,
      onPaste: "ignore",
      allowRepeat: true,
      ...(isScrollKeySuppressed ? { isSuppressed: isScrollKeySuppressed } : {}),
    },
  );

  return (
    <Box ref={outerRef} flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden">
      <Box flexDirection="row" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden">
        <Box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden">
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
              {virtualWindow.topSpacerRows > 0 ? <Box height={virtualWindow.topSpacerRows} flexShrink={0} /> : null}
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
                  stripChoices={hideTrailingChoices || visibleActiveTurn.hideNumberedChoices === true}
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
            <Box key={`sel-${slice.row}`} position="absolute" top={slice.row} left={slice.col}>
              <Text inverse>{slice.text}</Text>
            </Box>
          ))}
        </Box>
        {showScrollbar ? (
          tooShort || !measuredScrollbar ? (
            <Box width={1} flexShrink={0} />
          ) : (
            <Scrollbar total={content.height} viewport={viewport.height} offset={offsetTop} />
          )
        ) : null}
      </Box>
      {showScrollPill ? (
        <Box height={1} flexShrink={0} width="100%" overflow="hidden">
          <Text wrap="truncate">
            <Text inverse>{scrollHint}</Text>
            {" ".repeat(Math.max(0, outerWidth - cellWidth(scrollHint)))}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
});
