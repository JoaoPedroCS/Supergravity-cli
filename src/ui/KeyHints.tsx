import React from "react";
import { Text } from "ink";
import { cellWidth, useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";

export interface KeyHint {
  readonly keys: string;
  readonly action: string;
}

export interface KeyHintsProps {
  hints: readonly KeyHint[];
  /** Maximum width in terminal cells; defaults to the terminal width. */
  maxWidth?: number;
}

const SEPARATOR = " · ";
const SEPARATOR_WIDTH = 3;

function hintWidth(keys: string, action: string): number {
  return action.length > 0 ? cellWidth(keys) + 1 + cellWidth(action) : cellWidth(keys);
}

/**
 * Fit as many hints as possible into `maxWidth` terminal cells in priority order,
 * normalizing actions to lowercase and dropping lower-priority hints whole from the end.
 */
export function fitKeyHints(hints: readonly KeyHint[], maxWidth?: number): KeyHint[] {
  const normalized = hints.map((hint) => ({
    keys: hint.keys,
    action: hint.action.toLowerCase(),
  }));
  if (maxWidth === undefined || !Number.isFinite(maxWidth)) {
    return normalized;
  }
  const budget = Math.floor(maxWidth);
  if (budget <= 0) {
    return [];
  }
  const kept: KeyHint[] = [];
  let used = 0;
  for (const hint of normalized) {
    const width = hintWidth(hint.keys, hint.action);
    const nextWidth = kept.length === 0 ? width : used + SEPARATOR_WIDTH + width;
    if (nextWidth > budget) {
      break;
    }
    kept.push(hint);
    used = nextWidth;
  }
  return kept;
}

/**
 * Shared overlay key-hint line: keys in the normal text color, lowercase actions dimmed,
 * joined by `" · "`, dropping lowest-priority hints whole when `maxWidth` is tight.
 */
export function KeyHints({ hints, maxWidth }: KeyHintsProps): React.JSX.Element | null {
  const { semantic } = useTheme();
  const terminalColumns = useTerminalColumns(maxWidth !== undefined ? Math.max(1, maxWidth) : undefined);
  const effectiveMaxWidth = maxWidth ?? terminalColumns;
  const visible = fitKeyHints(hints, effectiveMaxWidth);
  if (visible.length === 0) {
    return null;
  }
  const mutedProps = { color: semantic.textMuted, dimColor: !semantic.textMuted };
  return (
    <Text wrap="truncate">
      {visible.map((hint, index) => (
        <React.Fragment key={`${hint.keys}-${hint.action}-${index}`}>
          {index > 0 ? <Text {...mutedProps}>{SEPARATOR}</Text> : null}
          <Text>{hint.keys}</Text>
          {hint.action.length > 0 ? <Text {...mutedProps}>{` ${hint.action}`}</Text> : null}
        </React.Fragment>
      ))}
    </Text>
  );
}
