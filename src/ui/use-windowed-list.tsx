import React, { useEffect, useState } from "react";
import { Box, Text, useInput, type Key } from "ink";
import { useShowHints } from "./hint-preference.js";
import { KeyHints, type KeyHint } from "./KeyHints.js";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { cellWidth, useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export interface WindowedListOptions {
  itemCount: number;
  maxVisible: number;
  initialIndex: number;
  enabled?: boolean;
  /** When false, no input listener is registered; route keys via `handleKey`. */
  listen?: boolean;
  resetKey?: unknown;
  onSelect: (index: number) => void;
  onCancel: () => void;
}

export interface WindowedListState {
  selectedIndex: number;
  /** Selection as of the last handled key, current even before the next render. */
  currentIndex: () => number;
  /** Move the selection to `index`. */
  select: (index: number) => void;
  windowStart: number;
  above: number;
  below: number;
  handleKey: (input: string, key: Key) => void;
}

/** Where a navigation key moves the selection, or null for any other key. */
function targetIndex(current: number, count: number, pageSize: number, input: string, key: Key): number | null {
  if (key.upArrow || (key.ctrl && input === "p")) {
    return (current - 1 + count) % count;
  }
  if (key.downArrow || (key.ctrl && input === "n")) {
    return (current + 1) % count;
  }
  if (key.pageUp) {
    return Math.max(0, current - pageSize);
  }
  if (key.pageDown) {
    return Math.min(count - 1, current + pageSize);
  }
  if (key.home) {
    return 0;
  }
  if (key.end) {
    return count - 1;
  }
  return null;
}

export function useWindowedList({
  itemCount,
  maxVisible,
  initialIndex,
  enabled = true,
  listen = true,
  resetKey,
  onSelect,
  onCancel,
}: WindowedListOptions): WindowedListState {
  const count = Number.isFinite(itemCount) ? Math.max(0, Math.floor(itemCount)) : 0;
  const visibleCount = Number.isFinite(maxVisible) ? Math.max(1, Math.floor(maxVisible)) : 1;
  const safeInitialIndex = Number.isFinite(initialIndex) ? Math.floor(initialIndex) : 0;
  const [nav, readNav, setNav] = useChunkSafeState({
    selectedIndex: safeInitialIndex,
    windowStart: 0,
  });
  const clamp = (index: number): number => (count > 0 ? Math.min(Math.max(index, 0), count - 1) : 0);
  const selected = clamp(nav.selectedIndex);
  const windowStart = adjustScrollWindow(nav.windowStart, selected, count, visibleCount);

  useEffect(() => {
    const next = clamp(safeInitialIndex);
    setNav({
      selectedIndex: next,
      windowStart: adjustScrollWindow(0, next, count, visibleCount),
    });
  }, [initialIndex, resetKey]);

  const currentIndex = (): number => clamp(readNav().selectedIndex);

  const select = (index: number): void => {
    const next = clamp(index);
    const currentWindow = adjustScrollWindow(readNav().windowStart, currentIndex(), count, visibleCount);
    setNav({
      selectedIndex: next,
      windowStart: adjustScrollWindow(currentWindow, next, count, visibleCount),
    });
  };

  const handleKey = (input: string, key: Key): void => {
    if (key.escape) {
      onCancel();
      return;
    }
    if (count === 0) {
      return;
    }
    const current = currentIndex();
    const next = targetIndex(current, count, visibleCount, input, key);
    if (next !== null) {
      select(next);
      return;
    }
    if (key.return) {
      onSelect(current);
    }
  };

  useInput(handleKey, { isActive: enabled && listen });

  return {
    handleKey,
    selectedIndex: selected,
    currentIndex,
    select,
    windowStart,
    above: windowStart,
    below: Math.max(0, count - (windowStart + Math.min(count, visibleCount))),
  };
}

export interface PickerFrameProps {
  title: string;
  subtitle?: string;
  hint?: readonly KeyHint[];
  /** Required choices and recovery actions remain available with routine hints hidden. */
  essentialHints?: readonly KeyHint[];
  columns?: number;
  condensed?: boolean;
  showTitle?: boolean;
  showSpacer?: boolean;
  children?: React.ReactNode;
}

export function PickerFrame({
  title,
  subtitle,
  hint: routineHints,
  essentialHints,
  columns,
  condensed = false,
  showTitle = true,
  showSpacer = true,
  children,
}: PickerFrameProps): React.JSX.Element {
  const { accent } = useTheme();
  const safeColumns = useTerminalColumns(columns);
  const hint = useShowHints() ? (routineHints ?? essentialHints) : essentialHints;
  const chromeColumns = condensed ? 2 : 4;
  const hintMaxWidth = Math.max(0, safeColumns - chromeColumns - cellWidth(title) - 2);
  const chromeRows = showTitle
    ? [
        <Box key="title" flexDirection="row" justifyContent="space-between" gap={2}>
          <Text bold color={accent} wrap="truncate">
            {title}
          </Text>
          {hint && hint.length > 0 && (!condensed || !subtitle) ? (
            <Box flexShrink={0}>
              <KeyHints hints={hint} maxWidth={hintMaxWidth} />
            </Box>
          ) : null}
        </Box>,
        ...(subtitle
          ? [
              <Text key="subtitle" dimColor wrap="truncate">
                {subtitle}
              </Text>,
            ]
          : []),
      ]
    : [];
  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(condensed ? {} : { borderStyle: "round" as const, borderColor: accent })}
      paddingX={1}
      paddingY={0}
    >
      {chromeRows.slice(0, condensed && !subtitle ? 1 : 2)}
      <Box flexDirection="column" marginTop={showSpacer && !condensed ? 1 : 0}>
        {children}
      </Box>
    </Box>
  );
}

