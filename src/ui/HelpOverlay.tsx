import React, { useMemo, useState } from "react";
import { Text, useInput } from "ink";
import type { AvailableCommand } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { formatHelpText } from "./slash-commands.js";
import { wrapCells } from "./text-layout.js";
import { PickerFrame, ScrollIndicators } from "./use-windowed-list.js";

export interface HelpOverlayProps {
  availableCommands: readonly AvailableCommand[];
  columns: number;
  maxHeightRows: number;
  onClose: () => void;
}

// Border, title, spacer and the scroll indicator row.
const CHROME_ROWS = 5;
// Border and horizontal padding.
const CHROME_COLUMNS = 4;

function wrapHelpLine(line: string, width: number): string[] {
  if (!line.trim()) {
    return [""];
  }
  const indent = " ".repeat(line.length - line.trimStart().length);
  return wrapCells(line, Math.max(1, width - indent.length)).map((piece) => indent + piece);
}

/** Scrollable list of commands and keys. */
export function HelpOverlay({
  availableCommands,
  columns,
  maxHeightRows,
  onClose,
}: HelpOverlayProps): React.JSX.Element {
  const lines = useMemo(
    () =>
      stripTerminalControls(formatHelpText(availableCommands), { keepLayout: true })
        .split("\n")
        .flatMap((line) => wrapHelpLine(line, columns - CHROME_COLUMNS)),
    [availableCommands, columns],
  );
  const visibleRows = Math.max(1, maxHeightRows - CHROME_ROWS);
  const maxScroll = Math.max(0, lines.length - visibleRows);
  const [scrollTop, setScrollTop] = useState(0);
  const top = Math.min(scrollTop, maxScroll);

  useInput((input, key) => {
    if (key.escape || input === "?" || input === "q") {
      onClose();
      return;
    }
    const step = key.pageUp || key.pageDown ? visibleRows : 1;
    if (key.upArrow || key.pageUp) {
      setScrollTop((prev) => Math.max(0, Math.min(prev, maxScroll) - step));
    } else if (key.downArrow || key.pageDown) {
      setScrollTop((prev) => Math.min(maxScroll, prev + step));
    } else if (key.home) {
      setScrollTop(0);
    } else if (key.end) {
      setScrollTop(maxScroll);
    }
  });

  return (
    <PickerFrame title="Help" hint="↑/↓ PgUp/PgDn scroll · Esc close">
      {lines.slice(top, top + visibleRows).map((line, index) => (
        <Text key={top + index}>{line.length > 0 ? line : " "}</Text>
      ))}
      <ScrollIndicators above={top} below={Math.max(0, lines.length - top - visibleRows)} />
    </PickerFrame>
  );
}
