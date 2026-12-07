import React, { useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { SessionLabel } from "./SessionLabel.js";
import { EXTERNAL_TURNS_NOTE } from "./slash-commands.js";
import { adjustScrollWindow, truncateText } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";

export interface PastSessionSummary {
  sessionId: string;
  cwd: string;
  title?: string;
  overrideTitle?: string;
  updatedAt?: string;
}

export interface ResumePickerProps {
  pastSessions: PastSessionSummary[];
  /** Optional local per-session metadata overrides (`sessions.json`). */
  localMeta?: SessionLocalMetaMap;
  /** Optional case-insensitive title filter (`/resume <text>`). */
  filter?: string;
  /** Whether `session/list` is still in flight. */
  loading: boolean;
  rows?: number;
  columns?: number;
  onResume(sessionId: string, cwd: string): void;
  onClose(): void;
}

// Border (2) + title (1) + spacer (1) + spacer (1) + note (1) + footer (1).
const CHROME_ROWS = 7;

/** Dedicated `/resume` picker listing past sessions as `title · cwd`. */
export function ResumePicker({
  pastSessions,
  localMeta,
  filter,
  loading,
  rows,
  columns,
  onResume,
  onClose,
}: ResumePickerProps): React.JSX.Element {
  const { accent } = useTheme();
  const windowSize = useWindowSize();
  const effectiveRows = rows ?? windowSize.rows;
  const effectiveColumns = columns ?? windowSize.columns;
  // Border (2) + padding (2) + cursor and gap (2) leave the width for one line.
  const rowWidth = Math.max(10, effectiveColumns - 6);
  const normalizedFilter = filter?.trim() ?? "";
  const needle = normalizedFilter.toLowerCase();

  const items = useMemo(() => {
    return pastSessions
      .map((session) => ({
        session,
        display: resolveSessionDisplayTitle({
          sessionId: session.sessionId,
          title: session.title,
          overrideTitle:
            localMeta?.[session.sessionId]?.title ?? session.overrideTitle,
        }),
      }))
      .filter(
        ({ display }) => !needle || display.text.toLowerCase().includes(needle),
      );
  }, [pastSessions, localMeta, needle]);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [windowStart, setWindowStart] = useState(0);
  const maxVisible = Math.max(1, effectiveRows - CHROME_ROWS);
  const clamped =
    items.length > 0
      ? Math.min(Math.max(selectedIndex, 0), items.length - 1)
      : 0;
  const start = adjustScrollWindow(
    windowStart,
    clamped,
    items.length,
    maxVisible,
  );

  useInput((_input, key) => {
    if (key.escape) {
      onClose();
      return;
    }
    if (items.length === 0) {
      return;
    }
    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      const next = (clamped + delta + items.length) % items.length;
      setSelectedIndex(next);
      setWindowStart(adjustScrollWindow(start, next, items.length, maxVisible));
      return;
    }
    if (key.return) {
      const current = items[clamped];
      if (current) {
        onResume(current.session.sessionId, current.session.cwd);
      }
    }
  });

  const visible = items.slice(start, start + maxVisible);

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
        {normalizedFilter
          ? `Resume Past Session (filter: "${normalizedFilter}")`
          : "Resume Past Session"}
      </Text>
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        overflow="hidden"
        marginTop={1}
      >
        {items.length === 0 ? (
          <Text dimColor>
            {loading
              ? "Loading past sessions…"
              : normalizedFilter
                ? `No past sessions matching "${normalizedFilter}"`
                : "No past sessions"}
          </Text>
        ) : (
          visible.map(({ session, display }, idx) => {
            const isSelected = start + idx === clamped;
            const pillPadding = resolveValidSessionColor(
              localMeta?.[session.sessionId]?.color,
            )
              ? 2
              : 0;
            // " " gap + "· " prefix take 3 columns when a cwd is shown.
            const titleBudget = Math.max(
              6,
              Math.min(
                Array.from(display.text).length + pillPadding,
                Math.ceil(rowWidth * 0.6),
              ),
            );
            const titleText = truncateText(
              display.text,
              titleBudget - pillPadding,
            );
            const cwdBudget = rowWidth - titleBudget - 3;
            const cwdText = truncateText(session.cwd, cwdBudget);
            return (
              <Box key={session.sessionId} flexDirection="row" gap={1}>
                <Text color={isSelected ? accent : undefined}>
                  {isSelected ? "›" : " "}
                </Text>
                <SessionLabel
                  text={titleText}
                  color={resolveValidSessionColor(
                    localMeta?.[session.sessionId]?.color,
                  )}
                  isPlaceholder={display.isPlaceholder}
                  selected={isSelected}
                />
                {cwdText ? (
                  <Text dimColor wrap="truncate">
                    · {cwdText}
                  </Text>
                ) : null}
              </Box>
            );
          })
        )}
      </Box>
      <Box flexShrink={0} marginTop={1} flexDirection="column">
        <Text dimColor wrap="truncate">
          {EXTERNAL_TURNS_NOTE}
        </Text>
        <Text dimColor wrap="truncate">
          ↑/↓ navigate · Enter resume · Esc back
        </Text>
      </Box>
    </Box>
  );
}
