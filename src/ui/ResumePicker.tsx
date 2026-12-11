import React, { useMemo } from "react";
import { Box, Text, useInput } from "ink";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import { fuzzyFilter } from "../util/fuzzy.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { SessionLabel } from "./SessionLabel.js";
import { EXTERNAL_TURNS_NOTE } from "./slash-commands.js";
import { truncateText } from "./slash-menu-layout.js";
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

export interface ResumePickerProps {
  pastSessions: PastSessionSummary[];
  /** Optional local per-session metadata overrides (`sessions.json`). */
  localMeta?: SessionLocalMetaMap;
  /** Initial title filter (`/resume <text>`); typing refines it. */
  filter?: string;
  /** Whether `session/list` is still in flight. */
  loading: boolean;
  rows?: number;
  columns?: number;
  onResume(sessionId: string, cwd: string): void;
  onClose(): void;
}

// Border (2) + title (1) + spacers (2) + note/footer (2) + indicators (1).
const CHROME_ROWS = 8;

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
  const { rows: effectiveRows, columns: effectiveColumns } = useTerminalSize(
    columns,
    rows,
  );
  // Border (2) + padding (2) + cursor and gap (2) leave the width for one line.
  const rowWidth = Math.max(10, effectiveColumns - 6);
  const [query, readQuery, setQuery] = useChunkSafeState(filter?.trim() ?? "");

  const candidates = useMemo(
    () =>
      pastSessions
        .filter((session) => localMeta?.[session.sessionId]?.role !== "builder")
        .map((session) => {
          const display = resolveSessionDisplayTitle({
            sessionId: session.sessionId,
            title: session.title,
            overrideTitle: localMeta?.[session.sessionId]?.title ?? session.overrideTitle,
          });
          return {
            session,
            color: resolveValidSessionColor(localMeta?.[session.sessionId]?.color),
            display: { ...display, text: stripTerminalControls(display.text) },
          };
        }),
    [pastSessions, localMeta],
  );
  const items = useMemo(
    () => fuzzyFilter(candidates, query.trim(), ({ display }) => display.text),
    [candidates, query],
  );

  const maxVisible = Math.max(1, effectiveRows - CHROME_ROWS);
  const nav = useWindowedList({
    itemCount: items.length,
    maxVisible,
    initialIndex: 0,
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
    if (key.backspace || key.delete) {
      setQuery(readQuery().slice(0, -1));
      return;
    }
    if (key.ctrl || key.meta) {
      return;
    }
    const typed = extractPrintableInput(input);
    if (typed && (readQuery() || typed.trim())) {
      setQuery(readQuery() + typed);
    }
  });
  const visible = items.slice(nav.windowStart, nav.windowStart + maxVisible);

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
        {query
          ? `Resume Past Session · filter: ${query}▌ · ${items.length}/${candidates.length}`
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
              : query
                ? `No past sessions matching "${query}"`
                : "No past sessions"}
          </Text>
        ) : (
          visible.map(({ session, display, color }, idx) => {
            const isSelected = nav.windowStart + idx === nav.selectedIndex;
            const pillPadding = color ? 2 : 0;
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
            const cwdText = truncateText(stripTerminalControls(session.cwd), cwdBudget);
            return (
              <Box key={session.sessionId} flexDirection="row" gap={1}>
                <Text color={isSelected ? accent : undefined}>
                  {isSelected ? "›" : " "}
                </Text>
                <SessionLabel
                  text={titleText}
                  color={color}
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
        {items.length > 0 ? (
          <ScrollIndicators above={nav.above} below={nav.below} />
        ) : null}
      </Box>
      <Box flexShrink={0} marginTop={1} flexDirection="column">
        <Text dimColor wrap="truncate">
          {EXTERNAL_TURNS_NOTE}
        </Text>
        <Text dimColor wrap="truncate">
          Type to filter · ↑/↓ navigate · Enter resume · Esc {query ? "clear filter" : "back"}
        </Text>
      </Box>
    </Box>
  );
}
