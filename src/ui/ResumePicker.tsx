import { useShowHints } from "./hint-preference.js";
import React, { useEffect, useMemo, useRef } from "react";
import { Box, Text, useInput } from "ink";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import { fuzzyFilter } from "../util/fuzzy.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { KeyHints } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { SessionLabel } from "./SessionLabel.js";
import {
  computeDistinguishingIds,
  formatRelativeTime,
  formatResumeRow,
  parseUpdatedAtMs,
  sortPastSessions,
} from "./resume-list.js";
import { EXTERNAL_TURNS_NOTE } from "./slash-commands.js";
import { extractPrintableInput } from "./terminal.js";
import { useTerminalSize } from "./text-layout.js";
import { ScrollIndicators, useWindowedList } from "./use-windowed-list.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export interface PastSessionSummary {
  sessionId: string;
  cwd: string;
  title?: string;
  overrideTitle?: string;
  updatedAt?: string;
}

export type ResumeListState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "empty" }
  | { kind: "populated"; sessions: readonly PastSessionSummary[] };

export interface ResumePickerProps {
  listState: ResumeListState;
  /** Optional local per-session metadata overrides (`sessions.json`). */
  localMeta?: SessionLocalMetaMap;
  /** Initial title filter (`/resume <text>`); typing refines it. */
  filter?: string;
  rows?: number;
  columns?: number;
  onResume(sessionId: string, cwd: string): void;
  onRetry?(): void;
  onClose(): void;
}

// Border (2) + title (1) + spacers (2) + note/footer (2) + indicators (1).
const CHROME_ROWS = 8;
const PURE_ENTER_RE = /^[\r\n]+$/;

