import React from "react";
import { Box, Text } from "ink";
import type { PasteAttachment, SelectionRange } from "./prompt-editing.js";
import type { VisualRow } from "./prompt-wrap.js";
import { computePromptWindowLayout, promptBodyRows, promptInsets, promptPlaceholder } from "./prompt-window-layout.js";

export { promptBodyRows, promptInsets, promptPlaceholder };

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
