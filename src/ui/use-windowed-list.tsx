import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput, type Key } from "ink";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";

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
  windowStart: number;
  above: number;
  below: number;
  handleKey: (input: string, key: Key) => void;
}

/** Where a navigation key moves the selection, or null for any other key. */
function targetIndex(
  current: number,
  count: number,
  pageSize: number,
  input: string,
  key: Key,
): number | null {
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
  const visibleCount = Number.isFinite(maxVisible)
    ? Math.max(1, Math.floor(maxVisible))
    : 1;
  const safeInitialIndex = Number.isFinite(initialIndex)
    ? Math.floor(initialIndex)
    : 0;
  const [nav, setNavState] = useState({
    selectedIndex: safeInitialIndex,
    windowStart: 0,
  });
  // Ink delivers every key of one stdin chunk before React re-renders, so
  // keys read the selection from this ref rather than the render closure.
  const navRef = useRef(nav);
  const setNav = (next: typeof nav): void => {
    navRef.current = next;
    setNavState(next);
  };
  const clamp = (index: number): number =>
    count > 0 ? Math.min(Math.max(index, 0), count - 1) : 0;
  const selected = clamp(nav.selectedIndex);
  const windowStart = adjustScrollWindow(
    nav.windowStart,
    selected,
    count,
    visibleCount,
  );

  useEffect(() => {
    const next = clamp(safeInitialIndex);
    setNav({
      selectedIndex: next,
      windowStart: adjustScrollWindow(0, next, count, visibleCount),
    });
  }, [initialIndex, resetKey]);

  const currentIndex = (): number => clamp(navRef.current.selectedIndex);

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
      const currentWindow = adjustScrollWindow(
        navRef.current.windowStart,
        current,
        count,
        visibleCount,
      );
      setNav({
        selectedIndex: next,
        windowStart: adjustScrollWindow(currentWindow, next, count, visibleCount),
      });
      return;
    }
    if (key.return) {
      onSelect(currentIndex());
    }
  };

  useInput(handleKey, { isActive: enabled && listen });

  return {
    handleKey,
    selectedIndex: selected,
    currentIndex,
    windowStart,
    above: windowStart,
    below: Math.max(0, count - (windowStart + Math.min(count, visibleCount))),
  };
}

export interface PickerFrameProps {
  title: string;
  subtitle?: string;
  hint?: string;
  condensed?: boolean;
  showTitle?: boolean;
  showSpacer?: boolean;
  children?: React.ReactNode;
}

export function PickerFrame({
  title,
  subtitle,
  hint,
  condensed = false,
  showTitle = true,
  showSpacer = true,
  children,
}: PickerFrameProps): React.JSX.Element {
  const { accent } = useTheme();
  const chromeRows = showTitle ? [
    <Box key="title" flexDirection="row" justifyContent="space-between" gap={2}>
      <Text bold color={accent} wrap="truncate">
        {title}
      </Text>
      {hint && (!condensed || !subtitle) ? (
        <Text dimColor wrap="truncate">
          {hint}
        </Text>
      ) : null}
    </Box>,
    ...(subtitle
      ? [
          <Text key="subtitle" dimColor wrap="truncate">
            {subtitle}
          </Text>,
        ]
      : []),
  ] : [];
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

export function ScrollIndicators({
  above,
  below,
}: {
  above: number;
  below: number;
}): React.JSX.Element | null {
  const indicators = [
    above > 0 ? `↑ ${above} more` : null,
    below > 0 ? `↓ ${below} more` : null,
  ].filter(Boolean);
  if (indicators.length === 0) {
    return null;
  }
  return (
    <Text dimColor wrap="truncate">
      {indicators.join(" · ")}
    </Text>
  );
}

export function groupRuns<T, K>(
  items: readonly T[],
  keyOf: (item: T) => K,
): Array<{ key: K; items: T[] }> {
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
