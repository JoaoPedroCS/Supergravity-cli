import React from "react";
import { Box, Text } from "ink";
import { displayDraft, type PasteAttachment, type SelectionRange } from "./prompt-editing.js";
import type { VisualRow } from "./prompt-wrap.js";

/** Horizontal space for padding, prompt prefix and optional side borders. */
export function promptInsets(compact: boolean) {
  return compact ? { left: 3, total: 4 } : { left: 4, total: 6 };
}

/** Most visual rows the prompt body shows before it scrolls. */
const MAX_PROMPT_BODY_ROWS = 10;

/** Prompt body rows for a terminal `rows` tall: at most 40% of it, capped at the maximum. */
export function promptBodyRows(terminalRows: number): number {
  return Math.max(2, Math.min(MAX_PROMPT_BODY_ROWS, Math.floor(terminalRows * 0.4)));
}

/** Empty-prompt hints, longest first: the prompt shows the longest that fits. */
const PROMPT_PLACEHOLDERS: readonly string[] = [
  "/commands to see available commands",
  "/ commands · ? help",
  "? for help",
];

export function promptPlaceholder(width: number): string {
  return PROMPT_PLACEHOLDERS.find((text) => text.length <= width) ?? PROMPT_PLACEHOLDERS.at(-1)!;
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

/** The draft's visual rows from `start`, with a dim count of any rows hidden above and below. */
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
  const end = Math.min(rows.length, start + height);
  const hidden = [
    start > 0 ? `↑ ${start} more lines` : "",
    end < rows.length ? `↓ ${rows.length - end} more lines` : "",
  ].filter(Boolean);
  return (
    <Box flexDirection="column">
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
        const before = displayDraft(value.slice(row.start, from), pastes);
        const marked = from < to ? displayDraft(value.slice(from, to), pastes) : caret ? " " : "";
        const after = displayDraft(value.slice(to, row.end), pastes);
        return (
          <Text key={index} wrap="truncate">
            {before}
            <Text inverse={inverse}>{marked}</Text>
            {after}
            {before + marked + after === "" ? " " : ""}
          </Text>
        );
      })}
      {hidden.length > 0 && showHiddenCount ? (
        <Text dimColor wrap="truncate">
          {hidden.join("  ")}
        </Text>
      ) : null}
    </Box>
  );
}