/** Dedicated `/resume` picker listing past sessions as `title · cwd`. */
export function ResumePicker({
  listState,
  localMeta,
  filter,
  rows,
  columns,
  onResume,
  onRetry,
  onClose,
}: ResumePickerProps): React.JSX.Element {
  const { accent, semantic } = useTheme();
  const { rows: effectiveRows, columns: effectiveColumns } = useTerminalSize(columns, rows);
  // Border (2) + padding (2) + cursor and gap (2) leave the width for one line.
  const rowWidth = Math.max(10, effectiveColumns - 6);
  const [query, readQuery, setQuery] = useChunkSafeState(filter?.trim() ?? "");
  // Prevent duplicate retry activations within the same stdin chunk before React re-renders.
  const retryPendingRef = useRef(false);
  useEffect(() => {
    retryPendingRef.current = false;
  }, [listState]);

  const pastSessions = listState.kind === "populated" ? listState.sessions : [];

  const candidates = useMemo(() => {
    const visibleSessions = sortPastSessions(
      pastSessions.filter((session) => localMeta?.[session.sessionId]?.role !== "builder"),
    );
    const idMap = computeDistinguishingIds(visibleSessions.map((session) => session.sessionId));
    const nowMs = Date.now();
    return visibleSessions.map((session) => {
      const display = resolveSessionDisplayTitle({
        sessionId: session.sessionId,
        title: session.title,
        overrideTitle: localMeta?.[session.sessionId]?.title ?? session.overrideTitle,
      });
      const updatedAtMs = parseUpdatedAtMs(session.updatedAt);
      return {
        session,
        color: resolveValidSessionColor(localMeta?.[session.sessionId]?.color),
        display: { ...display, text: stripTerminalControls(display.text) },
        relativeTime: formatRelativeTime(updatedAtMs, nowMs),
        idInfo: idMap.get(session.sessionId) ?? { label: stripTerminalControls(session.sessionId), widened: false },
        sanitizedCwd: stripTerminalControls(session.cwd),
      };
    });
  }, [pastSessions, localMeta]);
  const items = useMemo(
    () => fuzzyFilter(candidates, query.trim(), ({ display }) => display.text),
    [candidates, query],
  );

  const isPopulated = listState.kind === "populated" && candidates.length > 0;
  const isEmpty = listState.kind === "empty" || (listState.kind === "populated" && candidates.length === 0);

  const showHints = useShowHints();
  const maxVisible = Math.max(1, effectiveRows - CHROME_ROWS + (showHints ? 0 : 1));
  const nav = useWindowedList({
    itemCount: isPopulated ? items.length : 0,
    maxVisible,
    initialIndex: 0,
    listen: false,
    resetKey: query,
    onSelect: (index) => {
      const current = items[index];
      if (current) onResume(current.session.sessionId, current.session.cwd);
    },
    onCancel: () => {
      if (readQuery().length > 0) {
        setQuery("");
      } else {
        onClose();
      }
    },
  });

  useInput((input, key) => {
    if (key.escape) {
      nav.handleKey(input, key);
      return;
    }
    const isEnter = key.return || PURE_ENTER_RE.test(input);
    const isCtrlR = Boolean(key.ctrl && input.toLowerCase() === "r");
    if (listState.kind === "error" && (isEnter || isCtrlR)) {
      if (!retryPendingRef.current) {
        retryPendingRef.current = true;
        onRetry?.();
      }
      return;
    }
    if (listState.kind === "loading" && (isEnter || isCtrlR)) {
      return;
    }
    if (key.backspace || key.delete) {
      setQuery(readQuery().slice(0, -1));
      return;
    }
    if (key.ctrl || key.meta) {
      if (isPopulated && key.ctrl && (input === "p" || input === "n")) {
        nav.handleKey(input, key);
      }
      return;
    }
    if (key.upArrow || key.downArrow || key.pageUp || key.pageDown || key.home || key.end || isEnter) {
      if (isPopulated) {
        nav.handleKey(input, key.return ? key : { ...key, return: isEnter });
      }
      return;
    }
    const typed = extractPrintableInput(input);
    if (typed && (readQuery() || typed.trim())) {
      setQuery(readQuery() + typed);
    }
  });
  const visible = items.slice(nav.windowStart, nav.windowStart + maxVisible);

  const headerTitle = !query
    ? "Resume past session"
    : listState.kind === "loading" || listState.kind === "error"
      ? `Resume past session · filter: ${query}▌`
      : `Resume past session · filter: ${query}▌ · ${items.length}/${candidates.length}`;

  const footerHints =
    listState.kind === "error"
      ? [
          { keys: `${KEYS.enter} / ${KEYS.ctrlR}`, action: "retry" },
          { keys: KEYS.esc, action: query ? "clear filter" : "back" },
          { keys: "Type", action: "to filter" },
        ]
      : listState.kind === "loading"
        ? [
            { keys: KEYS.esc, action: query ? "clear filter" : "back" },
            { keys: "Type", action: "to filter" },
          ]
        : isEmpty
          ? [{ keys: KEYS.esc, action: query ? "clear filter" : "back" }]
          : [
              { keys: KEYS.upDown, action: "navigate" },
              { keys: KEYS.enter, action: "resume" },
              { keys: KEYS.esc, action: query ? "clear filter" : "back" },
              { keys: "Type", action: "to filter" },
            ];

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      borderStyle="round"
      borderColor={accent}
      paddingX={1}
    >
      <Text bold color={accent} wrap="truncate">
        {headerTitle}
      </Text>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden" marginTop={1}>
        {listState.kind === "loading" ? (
          <Text dimColor>Loading past sessions…</Text>
        ) : listState.kind === "error" ? (
          <Box flexDirection="column">
            <Text color={semantic.statusError} wrap="truncate">
              {`Failed to load past sessions: ${stripTerminalControls(listState.message)}`}
            </Text>
            <Text dimColor wrap="truncate">
              {`Press ${KEYS.enter} or ${KEYS.ctrlR} to retry`}
            </Text>
          </Box>
        ) : isEmpty ? (
          <Text dimColor>No past sessions</Text>
        ) : items.length === 0 ? (
          <Text dimColor>{`No past sessions matching "${query}"`}</Text>
        ) : (
          visible.map(({ session, display, color, relativeTime, idInfo, sanitizedCwd }, idx) => {
            const isSelected = nav.windowStart + idx === nav.selectedIndex;
            const pillPadding = color ? 2 : 0;
            const { titleText, metaText } = formatResumeRow({
              title: display.text,
              pillPadding,
              relativeTime,
              idInfo,
              cwd: sanitizedCwd,
              rowWidth,
            });
            return (
              <Box key={session.sessionId} flexDirection="row" gap={1}>
                <Text color={isSelected ? accent : undefined}>{isSelected ? "›" : " "}</Text>
                <SessionLabel
                  text={titleText}
                  color={color}
                  isPlaceholder={display.isPlaceholder}
                  selected={isSelected}
                />
                {metaText ? (
                  <Text dimColor wrap="truncate">
                    · {metaText}
                  </Text>
                ) : null}
              </Box>
            );
          })
        )}
        {isPopulated && items.length > 0 ? <ScrollIndicators above={nav.above} below={nav.below} /> : null}
      </Box>
      <Box flexShrink={0} marginTop={1} flexDirection="column">
        <Text dimColor wrap="truncate">
          {EXTERNAL_TURNS_NOTE}
        </Text>
        {showHints ? <KeyHints hints={footerHints} maxWidth={Math.max(0, effectiveColumns - 4)} /> : null}
      </Box>
    </Box>
  );
}
