import React from "react";
import { Box, Text } from "ink";
import type { SelectionRange } from "./prompt-editing.js";
import type { VisualRow } from "./prompt-wrap.js";

/** Most visual rows the prompt body shows before it scrolls. */
export const MAX_PROMPT_BODY_ROWS = 10;

/** Prompt body rows for a terminal `rows` tall: at most 40% of it, capped at the maximum. */
export function promptBodyRows(terminalRows: number): number {
  return Math.max(2, Math.min(MAX_PROMPT_BODY_ROWS, Math.floor(terminalRows * 0.4)));
}

/** First row of a `height`-row window showing `cursorRow`, moved as little as possible from `previous`. */
export function scrollWindowStart(
  previous: number,
  cursorRow: number,
  height: number,
  total: number,
): number {
  const start = Math.max(cursorRow - height + 1, Math.min(previous, cursorRow));
  return Math.max(0, Math.min(start, total - height));
}

interface PromptWindowProps {
  value: string;
  rows: readonly VisualRow[];
  start: number;
  height: number;
  cursorRow: number;
  cursor: number;
  cursorEnd: number;
  selection: SelectionRange | null;
  inverse: boolean;
  display: (text: string) => string;
}

/** A scrolled slice of the draft's visual rows, with a dim count of the rows hidden above and below. */
export function PromptWindow({
  value,
  rows,
  start,
  height,
  cursorRow,
  cursor,
  cursorEnd,
  selection,
  inverse,
  display,
}: PromptWindowProps): React.JSX.Element {
  const end = Math.min(rows.length, start + height);
  const hidden = [
    start > 0 ? `↑ ${start} more lines` : "",
    end < rows.length ? `↓ ${rows.length - end} more lines` : "",
  ].filter(Boolean);
  return (
    <Box flexDirection="column" flexGrow={1}>
      {rows.slice(start, end).map((row, offset) => {
        const index = start + offset;
        let from = row.end;
        let to = row.end;
        if (selection) {
          from = Math.min(row.end, Math.max(selection.start, row.start));
          to = Math.max(from, Math.min(selection.end, row.end));
        } else if (index === cursorRow) {
          from = cursor;
          to = Math.min(cursorEnd, row.end);
        }
        const caret = !selection && index === cursorRow;
        const before = display(value.slice(row.start, from));
        const marked = from < to ? display(value.slice(from, to)) : caret ? " " : "";
        const after = display(value.slice(to, row.end));
        return (
          <Text key={index} wrap="truncate">
            {before}
            <Text inverse={inverse}>{marked}</Text>
            {after}
            {before + marked + after === "" ? " " : ""}
          </Text>
        );
      })}
      <Text dimColor wrap="truncate">
        {hidden.join("  ")}
      </Text>
    </Box>
  );
}
