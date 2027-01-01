import React, { useLayoutEffect, useMemo, useRef } from "react";
import { Text, useInput } from "ink";
import { useShowHints } from "./hint-preference.js";
import type { AvailableCommand } from "../types/acp.js";
import type { KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { isEnterReleaseSequence } from "./prompt-keys.js";
import { buildHelpItems, filterHelpItems, formatHelpItem, type HelpItem } from "./slash-commands.js";
import { cellWidth, truncateMiddleCells } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useSingleLineInput } from "./use-single-line-input.js";
import { PickerFrame, ScrollIndicators, useWindowedList } from "./use-windowed-list.js";

export interface HelpOverlayProps {
  availableCommands: readonly AvailableCommand[];
  columns: number;
  maxHeightRows: number;
  instanceKey?: unknown;
  onClose: () => void;
  onSelectItem?: (item: HelpItem) => void;
}

const SPACER_MIN_ROWS = 8;
const CHROME_COLUMNS = 4;

const HELP_HINTS: readonly KeyHint[] = [
  { keys: KEYS.upDown, action: "select" },
  { keys: KEYS.enter, action: "run command" },
  { keys: KEYS.esc, action: "clear/close" },
  { keys: "Type", action: "to filter" },
];

function startsSection(items: readonly HelpItem[], index: number, start: number): boolean {
  return index === start || items[index]!.section !== items[index - 1]!.section;
}

function fitPaletteEnd(items: readonly HelpItem[], start: number, maxRows: number, showHeaders: boolean): number {
  let used = 0;
  let end = start;
  while (end < items.length) {
    const need = showHeaders && startsSection(items, end, start) ? 2 : 1;
    if (used + need > maxRows && end > start) {
      break;
    }
    used += need;
    end += 1;
  }
  return end;
}

function totalPaletteRows(items: readonly HelpItem[], showHeaders: boolean): number {
  if (!showHeaders) return items.length;
  let rows = 0;
  for (let i = 0; i < items.length; i += 1) {
    rows += startsSection(items, i, 0) ? 2 : 1;
  }
  return rows;
}

function fitPaletteWindow(
  items: readonly HelpItem[],
  selected: number,
  previousStart: number,
  bodyBudget: number,
): { start: number; end: number; showHeaders: boolean; showIndicators: boolean } {
  if (items.length === 0 || bodyBudget <= 0) {
    return { start: 0, end: 0, showHeaders: false, showIndicators: false };
  }
  const showHeaders = bodyBudget >= 2;
  const allRows = totalPaletteRows(items, showHeaders);
  if (allRows <= bodyBudget) {
    return { start: 0, end: items.length, showHeaders, showIndicators: false };
  }
  const showIndicators = bodyBudget >= 2;
  const contentRows = Math.max(1, bodyBudget - (showIndicators ? 1 : 0));
  const useHeaders = showHeaders && contentRows >= 2;
  let start = Math.max(0, Math.min(previousStart, selected));
  while (fitPaletteEnd(items, start, contentRows, useHeaders) <= selected) {
    start += 1;
  }
  while (start > 0 && fitPaletteEnd(items, start - 1, contentRows, useHeaders) === items.length) {
    start -= 1;
  }
  const end = fitPaletteEnd(items, start, contentRows, useHeaders);
  return { start, end, showHeaders: useHeaders, showIndicators };
}

