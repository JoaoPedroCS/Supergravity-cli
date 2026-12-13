import React, { useLayoutEffect, useMemo, useRef } from "react";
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
  descriptionTone?: "warning";
  group?: string;
}

export interface PromptDropdownProps {
  items: readonly DropdownItem[];
  selectedIndex: number;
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
function windowStartFor(items: readonly DropdownItem[], previous: number, selected: number, rows: number): number {
  let start = Math.max(0, Math.min(previous, selected));
  while (fitEnd(items, start, rows) <= selected) {
    start += 1;
  }
  while (start > 0 && fitEnd(items, start - 1, rows) === items.length) {
    start -= 1;
  }
  return start;
}

interface DropdownWindow {
  start: number;
  end: number;
  rows: number;
  scrolls: boolean;
  showFooter: boolean;
}

/**
 * The item window to draw within `budget` rows (borders, footer and the "more" row included),
 * or `null` when not even one item fits.
 */
function fitWindow(
  items: readonly DropdownItem[],
  selected: number,
  previousStart: number,
  cap: number,
  budget: number,
  hasFooter: boolean,
): DropdownWindow | null {
  const allRows = items.length + items.filter((_, index) => startsGroup(items, index, 0)).length;
  // A window must fit one item, and its group heading when items are grouped.
  const minRows = items.some((item) => item.group !== undefined) ? 2 : 1;
  const fits = (fixedRows: number): boolean =>
    allRows <= Math.min(cap, budget - fixedRows) || budget - fixedRows - 1 >= minRows;
  if (!fits(2)) {
    return null;
  }
  const showFooter = hasFooter && fits(3);
  const fixedRows = showFooter ? 3 : 2;
  const scrolls = allRows > Math.min(cap, budget - fixedRows);
  const rows = scrolls ? Math.max(minRows, Math.min(cap, budget - fixedRows - 1)) : allRows;
  const start = scrolls ? windowStartFor(items, previousStart, selected, rows) : 0;
  return { start, end: fitEnd(items, start, rows), rows, scrolls, showFooter };
}

/**
 * Shared above-prompt dropdown with fuzzy-matched rows, optional group headings,
 * windowing (`↑ N more` / `↓ N more`) and two-column or single-column layout. It never
 * draws more than `maxHeightRows` rows: below a one-item window it draws one summary line.
 */
export const PromptDropdown = React.memo(function PromptDropdown({
  items,
  selectedIndex,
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

  const budget =
    maxHeightRows !== undefined && Number.isFinite(maxHeightRows) ? Math.max(0, Math.floor(maxHeightRows)) : Infinity;
  const cap = Number.isFinite(maxVisible) ? Math.max(1, Math.floor(maxVisible)) : MAX_VISIBLE_SUGGESTIONS;
  const selected = Math.max(0, Math.min(selectedIndex, items.length - 1));
  const hasFooter =
    hasDescriptions &&
    items.some((item) => cellWidth(collapseWhitespace(item.description ?? "")) > widths.descColWidth);
  const previousStart = useRef(0);
  const fitted = items.length > 0 ? fitWindow(items, selected, previousStart.current, cap, budget, hasFooter) : null;
  const windowStart = fitted?.start ?? 0;
  useLayoutEffect(() => {
    previousStart.current = windowStart;
  }, [windowStart]);

  if (items.length === 0) {
    if (emptyLabel === undefined || budget < 1) {
      return null;
    }
    if (budget < 3) {
      return (
        <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate-end">
          {emptyLabel}
        </Text>
      );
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
        <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
          {emptyLabel}
        </Text>
      </Box>
    );
  }

  if (fitted === null) {
    return budget < 1 ? null : (
      <Text color={resolvedAccentColor} wrap="truncate-end">
        {`▎ ${items[selected]!.label}  ${selected + 1}/${items.length}`}
      </Text>
    );
  }
  const { start, end, rows, scrolls, showFooter } = fitted;
  const visibleItems = items.slice(start, end);
  const headings = visibleItems.filter((_, index) => startsGroup(items, start + index, start)).length;
  const padding = Math.max(0, rows - visibleItems.length - headings);
  const hidden = [start > 0 ? `↑ ${start} more` : "", end < items.length ? `↓ ${items.length - end} more` : ""].filter(
    Boolean,
  );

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
          const singleLabel = truncateCells(item.label, Math.max(1, widths.availableRowWidth - 2));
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

        const paddedLabel = padRight(truncateCells(item.label, widths.nameColWidth), widths.nameColWidth);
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
                  color={
                    item.descriptionTone === "warning"
                      ? semantic.statusWarning
                      : !isSelected
                        ? semantic.textMuted
                        : undefined
                  }
                  dimColor={item.descriptionTone !== "warning" && !isSelected && !semantic.textMuted}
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
      {showFooter ? (
        <Text
          color={items[selected]!.descriptionTone === "warning" ? semantic.statusWarning : semantic.textMuted}
          dimColor={items[selected]!.descriptionTone !== "warning" && !semantic.textMuted}
          wrap="truncate-end"
        >
          {collapseWhitespace(items[selected]!.description ?? "") || " "}
        </Text>
      ) : null}
    </Box>
  );
});
