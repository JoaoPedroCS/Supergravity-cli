import React from "react";
import { Box, Text } from "ink";
import type { PasteAttachment, SelectionRange } from "./prompt-editing.js";
import type { VisualRow } from "./prompt-wrap.js";
import { computePromptWindowLayout, promptBodyRows, promptInsets, promptPlaceholder } from "./prompt-window-layout.js";
import type { FormattedHistorySearchLine } from "./use-history-search.js";

export { promptBodyRows, promptInsets, promptPlaceholder };

export function PromptHistorySearchBar({
  bar,
  caretColor,
  matched,
  mutedColor,
}: {
  bar: FormattedHistorySearchLine;
  caretColor: string | undefined;
  matched: boolean;
  mutedColor: string | undefined;
}): React.JSX.Element {
  return (
    <Box flexShrink={0} paddingX={1}>
      <Text wrap="truncate">
        <Text color={caretColor} bold>
          {bar.headBeforeCursor}
          {bar.headAtCursor ? <Text inverse>{bar.headAtCursor}</Text> : null}
          {bar.headAfterCursor}
        </Text>
        <Text color={matched ? undefined : mutedColor}>
          {bar.previewSegments.map((segment, index) =>
            segment.matched ? (
              <Text key={index} bold>
                {segment.text}
              </Text>
            ) : (
              segment.text
            ),
          )}
          {bar.suffix}
        </Text>
      </Text>
    </Box>
  );
}

interface PromptWindowProps {
  value: string;
  pastes: readonly PasteAttachment[];
  rows: readonly VisualRow[];
  start: number;
  height: number;
  showHiddenCount: boolean;
  cursorRow: number;
  cursor: number;
  cursorEnd: number;
  selection: SelectionRange | null;
  inverse: boolean;
}

export function PromptWindow({
  value,
  pastes,
  rows,
  start,
  height,
  showHiddenCount,
  cursorRow,
  cursor,
  cursorEnd,
  selection,
  inverse,
}: PromptWindowProps): React.JSX.Element {
  const { visibleRows, hidden } = computePromptWindowLayout({
    value,
    pastes,
    rows,
    start,
    height,
    cursorRow,
    cursor,
    cursorEnd,
    selection,
  });
  return (
    <Box flexDirection="column">
      {visibleRows.map(({ index, before, marked, after, empty }) => (
        <Text key={index} wrap="truncate">
          {before}
          <Text inverse={inverse}>{marked}</Text>
          {after}
          {empty ? " " : ""}
        </Text>
      ))}
      {hidden.length > 0 && showHiddenCount ? (
        <Text dimColor wrap="truncate">
          {hidden.join("  ")}
        </Text>
      ) : null}
    </Box>
  );
}
