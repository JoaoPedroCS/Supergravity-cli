import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Text, type Key } from "ink";
import { useSafeInput } from "./input-adapter.js";
import { useShowHints } from "./hint-preference.js";
import { KeyHints, type KeyHint } from "./KeyHints.js";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { cellWidth, useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import {
  applyScrollStep,
  clampListIndex,
  computeScrollStep,
  computeWindowSelection,
  formatScrollIndicators,
  groupRuns,
  normalizeWindowedListMetrics,
  targetListIndex,
  windowedListIndicators,
} from "./windowed-list.js";

export { formatScrollIndicators, groupRuns };

export interface WindowedListOptions {
  itemCount: number;
  maxVisible: number;
  initialIndex: number;
  enabled?: boolean;
  listen?: boolean;
  resetKey?: unknown;
  onSelect: (index: number) => void;
  onCancel: () => void;
}

export interface WindowedListState {
  selectedIndex: number;
  currentIndex: () => number;
  currentWindowStart: () => number;
  select: (index: number) => void;
  windowStart: number;
  above: number;
  below: number;
  handleKey: (input: string, key: Key) => void;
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
  const { count, visibleCount, safeInitialIndex } = normalizeWindowedListMetrics(itemCount, maxVisible, initialIndex);
  const [nav, readNav, setNav] = useChunkSafeState({
    selectedIndex: safeInitialIndex,
    windowStart: 0,
  });
  const clamp = useCallback((index: number): number => clampListIndex(index, count), [count]);
  const selected = clamp(nav.selectedIndex);
  const windowStart = adjustScrollWindow(nav.windowStart, selected, count, visibleCount);

  const prevResetRef = useRef<{ initialIndex: number; resetKey: unknown } | null>(null);
  useEffect(() => {
    const prev = prevResetRef.current;
    if (prev !== null && Object.is(prev.initialIndex, initialIndex) && Object.is(prev.resetKey, resetKey)) {
      return;
    }
    prevResetRef.current = { initialIndex, resetKey };
    const next = clamp(safeInitialIndex);
    setNav({
      selectedIndex: next,
      windowStart: adjustScrollWindow(0, next, count, visibleCount),
    });
  }, [initialIndex, resetKey, safeInitialIndex, clamp, count, visibleCount, setNav]);

  const currentIndex = (): number => clamp(readNav().selectedIndex);

  const currentWindowStart = (): number => {
    const currentNav = readNav();
    return adjustScrollWindow(currentNav.windowStart, clamp(currentNav.selectedIndex), count, visibleCount);
  };

  const select = (index: number): void => {
    setNav(computeWindowSelection(readNav(), index, count, visibleCount));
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
    const next = targetListIndex(current, count, visibleCount, input, key);
    if (next !== null) {
      select(next);
      return;
    }
    if (key.return && key.eventType !== "repeat") {
      onSelect(current);
    }
  };

  useSafeInput(handleKey, { isActive: enabled && listen, onPaste: "ignore", allowRepeat: true });
  const { above, below } = windowedListIndicators(windowStart, count, visibleCount);

  return {
    handleKey,
    selectedIndex: selected,
    currentIndex,
    currentWindowStart,
    select,
    windowStart,
    above,
    below,
  };
}

export interface PickerFrameProps {
  title: string;
  subtitle?: string;
  hint?: readonly KeyHint[];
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

export function useScrollOffset(
  lineCount: number,
  visibleRows: number,
  { arrows = false, resetKey }: { arrows?: boolean; resetKey?: unknown } = {},
): { top: number; maxScroll: number; handleKey: (key: Key) => boolean } {
  const maxScroll = Math.max(0, lineCount - visibleRows);
  const [offset, setOffset] = useState(0);
  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (Object.is(prevResetKeyRef.current, resetKey)) return;
    prevResetKeyRef.current = resetKey;
    setOffset(0);
  }, [resetKey]);

  const handleKey = (key: Key): boolean => {
    const step = computeScrollStep(visibleRows, arrows, key);
    if (step === null) {
      return false;
    }
    setOffset((prev) => applyScrollStep(prev, maxScroll, step));
    return true;
  };

  return { top: Math.min(offset, maxScroll), maxScroll, handleKey };
}
