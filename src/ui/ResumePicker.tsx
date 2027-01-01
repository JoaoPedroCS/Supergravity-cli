import React, { useEffect, useMemo, useRef } from "react";
import { Box, Text } from "ink";
import { useSafeInput } from "./input-adapter.js";
import type { AbsolutePath, SessionId } from "../domain/ids.js";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import { fuzzyFilter } from "../util/fuzzy.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { useShowHints } from "./hint-preference.js";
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
import { useTerminalSize } from "./text-layout.js";
import { ScrollIndicators, useWindowedList } from "./use-windowed-list.js";
import { useTheme } from "./theme.js";
import { useSingleLineInput } from "./use-single-line-input.js";

export interface PastSessionSummary {
  sessionId: SessionId;
  cwd: AbsolutePath;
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
  localMeta?: SessionLocalMetaMap;
  filter?: string;
  rows?: number;
  columns?: number;
  onResume(sessionId: SessionId, cwd: AbsolutePath): void;
  onRetry?(): void;
  onClose(): void;
}

const CHROME_ROWS = 8;
const PURE_ENTER_RE = /^[\r\n]+$/;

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
  const rowWidth = Math.max(10, effectiveColumns - 6);
  const queryInput = useSingleLineInput({ initialValue: filter?.trim() ?? "", allowLeadingSpace: false });
  const query = queryInput.value;
  const retriedStateRef = useRef<ResumeListState | null>(null);
  useEffect(() => {
    if (listState.kind !== "error") {
      retriedStateRef.current = null;
    }
  }, [listState.kind]);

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
      if (queryInput.readValue().length > 0) {
        queryInput.clear();
      } else {
        onClose();
      }
    },
  });

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        nav.handleKey(input, key);
        return;
      }
      const isEnter = (key.return || PURE_ENTER_RE.test(input)) && key.eventType !== "repeat";
      const isCtrlR = Boolean(key.ctrl && input.toLowerCase() === "r" && key.eventType !== "repeat");
      if (listState.kind === "error" && (isEnter || isCtrlR)) {
        if (retriedStateRef.current !== listState) {
          retriedStateRef.current = listState;
          onRetry?.();
        }
        return;
      }
      if (listState.kind === "loading" && (isEnter || isCtrlR)) {
        return;
      }
      if (key.ctrl && !key.meta && !key.shift && (input === "p" || input === "n")) {
        if (isPopulated) {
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
      queryInput.handleKey(input, key);
    },
    {
      allowRepeat: true,
      onPaste: (text) => {
        queryInput.insertText(text);
      },
    },
  );
  const visible = items.slice(nav.windowStart, nav.windowStart + maxVisible);

  const countSuffix =
    listState.kind === "loading" || listState.kind === "error" ? "" : ` · ${items.length}/${candidates.length}`;

  const escHint = { keys: KEYS.esc, action: query ? "clear filter" : "back" };
  const filterHint = { keys: "Type", action: "to filter" };
  const footerHints =
    listState.kind === "error"
      ? [{ keys: `${KEYS.enter} / ${KEYS.ctrlR}`, action: "retry" }, escHint, filterHint]
      : listState.kind === "loading"
        ? [escHint, filterHint]
        : isEmpty
          ? [escHint]
          : [{ keys: KEYS.upDown, action: "navigate" }, { keys: KEYS.enter, action: "resume" }, escHint, filterHint];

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
        {!query ? (
          "Resume past session"
        ) : queryInput.parts.atEnd ? (
          `Resume past session · filter: ${query}▌${countSuffix}`
        ) : (
          <>
            {`Resume past session · filter: ${queryInput.parts.before}`}
            <Text inverse>{queryInput.parts.atCursor}</Text>
            {`${queryInput.parts.after}${countSuffix}`}
          </>
        )}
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
