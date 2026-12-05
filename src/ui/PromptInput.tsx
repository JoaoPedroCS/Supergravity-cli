import React, { useMemo, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useWindowSize } from "ink";
import type { AvailableCommand } from "../types/acp.js";
import {
  LOCAL_SLASH_COMMANDS,
  type PickerKind,
} from "./slash-commands.js";
import { resolveValidSessionColor } from "./session-colors.js";
import {
  adjustScrollWindow,
  COLUMN_GAP,
  computeSlashMenuWidths,
  formatSingleLineDescription,
  formatSlashCommandLabel,
  MAX_VISIBLE_SUGGESTIONS,
  padRight,
  truncateText,
  wrapDescriptionText,
} from "./slash-menu-layout.js";
import { isSgrMouseSequence } from "./terminal.js";

export type { PickerKind };

export interface PromptInputProps {
  disabled?: boolean;
  isTurnRunning: boolean;
  availableCommands: AvailableCommand[];
  /** Optional local session accent color for the prompt border. */
  accentColor?: string;
  /** Optional terminal column override (defaults to `useWindowSize().columns`). */
  columns?: number;
  onSubmit: (text: string) => void;
  onCancel: () => void;
  onOpenSwitcher: () => void;
  onOpenPicker: (kind: PickerKind) => void;
}

interface SlashSuggestion {
  name: string;
  description: string;
  hint?: string;
  pickerKind?: PickerKind;
}

interface InputState {
  value: string;
  cursor: number;
  suggestionIndex: number;
  windowStart: number;
}

const LOCAL_COMMANDS: readonly SlashSuggestion[] = LOCAL_SLASH_COMMANDS;

const LOCAL_PICKER_MAP = new Map<string, PickerKind>(
  LOCAL_COMMANDS.filter((cmd) => cmd.pickerKind !== undefined).map((cmd) => [
    `/${cmd.name}`,
    cmd.pickerKind!,
  ]),
);

function buildSuggestions(
  value: string,
  availableCommands: AvailableCommand[],
): SlashSuggestion[] {
  if (!value.startsWith("/") || /\s/.test(value)) {
    return [];
  }

  const query = value.slice(1).toLowerCase();
  const seen = new Set<string>(LOCAL_COMMANDS.map((c) => c.name.toLowerCase()));
  const all: SlashSuggestion[] = [...LOCAL_COMMANDS];

  for (const cmd of availableCommands) {
    const key = cmd.name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      all.push({
        name: cmd.name,
        description: cmd.description,
        hint: cmd.input?.hint,
      });
    }
  }

  const matches = all.filter((cmd) => cmd.name.toLowerCase().startsWith(query));
  // An exact name match is highlighted first so Enter acts on what was typed.
  const exactIdx = matches.findIndex((cmd) => cmd.name.toLowerCase() === query);
  if (exactIdx > 0) {
    const [exact] = matches.splice(exactIdx, 1);
    matches.unshift(exact!);
  }
  return matches;
}

function completionFor(suggestion: SlashSuggestion): string {
  return suggestion.pickerKind ? `/${suggestion.name}` : `/${suggestion.name} `;
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}

/** Normalize pasted or raw multi-char input so line breaks are always `\n`. */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** Move the cursor to the same column on the previous (-1) or next (+1) line. */
function moveCursorVertically(value: string, cursor: number, direction: -1 | 1): number | null {
  const lineStart = value.lastIndexOf("\n", cursor - 1) + 1;
  const column = cursor - lineStart;
  if (direction === -1) {
    if (lineStart === 0) {
      return null;
    }
    const prevStart = value.lastIndexOf("\n", lineStart - 2) + 1;
    return Math.min(prevStart + column, lineStart - 1);
  }
  const lineEnd = value.indexOf("\n", cursor);
  if (lineEnd === -1) {
    return null;
  }
  const nextStart = lineEnd + 1;
  const nextEnd = value.indexOf("\n", nextStart);
  return Math.min(nextStart + column, nextEnd === -1 ? value.length : nextEnd);
}

const EMPTY_STATE: InputState = {
  value: "",
  cursor: 0,
  suggestionIndex: 0,
  windowStart: 0,
};

function insertAt(state: InputState, text: string): InputState {
  return {
    value: state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor),
    cursor: state.cursor + text.length,
    suggestionIndex: 0,
    windowStart: 0,
  };
}

/**
 * Render the bottom prompt input bar with multi-line cursor editing (`\` + Enter or
 * Alt+Enter insert a line break; pastes use bracketed paste), `/` slash-command autocomplete,
 * local `/model` `/mode` `/thought` pickers, `←` session switcher shortcut, and `Esc` cancel.
 */
