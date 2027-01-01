import React, { useLayoutEffect, useMemo, useRef } from "react";
import { Box, Text } from "ink";
import { fuzzyMatch } from "../util/fuzzy.js";
import {
  collapseWhitespace,
  COLUMN_GAP,
  computeDropdownWidths,
  formatSingleLineDescription,
  MAX_VISIBLE_SUGGESTIONS,
} from "./slash-menu-layout.js";
import { cellWidth, graphemes, truncateCells } from "./text-layout.js";
import { useTheme } from "./theme.js";

export interface DropdownItem {
  id: string;
  label: string;
  description?: string;
  descriptionTone?: "warning";
  group?: string;
  matchIndices?: readonly number[];
  highlightOffset?: number;
}

export function computeHighlightIndices(label: string, query: string, offset = 0): readonly number[] | undefined {
  if (query.length === 0) {
    return undefined;
  }
  const target = offset > 0 ? label.slice(offset) : label;
  const matched = fuzzyMatch(query, target);
  if (!matched || matched.indices.length === 0) {
    return undefined;
  }
  return offset > 0 ? matched.indices.map((idx) => idx + offset) : matched.indices;
}

export interface HighlightRun {
  text: string;
  matched: boolean;
}

export function buildHighlightedRuns(
  label: string,
  maxWidth: number,
  matchIndices?: readonly number[],
): {
  runs: HighlightRun[];
  width: number;
} {
  const limit = Number.isFinite(maxWidth) ? Math.max(0, Math.floor(maxWidth)) : Infinity;
  if (!matchIndices || matchIndices.length === 0) {
    const clipped = truncateCells(label, limit);
    return { runs: [{ text: clipped, matched: false }], width: cellWidth(clipped) };
  }
  const matchedSet = new Set(matchIndices);
  const parts = graphemes(label);
  const partRuns: HighlightRun[] = [];
  let offset = 0;
  let totalWidth = 0;
  let clipped = false;

  for (const part of parts) {
    const start = offset;
    const end = offset + part.length;
    offset = end;
    let isMatched = false;
    for (let i = start; i < end; i += 1) {
      if (matchedSet.has(i)) {
        isMatched = true;
        break;
      }
    }
    const w = cellWidth(part);
    if (totalWidth + w > limit) {
      clipped = true;
      break;
    }
    totalWidth += w;
    partRuns.push({ text: part, matched: isMatched });
  }

  if (clipped) {
    if (limit <= 1) {
      return { runs: [{ text: limit === 1 ? "…" : "", matched: false }], width: limit === 1 ? 1 : 0 };
    }
    while (partRuns.length > 0 && totalWidth + 1 > limit) {
      const removed = partRuns.pop()!;
      totalWidth -= cellWidth(removed.text);
    }
    partRuns.push({ text: "…", matched: false });
    totalWidth += 1;
  }

  const merged: HighlightRun[] = [];
  for (const run of partRuns) {
    const prev = merged.at(-1);
    if (prev && prev.matched === run.matched) {
      prev.text += run.text;
    } else {
      merged.push({ ...run });
    }
  }
  return { runs: merged, width: totalWidth };
}

export interface PromptDropdownProps {
  items: readonly DropdownItem[];
  selectedIndex: number;
  maxVisible?: number;
  maxHeightRows?: number;
  columns: number;
  accentColor?: string;
  emptyLabel?: string;
  highlightQuery?: string;
}

function startsGroup(items: readonly DropdownItem[], index: number, start: number): boolean {
  const group = items[index]!.group;
  return group !== undefined && (index === start || group !== items[index - 1]!.group);
}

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

function fitWindow(
  items: readonly DropdownItem[],
  selected: number,
  previousStart: number,
  cap: number,
  budget: number,
  hasFooter: boolean,
): DropdownWindow | null {
  const allRows = items.length + items.filter((_, index) => startsGroup(items, index, 0)).length;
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

export const PromptDropdown = React.memo(function PromptDropdown({
  items,
  selectedIndex,
  maxVisible = MAX_VISIBLE_SUGGESTIONS,
  maxHeightRows,
  columns,
  accentColor,
  emptyLabel,
  highlightQuery,
}: PromptDropdownProps): React.JSX.Element | null {
  const { accent, colorMode, semantic } = useTheme();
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
        const matchIndices =
          item.matchIndices ??
          (highlightQuery && highlightQuery.length > 0
            ? computeHighlightIndices(item.label, highlightQuery, item.highlightOffset ?? 0)
            : undefined);

        if (!hasDescriptions) {
          const singleWidth = Math.max(1, widths.availableRowWidth - 2);
          const { runs } = buildHighlightedRuns(item.label, singleWidth, matchIndices);
          return (
            <Box key={item.id} flexDirection="column">
              {showGroupHeader ? (
                <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                  {item.group}
                </Text>
              ) : null}
              <Text color={isSelected ? resolvedAccentColor : undefined} bold={isSelected}>
                {prefix}
                {runs.map((run, runIndex) =>
                  run.matched ? (
                    <Text
                      key={runIndex}
                      color={resolvedAccentColor}
                      bold
                      underline={isSelected || colorMode === "none"}
                    >
                      {run.text}
                    </Text>
                  ) : (
                    run.text
                  ),
                )}
              </Text>
            </Box>
          );
        }

        const { runs, width: renderedWidth } = buildHighlightedRuns(item.label, widths.nameColWidth, matchIndices);
        const padSpaces = widths.nameColWidth > renderedWidth ? " ".repeat(widths.nameColWidth - renderedWidth) : "";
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
                  {runs.map((run, runIndex) =>
                    run.matched ? (
                      <Text
                        key={runIndex}
                        color={resolvedAccentColor}
                        bold
                        underline={isSelected || colorMode === "none"}
                      >
                        {run.text}
                      </Text>
                    ) : (
                      run.text
                    ),
                  )}
                  {padSpaces}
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
