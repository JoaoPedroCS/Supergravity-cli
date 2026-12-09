import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { AvailableModel } from "../types/acp.js";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";

export interface WindowedListOptions {
  itemCount: number;
  maxVisible: number;
  initialIndex: number;
  enabled?: boolean;
  resetKey?: unknown;
  onSelect: (index: number) => void;
  onCancel: () => void;
}

export interface WindowedListState {
  selectedIndex: number;
  windowStart: number;
  above: number;
  below: number;
}

export function useWindowedList({
  itemCount,
  maxVisible,
  initialIndex,
  enabled = true,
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
  const [nav, setNav] = useState({
    selectedIndex: safeInitialIndex,
    windowStart: 0,
  });
  const selected =
    count > 0 ? Math.min(Math.max(nav.selectedIndex, 0), count - 1) : 0;
  const windowStart = adjustScrollWindow(
    nav.windowStart,
    selected,
    count,
    visibleCount,
  );

  useEffect(() => {
    const next =
      count > 0 ? Math.min(Math.max(safeInitialIndex, 0), count - 1) : 0;
    setNav({
      selectedIndex: next,
      windowStart: adjustScrollWindow(0, next, count, visibleCount),
    });
  }, [initialIndex, resetKey]);

  useInput(
    (_input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }
      if (count === 0) {
        return;
      }
      if (key.upArrow || key.downArrow) {
        setNav((prev) => {
          const current =
            count > 0
              ? Math.min(Math.max(prev.selectedIndex, 0), count - 1)
              : 0;
          const next = (current + (key.upArrow ? -1 : 1) + count) % count;
          const currentWindow = adjustScrollWindow(
            prev.windowStart,
            current,
            count,
            visibleCount,
          );
          return {
            selectedIndex: next,
            windowStart: adjustScrollWindow(
              currentWindow,
              next,
              count,
              visibleCount,
            ),
          };
        });
        return;
      }
      if (key.return) {
        onSelect(selected);
      }
    },
    { isActive: enabled },
  );

  return {
    selectedIndex: selected,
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

export function resolveModelDisplayName(
  modelId: string,
  availableModels: readonly AvailableModel[],
): string {
  return availableModels.find((model) => model.modelId === modelId)?.name || modelId;
}
