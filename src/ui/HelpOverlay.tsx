import React, { useMemo } from "react";
import { Text, useInput } from "ink";
import { useShowHints } from "./hint-preference.js";
import type { AvailableCommand } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import type { KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { isSgrMouseSequence } from "./terminal.js";
import { buildHelpItems, filterHelpItems, formatHelpItem } from "./slash-commands.js";
import { truncateMiddleCells, wrapCells } from "./text-layout.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import { PickerFrame, ScrollIndicators, useScrollOffset } from "./use-windowed-list.js";

export interface HelpOverlayProps {
  availableCommands: readonly AvailableCommand[];
  columns: number;
  maxHeightRows: number;
  onClose: () => void;
}

// Border, title, spacer, the search row and the scroll indicator row.
const CHROME_ROWS = 6;
// Below this height the spacer under the title goes.
const SPACER_MIN_ROWS = 8;
// Border and horizontal padding.
const CHROME_COLUMNS = 4;

interface HelpLine {
  text: string;
  heading: boolean;
}

function wrapHelpLine(line: string, width: number, heading: boolean): HelpLine[] {
  const indent = " ".repeat(line.length - line.trimStart().length);
  return wrapCells(line, Math.max(1, width - indent.length)).map((piece) => ({ text: indent + piece, heading }));
}

const HELP_HINTS: readonly KeyHint[] = [
  { keys: `${KEYS.upDown} ${KEYS.pgUpDn}`, action: "scroll" },
  { keys: KEYS.esc, action: "clear/close" },
  { keys: "Type", action: "to filter" },
];

/** Searchable list of keys and commands: typing filters, Esc clears and then closes. */
export function HelpOverlay({
  availableCommands,
  columns,
  maxHeightRows,
  onClose,
}: HelpOverlayProps): React.JSX.Element {
  const showHints = useShowHints();
  const items = useMemo(() => buildHelpItems(availableCommands), [availableCommands]);
  const [query, readQuery, setQuery] = useChunkSafeState("");
  const lines = useMemo(() => {
    const width = columns - CHROME_COLUMNS;
    const out: HelpLine[] = [];
    let section: string | null = null;
    for (const item of filterHelpItems(items, query)) {
      if (item.section !== section) {
        if (section !== null) out.push({ text: "", heading: false });
        section = item.section;
        out.push(...wrapHelpLine(`${item.section}:`, width, true));
      }
      out.push(...wrapHelpLine(`  ${formatHelpItem(item)}`, width, false));
    }
    return out;
  }, [items, query, columns]);
  const showSpacer = maxHeightRows >= SPACER_MIN_ROWS;
  const visibleRows = Math.max(0, maxHeightRows - CHROME_ROWS + (showSpacer ? 0 : 1));
  const { top, handleKey } = useScrollOffset(lines.length, visibleRows, { arrows: true, resetKey: query });

  useInput((input, key) => {
    if (key.escape) {
      if (readQuery().length > 0) setQuery("");
      else onClose();
      return;
    }
    if (input === "?" && readQuery().length === 0) {
      onClose();
      return;
    }
    if (handleKey(key)) return;
    if (key.backspace || key.delete) {
      setQuery((prev) => Array.from(prev).slice(0, -1).join(""));
      return;
    }
    if (key.ctrl && input === "u") {
      setQuery("");
      return;
    }
    if (
      key.ctrl ||
      key.meta ||
      key.tab ||
      key.return ||
      !input ||
      input.startsWith("\u001b") ||
      isSgrMouseSequence(input)
    ) {
      return;
    }
    const clean = stripTerminalControls(input);
    if (clean.length > 0) setQuery((prev) => prev + clean);
  });

  return (
    <PickerFrame title="Help" hint={HELP_HINTS} columns={columns} showSpacer={showSpacer}>
      <Text wrap="truncate">
        <Text dimColor>Search: </Text>
        {query.length > 0
          ? truncateMiddleCells(query, Math.max(1, columns - CHROME_COLUMNS - 8))
          : showHints && <Text dimColor>type to filter</Text>}
      </Text>
      {lines.length === 0 && visibleRows > 0 ? <Text dimColor>No matches</Text> : null}
      {lines.slice(top, top + visibleRows).map((line, index) => (
        <Text key={top + index} bold={line.heading}>
          {line.text.length > 0 ? line.text : " "}
        </Text>
      ))}
      <ScrollIndicators above={top} below={Math.max(0, lines.length - top - visibleRows)} />
    </PickerFrame>
  );
}