/** `↑ N more · ↓ M more`, leaving out a zero side; empty when nothing is hidden. */
export function formatScrollIndicators(above: number, below: number): string {
  return [above > 0 ? `↑ ${above} more` : null, below > 0 ? `↓ ${below} more` : null].filter(Boolean).join(" · ");
}

export function ScrollIndicators({ above, below }: { above: number; below: number }): React.JSX.Element | null {
  const text = formatScrollIndicators(above, below);
  if (text.length === 0) {
    return null;
  }
  return (
    <Text dimColor wrap="truncate">
      {text}
    </Text>
  );
}

export function groupRuns<T, K>(items: readonly T[], keyOf: (item: T) => K): Array<{ key: K; items: T[] }> {
  const groups: Array<{ key: K; items: T[] }> = [];
  for (const item of items) {
    const key = keyOf(item);
    const current = groups.at(-1);
    if (current && Object.is(current.key, key)) {
      current.items.push(item);
    } else {
      groups.push({ key, items: [item] });
    }
  }
  return groups;
}

/**
 * Scroll offset for a fixed-height text viewport: PgUp/PgDn move a page less
 * one row of overlap, Home/End jump, and ↑/↓ move one row when `arrows` is set.
 */
export function useScrollOffset(
  lineCount: number,
  visibleRows: number,
  { arrows = false, resetKey }: { arrows?: boolean; resetKey?: unknown } = {},
): { top: number; maxScroll: number; handleKey: (key: Key) => boolean } {
  const maxScroll = Math.max(0, lineCount - visibleRows);
  const [offset, setOffset] = useState(0);
  useEffect(() => setOffset(0), [resetKey]);

  const handleKey = (key: Key): boolean => {
    if (key.home || key.end) {
      setOffset(key.home ? 0 : maxScroll);
      return true;
    }
    const page = Math.max(1, visibleRows - 1);
    const step = key.pageUp
      ? -page
      : key.pageDown
        ? page
        : arrows && key.upArrow
          ? -1
          : arrows && key.downArrow
            ? 1
            : 0;
    if (step === 0) {
      return false;
    }
    setOffset((prev) => Math.max(0, Math.min(maxScroll, Math.min(prev, maxScroll) + step)));
    return true;
  };

  return { top: Math.min(offset, maxScroll), maxScroll, handleKey };
}
