import { displayDraft, type PasteAttachment, type SelectionRange } from "./prompt-editing.js";
import type { VisualRow } from "./prompt-wrap.js";

export function promptInsets(compact: boolean): { left: number; total: number } {
  return compact ? { left: 3, total: 4 } : { left: 4, total: 6 };
}

const MAX_PROMPT_BODY_ROWS = 10;

export function promptBodyRows(terminalRows: number): number {
  return Math.max(2, Math.min(MAX_PROMPT_BODY_ROWS, Math.floor(terminalRows * 0.4)));
}

const PROMPT_PLACEHOLDERS: readonly string[] = [
  "/commands · @ files · $ skills",
  "/ commands · @ files",
  "/ commands · ? help",
  "? for help",
];

const NO_SKILLS_PLACEHOLDERS: readonly string[] = ["/commands · @ files", "/ commands · ? help", "? for help"];

export function promptPlaceholder(width: number, options?: { skills?: boolean }): string {
  const list = options?.skills === false ? NO_SKILLS_PLACEHOLDERS : PROMPT_PLACEHOLDERS;
  return list.find((text) => text.length <= width) ?? list.at(-1)!;
}

export interface PromptWindowRowModel {
  index: number;
  before: string;
  marked: string;
  after: string;
  empty: boolean;
}

export interface PromptWindowLayoutInput {
  value: string;
  pastes: readonly PasteAttachment[];
  rows: readonly VisualRow[];
  start: number;
  height: number;
  cursorRow: number;
  cursor: number;
  cursorEnd: number;
  selection: SelectionRange | null;
}

export interface PromptWindowLayout {
  visibleRows: PromptWindowRowModel[];
  hidden: string[];
}

export function computePromptWindowLayout({
  value,
  pastes,
  rows,
  start,
  height,
  cursorRow,
  cursor,
  cursorEnd,
  selection,
}: PromptWindowLayoutInput): PromptWindowLayout {
  const end = Math.min(rows.length, start + height);
  const hidden = [
    start > 0 ? `↑ ${start} more lines` : "",
    end < rows.length ? `↓ ${rows.length - end} more lines` : "",
  ].filter(Boolean);
  const visibleRows = rows.slice(start, end).map((row, offset) => {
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
    return {
      index,
      before,
      marked,
      after,
      empty: before + marked + after === "",
    };
  });
  return { visibleRows, hidden };
}
