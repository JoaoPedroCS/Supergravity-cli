import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useBoxMetrics, useInput, useStdin, useStdout, type DOMElement } from "ink";
import type { ChatDetail, FileIconMode } from "../store/local-config.js";
import { subscribeSgrMouse } from "./mouse-events.js";
import { extractSgrMouseWheelEvents } from "./terminal.js";
import {
  extractVisibleRowsFromViewport,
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
  computeAnchoredScrollTop,
  computeVirtualWindow,
  extractUnmountedVirtualRows,
  recordMeasuredEntryHeight,
  type EntryHeightCache,
} from "./chat-virtual.js";
import { cellWidth } from "./text-layout.js";

export { stripTrailingNumberedChoices } from "./chat-markdown.js";
export {
  classifyToolCallCategory,
  computeUserBubbleMaxWidth,
  formatToolActivitySummary,
  outputPreviewLines,
  resolveToolCallPillStyle,
  type ToolCallCategory,
  type ToolCallPillStyle,
} from "./ChatEntryView.js";

/** Lines scrolled per mouse wheel notch. */
const MOUSE_WHEEL_STEP = 3;
/** Below this many rows the transcript is hidden rather than shown as a sliver. */
const MIN_VISIBLE_CHAT_ROWS = 3;

interface ScrollAnchor {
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
 * prompt bubble whose text is scrolled out, read from the last Yoga layout.
 */
function countOrphanBubbleRows(
  contentNode: DOMElement | null,
  userEntryNodeIndexes: readonly number[],
  offsetTop: number,
): number {
  if (!contentNode) return 0;
  const elements = elementChildren(contentNode);
  for (const index of userEntryNodeIndexes) {
    const entryNode = elements[index];
    const bubble = entryNode?.childNodes[0];
    if (!entryNode?.yogaNode || !bubble || bubble.nodeName === "#text" || !bubble.yogaNode) {
      continue;
    }
    const top = Math.round(entryNode.yogaNode.getComputedTop());
    const bubbleBottom = top + Math.round(bubble.yogaNode.getComputedHeight()) - 1;
    if (bubbleBottom === offsetTop) {
      return top + Math.round(entryNode.yogaNode.getComputedHeight()) - offsetTop;
    }
  }
  return 0;
}

export interface ChatStreamProps {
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
  const scrollHint = hasNewOutput
    ? ` ↓ ${rowsBelow} more lines · new output · Ctrl+End to follow `
    : ` ↓ ${rowsBelow} more lines · PgDn to scroll, Ctrl+End for latest `;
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

  // Anchor scroll on the top visible entry when toggling Ctrl+O while scrolled up.
  const prevExpandedRef = useRef(transcriptExpanded);
  useEffect(() => {
    const prevExpanded = prevExpandedRef.current;
    prevExpandedRef.current = transcriptExpanded;
    if (prevExpanded === transcriptExpanded || pinnedTop === null) {
      return;
    }
    const anchored = computeAnchoredScrollTop(visibleTranscriptEntries, {
      viewportHeight,
      headerRows,
      width: contentWidth,
      chatDetail,
      fileIcons,
      holdLastEntry:
        hideTrailingChoices &&
        visibleActiveTurn === null &&
        visibleTranscriptEntries.length > 0 &&
        visibleTranscriptEntries[visibleTranscriptEntries.length - 1]!.role === "assistant",
      cache: entryHeightCacheRef.current,
      workspaceRoot,
      hyperlinksEnabled: linkOptions.hyperlinksEnabled,
      scrollTop: pinnedTop,
      prevExpanded,
      nextExpanded: transcriptExpanded,
    });
    setPinnedTop(anchored);
  }, [transcriptExpanded]);

  const lastEntry =
    visibleTranscriptEntries.length > 0
      ? visibleTranscriptEntries[visibleTranscriptEntries.length - 1]
      : undefined;
  const holdLastEntry =
    hideTrailingChoices &&
    visibleActiveTurn === null &&
    lastEntry !== undefined &&
    lastEntry.role === "assistant";

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow(visibleTranscriptEntries, {
        viewportHeight,
        scrollTop: virtualScrollTop,
        headerRows,
        width: contentWidth,
        chatDetail,
        fileIcons,
        holdLastEntry,
        cache: entryHeightCacheRef.current,
        workspaceRoot,
        hyperlinksEnabled: linkOptions.hyperlinksEnabled,
        transcriptExpanded,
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
    ],
  );
  const visibleEntries =
    virtualWindow.startIndex === 0 && virtualWindow.endIndex === visibleTranscriptEntries.length
      ? visibleTranscriptEntries
      : visibleTranscriptEntries.slice(virtualWindow.startIndex, virtualWindow.endIndex);
  const firstEntryNodeIndex = (headerNode ? 1 : 0) + (virtualWindow.topSpacerRows > 0 ? 1 : 0);
  const orphanBubbleRows = Math.min(
    viewportHeight,
    countOrphanBubbleRows(
      contentRef.current,
      visibleEntries.flatMap((entry, i) =>
        entry.role === "user" ? [firstEntryNodeIndex + i] : [],
      ),
      offsetTop,
    ),
  );
  // Keep the entry at the top of a scrolled-up view in place when a width or detail change
  // reflows every row above it.
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const reanchorRef = useRef(false);
  useEffect(() => {
    reanchorRef.current = true;
  }, [contentWidth, chatDetail]);
  useEffect(() => {
    const contentNode = contentRef.current;
    const anchor = scrollAnchorRef.current;
    const reanchor = reanchorRef.current;
    reanchorRef.current = false;
    if (pinnedTop === null || !contentNode) {
      scrollAnchorRef.current = null;
      return;
    }
    if (reanchor && anchor) {
      const top = locateScrollAnchor(contentNode, visibleEntries, firstEntryNodeIndex, anchor);
      if (top !== null && top !== pinnedTop) {
        setPinnedTop(top);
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
          transcriptExpanded,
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
      fileIcons,
      hideTrailingChoices,
    ],
  );
  const { selection, visibleLines } = useChatMouseSelection({
    enabled: scrollKeysActive && mouseScrollActive,
    stdin,
    viewportRef,
    getVisibleLines: () => extractVisibleRowsFromViewport(viewportRef.current),
    scrollOffset: offsetTop,
    getScrollOffset: () => liveOffsetRef.current,
    getFallbackContentRows: (startRow, endRow) =>
      extractUnmountedVirtualRows(
        visibleTranscriptEntries,
        {
          viewportHeight,
          headerRows,
          width: contentWidth,
          chatDetail,
          fileIcons,
          holdLastEntry,
          cache: entryHeightCacheRef.current,
          workspaceRoot,
          hyperlinksEnabled: linkOptions.hyperlinksEnabled,
          transcriptExpanded,
        },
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
            (slice) => slice.row < maxOverlayRows,
          )
        : [],
    [selection, visibleLines, maxOverlayRows],
  );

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
                  transcriptExpanded={transcriptExpanded}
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
                transcriptExpanded={transcriptExpanded}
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
        {selectionSlices.map((slice) => (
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
