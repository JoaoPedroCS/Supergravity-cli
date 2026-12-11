import React, { useMemo } from "react";
import { Box, Text } from "ink";
import {
  collapseWhitespace,
  COLUMN_GAP,
  computeDropdownWidths,
  formatSingleLineDescription,
  MAX_VISIBLE_SUGGESTIONS,
  padRight,
} from "./slash-menu-layout.js";
import { cellWidth, truncateCells } from "./text-layout.js";
import { useTheme } from "./theme.js";

export interface DropdownItem {
  id: string;
  label: string;
  description?: string;
  group?: string;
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

function startsGroup(items: readonly DropdownItem[], index: number, start: number): boolean {
  const group = items[index]!.group;
  return group !== undefined && (index === start || group !== items[index - 1]!.group);
}

/** End of the items from `start` that fit in `rows` rows; a group heading takes a row. */
function fitEnd(items: readonly DropdownItem[], start: number, rows: number): number {
  let used = 0;
  let end = start;
  while (end < items.length) {
    const need = startsGroup(items, end, start) ? 2 : 1;
    if (used + need > rows && end > start) {
      break;
    }
    used += need;
    end += 1;
  }
  return end;
}

/**
 * First item of a `rows`-row window that shows `selected`, starting from `previous` and
 * pulled back so the window ends on the last item rather than leaving rows unused.
 */
function windowStartFor(
  items: readonly DropdownItem[],
  previous: number,
  selected: number,
  rows: number,
): number {
  let start = Math.max(0, Math.min(previous, selected));
  while (fitEnd(items, start, rows) <= selected) {
    start += 1;
  }
  while (start > 0 && fitEnd(items, start - 1, rows) === items.length) {
    start -= 1;
  }
  return start;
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

  const cap = Number.isFinite(maxVisible)
    ? Math.max(1, Math.floor(maxVisible))
    : MAX_VISIBLE_SUGGESTIONS;
  const selected = Math.max(0, Math.min(selectedIndex, items.length - 1));
  const hasFooter =
    hasDescriptions &&
    items.some(
      (item) => cellWidth(collapseWhitespace(item.description ?? "")) > widths.descColWidth,
    );
  const fixedRows = 2 + (hasFooter ? 1 : 0);
  const budget =
    maxHeightRows !== undefined && Number.isFinite(maxHeightRows)
      ? Math.max(1, Math.floor(maxHeightRows))
      : Infinity;
  const allRows = items.length + items.filter((_, index) => startsGroup(items, index, 0)).length;
  const scrolls = allRows > Math.min(cap, budget - fixedRows);
  const rows = scrolls ? Math.max(1, Math.min(cap, budget - fixedRows - 1)) : allRows;
  const start = scrolls ? windowStartFor(items, windowStart, selected, rows) : 0;
  const end = fitEnd(items, start, rows);
  const visibleItems = items.slice(start, end);
  const headings = visibleItems.filter((_, index) => startsGroup(items, start + index, start)).length;
  const padding = Math.max(0, rows - visibleItems.length - headings);
  const hidden = [
    start > 0 ? `↑ ${start} more` : "",
    end < items.length ? `↓ ${items.length - end} more` : "",
  ].filter(Boolean);

  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      width={columns}
      borderStyle="round"
      borderColor={semantic.borderStrong}
      paddingX={1}
    >
      {visibleItems.map((item, index) => {
        const isSelected = start + index === selected;
        const showGroupHeader = startsGroup(items, start + index, start);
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
                  {formatSingleLineDescription(item.description ?? "", widths.descColWidth)}
                </Text>
              </Box>
            </Box>
          </Box>
        );
      })}
      {Array.from({ length: padding }, (_, index) => (
        <Text key={`pad-${index}`}> </Text>
      ))}
      {scrolls ? (
        <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
          {hidden.join("  ")}
        </Text>
      ) : null}
      {hasFooter ? (
        <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate-end">
          {collapseWhitespace(items[selected]!.description ?? "") || " "}
        </Text>
      ) : null}
    </Box>
  );
});
