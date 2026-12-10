import React, { useMemo } from "react";
import { Box, Text } from "ink";
import {
  adjustScrollWindow,
  COLUMN_GAP,
  computeDropdownWidths,
  formatSingleLineDescription,
  MAX_VISIBLE_SUGGESTIONS,
  padRight,
} from "./slash-menu-layout.js";
import { truncateCells, wrapCells } from "./text-layout.js";
import { useTheme } from "./theme.js";

export interface DropdownItem {
  id: string;
  label: string;
  description?: string;
  group?: string;
  singleLineDescription?: boolean;
}

export interface PromptDropdownProps {
  items: readonly DropdownItem[];
  selectedIndex: number;
  windowStart: number;
  maxVisible?: number;
  maxHeightRows?: number;
  columns: number;
  accentColor?: string;
  emptyLabel?: string;
}

function isSingleLineItem(item: DropdownItem): boolean {
  return item.singleLineDescription === true || item.group === "Skills";
}

function countRenderedGroupHeaders(slice: readonly DropdownItem[]): number {
  let count = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const group = slice[i]!.group;
    if (group !== undefined && (i === 0 || group !== slice[i - 1]!.group)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Shared above-prompt dropdown with fuzzy-matched rows, optional group headings,
 * windowing (`↑ N more` / `↓ N more`), two-column or single-column layout, and
 * adaptive `maxHeightRows` shrinking for short terminals.
 */
export const PromptDropdown = React.memo(function PromptDropdown({
  items,
  selectedIndex,
  windowStart,
  maxVisible = MAX_VISIBLE_SUGGESTIONS,
  maxHeightRows,
  columns,
  accentColor,
  emptyLabel,
}: PromptDropdownProps): React.JSX.Element | null {
  const { accent, semantic } = useTheme();
  const resolvedAccentColor = accentColor ?? accent;
  const hasDescriptions = useMemo(
    () => items.some((item) => item.description !== undefined && item.description.length > 0),
    [items],
  );
  const widths = useMemo(
    () =>
      computeDropdownWidths(
        items.map((item) => item.label),
        columns,
      ),
    [items, columns],
  );

  if (items.length === 0) {
    if (emptyLabel === undefined) {
      return null;
    }
    return (
      <Box
        flexDirection="column"
        flexShrink={0}
        width={columns}
        borderStyle="round"
        borderColor={semantic.borderStrong}
        paddingX={1}
      >
        <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>{emptyLabel}</Text>
      </Box>
    );
  }

  const fallbackCap = Number.isFinite(maxVisible)
    ? Math.max(1, Math.floor(maxVisible))
    : MAX_VISIBLE_SUGGESTIONS;
  const clampedSelected = Math.max(0, Math.min(selectedIndex, items.length - 1));
  const selectedItem = items[clampedSelected]!;
  const selectedDescriptionRows =
    hasDescriptions &&
    selectedItem.description &&
    !isSingleLineItem(selectedItem)
      ? wrapCells(selectedItem.description, widths.descColWidth)
      : null;

  let effectiveCap = Math.min(fallbackCap, items.length);
  let effectiveWindowStart = adjustScrollWindow(
    windowStart,
    clampedSelected,
    items.length,
    effectiveCap,
  );

  if (maxHeightRows !== undefined && Number.isFinite(maxHeightRows)) {
    const budget = Math.max(1, Math.floor(maxHeightRows));
    let matched = false;
    for (let cap = effectiveCap; cap >= 1; cap -= 1) {
      const ws = adjustScrollWindow(windowStart, clampedSelected, items.length, cap);
      const slice = items.slice(ws, ws + cap);
      const aboveRows = ws > 0 ? 1 : 0;
      const belowRows = ws + slice.length < items.length ? 1 : 0;
      const headerRows = countRenderedGroupHeaders(slice);
      let itemRows = 0;
      for (let i = 0; i < slice.length; i += 1) {
        const isSelected = ws + i === clampedSelected;
        if (hasDescriptions && isSelected && selectedDescriptionRows) {
          itemRows += selectedDescriptionRows.length;
        } else {
          itemRows += 1;
        }
      }
      if (2 + aboveRows + belowRows + headerRows + itemRows <= budget) {
        effectiveCap = cap;
        effectiveWindowStart = ws;
        matched = true;
        break;
      }
    }
    if (!matched) {
      effectiveCap = 1;
      effectiveWindowStart = adjustScrollWindow(
        windowStart,
        clampedSelected,
        items.length,
        1,
      );
    }
  }

  const visibleItems = items.slice(
    effectiveWindowStart,
    effectiveWindowStart + effectiveCap,
  );
  const aboveCount = effectiveWindowStart;
  const belowCount = Math.max(
    0,
    items.length - (effectiveWindowStart + visibleItems.length),
  );
  const descIndent = " ".repeat(widths.descIndentWidth);

  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      width={columns}
      borderStyle="round"
      borderColor={semantic.borderStrong}
      paddingX={1}
    >
      {aboveCount > 0 ? (
        <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
          {`↑ ${aboveCount} more`}
        </Text>
      ) : null}
      {visibleItems.map((item, index) => {
        const isSelected = effectiveWindowStart + index === clampedSelected;
        const showGroupHeader =
          item.group !== undefined &&
          (index === 0 || item.group !== visibleItems[index - 1]!.group);
        const prefix = isSelected ? "▎ " : "  ";

        if (!hasDescriptions) {
          const singleLabel = truncateCells(
            item.label,
            Math.max(1, widths.availableRowWidth - 2),
          );
          return (
            <Box key={item.id} flexDirection="column">
              {showGroupHeader ? (
                <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                  {item.group}
                </Text>
              ) : null}
              <Text color={isSelected ? resolvedAccentColor : undefined} bold={isSelected}>
                {prefix}
                {singleLabel}
              </Text>
            </Box>
          );
        }

        const paddedLabel = padRight(
          truncateCells(item.label, widths.nameColWidth),
          widths.nameColWidth,
        );
        const desc = item.description ?? "";
        const descLines =
          desc.length === 0
            ? [""]
            : isSelected && selectedDescriptionRows
                ? selectedDescriptionRows
              : [formatSingleLineDescription(desc, widths.descColWidth)];

        return (
          <Box key={item.id} flexDirection="column">
            {showGroupHeader ? (
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                {item.group}
              </Text>
            ) : null}
            <Box flexDirection="row">
              <Box flexShrink={0}>
                <Text color={isSelected ? resolvedAccentColor : undefined} bold={isSelected}>
                  {prefix}
                  {paddedLabel}
                </Text>
              </Box>
              <Box flexShrink={0}>
                <Text>{COLUMN_GAP}</Text>
              </Box>
              <Box flexShrink={0}>
                <Text
                  color={!isSelected ? semantic.textMuted : undefined}
                  dimColor={!isSelected && !semantic.textMuted}
                  wrap="truncate"
                >
                  {descLines[0]}
                </Text>
              </Box>
            </Box>
            {descLines.slice(1).map((line, lineIdx) => (
              <Box key={lineIdx} flexDirection="row">
                <Text
                  color={!isSelected ? semantic.textMuted : undefined}
                  dimColor={!isSelected && !semantic.textMuted}
                >
                  {descIndent}
                  {line}
                </Text>
              </Box>
            ))}
          </Box>
        );
      })}
      {belowCount > 0 ? (
        <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
          {`↓ ${belowCount} more`}
        </Text>
      ) : null}
    </Box>
  );
});