export function PromptInput({
  disabled = false,
  isTurnRunning,
  availableCommands,
  accentColor,
  columns,
  onSubmit,
  onCancel,
  onOpenSwitcher,
  onOpenPicker,
}: PromptInputProps): React.JSX.Element {
  const effectiveBorderColor = disabled
    ? "gray"
    : (resolveValidSessionColor(accentColor) ?? "cyan");
  const { columns: windowColumns } = useWindowSize();
  const terminalColumns = columns ?? windowColumns;

  const [state, setState] = useState<InputState>(EMPTY_STATE);
  const stateRef = useRef<InputState>(state);

  const commitState = (next: InputState): void => {
    stateRef.current = next;
    setState(next);
  };

  const suggestions = useMemo(
    () => buildSuggestions(state.value, availableCommands),
    [state.value, availableCommands],
  );

  useInput(
    (input, key) => {
      const current = stateRef.current;
      const currentSuggestions = buildSuggestions(
        current.value,
        availableCommands,
      );

      if (key.escape) {
        if (isTurnRunning) {
          onCancel();
        }
        return;
      }

      if (key.return && key.meta) {
        commitState(insertAt(current, "\n"));
        return;
      }

      if (key.return && current.cursor > 0 && current.value[current.cursor - 1] === "\\") {
        // "\" + Enter: replace the backslash with a line break.
        commitState({
          value:
            current.value.slice(0, current.cursor - 1) +
            "\n" +
            current.value.slice(current.cursor),
          cursor: current.cursor,
          suggestionIndex: 0,
          windowStart: 0,
        });
        return;
      }

      if (key.return) {
        const trimmed = current.value.trim().toLowerCase();
        const localPicker = LOCAL_PICKER_MAP.get(trimmed);
        if (localPicker) {
          commitState(EMPTY_STATE);
          onOpenPicker(localPicker);
          return;
        }

        // Enter on a highlighted suggestion acts on the selection instead of
        // sending partial typed text: picker commands open immediately, no-arg
        // commands execute right away, and arg commands insert `/<name> `.
        const highlighted =
          currentSuggestions.length > 0
            ? currentSuggestions[
                wrapIndex(current.suggestionIndex, currentSuggestions.length)
              ]
            : undefined;
        if (highlighted) {
          if (highlighted.pickerKind) {
            commitState(EMPTY_STATE);
            onOpenPicker(highlighted.pickerKind);
            return;
          }
          if (!highlighted.hint) {
            if (isTurnRunning) {
              return;
            }
            commitState(EMPTY_STATE);
            onSubmit(`/${highlighted.name}`);
            return;
          }
          const completed = completionFor(highlighted);
          commitState({
            value: completed,
            cursor: completed.length,
            suggestionIndex: 0,
            windowStart: 0,
          });
          return;
        }

        if (isTurnRunning) {
          return;
        }

        if (current.value.trim().length > 0) {
          const submitted = current.value;
          commitState(EMPTY_STATE);
          onSubmit(submitted);
        }
        return;
      }

      if (key.tab) {
        if (currentSuggestions.length > 0) {
          const chosen =
            currentSuggestions[
              wrapIndex(current.suggestionIndex, currentSuggestions.length)
            ];
          if (chosen) {
            const completed = completionFor(chosen);
            commitState({
              value: completed,
              cursor: completed.length,
              suggestionIndex: 0,
              windowStart: 0,
            });
          }
        }
        return;
      }

      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1;
        if (currentSuggestions.length > 0) {
          const nextIndex = wrapIndex(
            current.suggestionIndex + direction,
            currentSuggestions.length,
          );
          const nextWindowStart = adjustScrollWindow(
            current.windowStart,
            nextIndex,
            currentSuggestions.length,
            MAX_VISIBLE_SUGGESTIONS,
          );
          commitState({
            ...current,
            suggestionIndex: nextIndex,
            windowStart: nextWindowStart,
          });
          return;
        }
        const nextCursor = moveCursorVertically(current.value, current.cursor, direction);
        if (nextCursor !== null) {
          commitState({ ...current, cursor: nextCursor });
        }
        return;
      }

      if (key.leftArrow) {
        if (current.value.length === 0) {
          onOpenSwitcher();
        } else {
          commitState({
            ...current,
            cursor: Math.max(0, current.cursor - 1),
          });
        }
        return;
      }

      if (key.rightArrow) {
        commitState({
          ...current,
          cursor: Math.min(current.value.length, current.cursor + 1),
        });
        return;
      }

      if (key.backspace || key.delete) {
        if (current.cursor > 0) {
          const nextValue =
            current.value.slice(0, current.cursor - 1) +
            current.value.slice(current.cursor);
          commitState({
            value: nextValue,
            cursor: current.cursor - 1,
            suggestionIndex: 0,
            windowStart: 0,
          });
        }
        return;
      }

      if (key.ctrl && input === "a") {
        commitState({ ...current, cursor: 0 });
        return;
      }

      if (key.ctrl && input === "e") {
        commitState({ ...current, cursor: current.value.length });
        return;
      }

      if (
        key.ctrl ||
        key.meta ||
        !input ||
        input.startsWith("\u001b") ||
        isSgrMouseSequence(input)
      ) {
        return;
      }

      // Terminals without bracketed paste deliver a paste as one raw chunk.
      commitState(insertAt(current, normalizeNewlines(input)));
    },
    { isActive: !disabled },
  );

  usePaste(
    (text) => {
      const normalized = normalizeNewlines(text);
      if (normalized.length > 0) {
        commitState(insertAt(stateRef.current, normalized));
      }
    },
    { isActive: !disabled },
  );

  const clampedSuggestionIndex =
    suggestions.length > 0 ? wrapIndex(state.suggestionIndex, suggestions.length) : 0;
  const effectiveWindowStart = adjustScrollWindow(
    state.windowStart,
    clampedSuggestionIndex,
    suggestions.length,
    MAX_VISIBLE_SUGGESTIONS,
  );
  const visibleSuggestions = suggestions.slice(
    effectiveWindowStart,
    effectiveWindowStart + MAX_VISIBLE_SUGGESTIONS,
  );
  const aboveCount = effectiveWindowStart;
  const belowCount = Math.max(
    0,
    suggestions.length - (effectiveWindowStart + visibleSuggestions.length),
  );
  const widths = useMemo(
    () => computeSlashMenuWidths(suggestions, terminalColumns),
    [suggestions, terminalColumns],
  );
  const descIndent = " ".repeat(widths.descIndentWidth);

  const beforeCursor = state.value.slice(0, state.cursor);
  const charAtCursor = state.value[state.cursor];
  // A cursor sitting on a line break is drawn as a highlighted blank before the break.
  const cursorChar = charAtCursor === undefined || charAtCursor === "\n" ? " " : charAtCursor;
  const afterCursor =
    charAtCursor === "\n"
      ? state.value.slice(state.cursor)
      : state.value.slice(state.cursor + 1);

  return (
    <Box flexDirection="column" flexShrink={0} width={columns}>
      {visibleSuggestions.length > 0 ? (
        <Box
          flexDirection="column"
          flexShrink={0}
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
        >
          {aboveCount > 0 ? <Text dimColor>{`↑ ${aboveCount} more`}</Text> : null}
          {visibleSuggestions.map((cmd, index) => {
            const isSelected = effectiveWindowStart + index === clampedSuggestionIndex;
            const prefix = isSelected ? "❯ " : "  ";
            const paddedName = padRight(
              truncateText(formatSlashCommandLabel(cmd), widths.nameColWidth),
              widths.nameColWidth,
            );
            const descLines = isSelected
              ? wrapDescriptionText(cmd.description, widths.descColWidth)
              : [formatSingleLineDescription(cmd.description, widths.descColWidth)];

            return (
              <Box key={cmd.name} flexDirection="column">
                <Box flexDirection="row">
                  <Box flexShrink={0}>
                    <Text color={isSelected ? "cyan" : undefined} bold={isSelected}>
                      {prefix}
                      {paddedName}
                    </Text>
                  </Box>
                  <Box flexShrink={0}>
                    <Text>{COLUMN_GAP}</Text>
                  </Box>
                  <Box flexShrink={0}>
                    <Text dimColor={!isSelected} wrap="truncate">
                      {descLines[0]}
                    </Text>
                  </Box>
                </Box>
                {descLines.slice(1).map((line, lineIdx) => (
                  <Box key={lineIdx} flexDirection="row">
                    <Text dimColor={!isSelected}>
                      {descIndent}
                      {line}
                    </Text>
                  </Box>
                ))}
              </Box>
            );
          })}
          {belowCount > 0 ? <Text dimColor>{`↓ ${belowCount} more`}</Text> : null}
        </Box>
      ) : null}

      <Box
        flexDirection="row"
        flexShrink={0}
        borderStyle="round"
        borderColor={effectiveBorderColor}
        paddingX={1}
      >
        <Text color={effectiveBorderColor} bold>
          {"> "}
        </Text>
        <Text>
          {beforeCursor}
          <Text inverse={!disabled}>{cursorChar}</Text>
          {afterCursor}
        </Text>
        {state.value.length === 0 ? (
          <Text dimColor>{"Type a message or /command... (\\ + Enter for a new line)"}</Text>
        ) : null}
      </Box>
    </Box>
  );
}