export function HelpOverlay({
  availableCommands,
  columns,
  maxHeightRows,
  instanceKey,
  onClose,
  onSelectItem,
}: HelpOverlayProps): React.JSX.Element {
  const showHints = useShowHints();
  const { accent } = useTheme();
  const items = useMemo(() => buildHelpItems(availableCommands), [availableCommands]);
  const queryInput = useSingleLineInput();
  const query = queryInput.value;
  const filteredItems = useMemo(() => filterHelpItems(items, query), [items, query]);

  const condensed = maxHeightRows < 5;
  const showSpacer = !condensed && maxHeightRows >= SPACER_MIN_ROWS;
  const fixedRows = condensed ? 2 : showSpacer ? 5 : 4;
  const bodyBudget = Math.max(0, maxHeightRows - fixedRows);
  const pageSize = Math.max(1, bodyBudget - 2);

  const nav = useWindowedList({
    itemCount: filteredItems.length,
    maxVisible: pageSize,
    initialIndex: 0,
    listen: false,
    resetKey: query,
    onSelect: (index) => {
      if (bodyBudget <= 0) return;
      const chosen = filteredItems[index];
      if (chosen?.command) {
        onSelectItem?.(chosen);
      }
    },
    onCancel: onClose,
  });

  const previousStartRef = useRef(0);
  const consumedRef = useRef(false);
  const lastInstanceKeyRef = useRef(instanceKey);
  useLayoutEffect(() => {
    if (!Object.is(lastInstanceKeyRef.current, instanceKey)) {
      lastInstanceKeyRef.current = instanceKey;
      consumedRef.current = false;
    }
  }, [instanceKey]);
  const fitted = fitPaletteWindow(filteredItems, nav.selectedIndex, previousStartRef.current, bodyBudget);
  useLayoutEffect(() => {
    previousStartRef.current = fitted.start;
  }, [fitted.start]);

  useInput((input, key) => {
    if (consumedRef.current || key.eventType === "release" || isEnterReleaseSequence(input)) {
      return;
    }
    if (key.escape) {
      if (queryInput.readValue().length > 0) {
        queryInput.clear();
        nav.select(0);
      } else {
        consumedRef.current = true;
        onClose();
      }
      return;
    }
    if (input === "?" && !key.ctrl && !key.meta && queryInput.readValue().length === 0) {
      consumedRef.current = true;
      onClose();
      return;
    }
    if (key.return) {
      if (bodyBudget <= 0) {
        return;
      }
      const liveQuery = queryInput.readValue();
      const liveItems = liveQuery === query ? filteredItems : filterHelpItems(items, liveQuery);
      if (liveItems.length > 0) {
        const chosen = liveItems[Math.min(nav.currentIndex(), liveItems.length - 1)];
        if (chosen?.command && onSelectItem) {
          consumedRef.current = true;
          onSelectItem(chosen);
        }
      }
      return;
    }
    if (
      key.upArrow ||
      key.downArrow ||
      key.pageUp ||
      key.pageDown ||
      key.home ||
      key.end ||
      (key.ctrl && !key.meta && !key.shift && (input === "p" || input === "n"))
    ) {
      nav.handleKey(input, key);
      return;
    }
    const before = queryInput.readValue();
    queryInput.handleKey(input, key);
    if (queryInput.readValue() !== before) {
      nav.select(0);
    }
  });

  const maxQueryWidth = Math.max(1, columns - (condensed ? 2 : CHROME_COLUMNS) - 8);
  const queryFits = cellWidth(query) <= maxQueryWidth;
  const visibleSlice = filteredItems.slice(fitted.start, fitted.end);
  const above = fitted.start;
  const below = Math.max(0, filteredItems.length - fitted.end);

  const renderedRows: React.JSX.Element[] = [];
  for (let offset = 0; offset < visibleSlice.length; offset += 1) {
    const itemIndex = fitted.start + offset;
    const item = visibleSlice[offset]!;
    if (fitted.showHeaders && startsSection(filteredItems, itemIndex, fitted.start)) {
      renderedRows.push(
        <Text key={`sec-${item.section}-${itemIndex}`} bold wrap="truncate">
          {`${item.section}:`}
        </Text>,
      );
    }
    const isSelected = itemIndex === nav.selectedIndex;
    const prefix = isSelected ? "▎ " : "  ";
    renderedRows.push(
      <Text key={item.id} color={isSelected ? accent : undefined} bold={isSelected} wrap="truncate">
        {`${prefix}${formatHelpItem(item)}`}
      </Text>,
    );
  }

  return (
    <PickerFrame
      title="Help · Command Palette"
      hint={HELP_HINTS}
      columns={columns}
      condensed={condensed}
      showSpacer={showSpacer}
    >
      <Text wrap="truncate">
        <Text dimColor>Search: </Text>
        {query.length > 0 ? (
          queryFits && !queryInput.parts.atEnd ? (
            <>
              {queryInput.parts.before}
              <Text inverse>{queryInput.parts.atCursor}</Text>
              {queryInput.parts.after}
            </>
          ) : (
            truncateMiddleCells(query, maxQueryWidth)
          )
        ) : (
          showHints && <Text dimColor>type to filter</Text>
        )}
      </Text>
      {filteredItems.length === 0 && bodyBudget > 0 ? <Text dimColor>No matches</Text> : renderedRows}
      {fitted.showIndicators ? <ScrollIndicators above={above} below={below} /> : null}
    </PickerFrame>
  );
}
