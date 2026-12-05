import React, { useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { AvailableCommand } from "../types/acp.js";

export type PickerKind = "model" | "mode" | "thought_level";

export interface PromptInputProps {
  disabled?: boolean;
  isTurnRunning: boolean;
  availableCommands: AvailableCommand[];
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
}

const LOCAL_COMMANDS: readonly SlashSuggestion[] = [
  { name: "model", description: "Switch ACP model", pickerKind: "model" },
  { name: "mode", description: "Switch ACP mode", pickerKind: "mode" },
  {
    name: "thought",
    description: "Switch thinking level",
    pickerKind: "thought_level",
  },
];

const LOCAL_PICKER_MAP = new Map<string, PickerKind>(
  LOCAL_COMMANDS.map((cmd) => [`/${cmd.name}`, cmd.pickerKind!]),
);

const MAX_VISIBLE_SUGGESTIONS = 6;

function buildSuggestions(
  value: string,
  availableCommands: AvailableCommand[],
): SlashSuggestion[] {
  if (!value.startsWith("/") || value.includes(" ")) {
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

/**
 * Render the bottom prompt input bar with cursor editing, `/` slash-command autocomplete,
 * local `/model` `/mode` `/thought` pickers, `←` session switcher shortcut, and `Esc` cancel.
 */
export function PromptInput({
  disabled = false,
  isTurnRunning,
  availableCommands,
  onSubmit,
  onCancel,
  onOpenSwitcher,
  onOpenPicker,
}: PromptInputProps): React.JSX.Element {
  const [state, setState] = useState<InputState>({
    value: "",
    cursor: 0,
    suggestionIndex: 0,
  });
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

      if (key.return) {
        const trimmed = current.value.trim().toLowerCase();
        const localPicker = LOCAL_PICKER_MAP.get(trimmed);
        if (localPicker) {
          commitState({ value: "", cursor: 0, suggestionIndex: 0 });
          onOpenPicker(localPicker);
          return;
        }

        // Enter on a highlighted suggestion completes it instead of sending the
        // partial text. A fully typed argument-less command is sent as is.
        const highlighted =
          currentSuggestions.length > 0
            ? currentSuggestions[
                wrapIndex(current.suggestionIndex, currentSuggestions.length)
              ]
            : undefined;
        if (highlighted) {
          const isExact =
            current.value.slice(1).toLowerCase() ===
            highlighted.name.toLowerCase();
          if (!isExact || highlighted.hint !== undefined) {
            const completed = completionFor(highlighted);
            commitState({
              value: completed,
              cursor: completed.length,
              suggestionIndex: 0,
            });
            return;
          }
        }

        if (isTurnRunning) {
          return;
        }

        if (current.value.trim().length > 0) {
          const submitted = current.value;
          commitState({ value: "", cursor: 0, suggestionIndex: 0 });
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
            });
          }
        }
        return;
      }

      if (key.upArrow) {
        if (currentSuggestions.length > 0) {
          const nextIdx =
            (current.suggestionIndex - 1 + currentSuggestions.length) %
            currentSuggestions.length;
          commitState({ ...current, suggestionIndex: nextIdx });
        }
        return;
      }

      if (key.downArrow) {
        if (currentSuggestions.length > 0) {
          const nextIdx =
            (current.suggestionIndex + 1) % currentSuggestions.length;
          commitState({ ...current, suggestionIndex: nextIdx });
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

      if (key.ctrl || key.meta || !input || input.startsWith("\u001b")) {
        return;
      }

      const nextValue =
        current.value.slice(0, current.cursor) +
        input +
        current.value.slice(current.cursor);
      commitState({
        value: nextValue,
        cursor: current.cursor + input.length,
        suggestionIndex: 0,
      });
    },
    { isActive: !disabled },
  );

  const clampedSuggestionIndex =
    suggestions.length > 0 ? wrapIndex(state.suggestionIndex, suggestions.length) : 0;
  const windowStart = Math.max(
    0,
    Math.min(
      clampedSuggestionIndex - MAX_VISIBLE_SUGGESTIONS + 1,
      suggestions.length - MAX_VISIBLE_SUGGESTIONS,
    ),
  );
  const visibleSuggestions = suggestions.slice(
    windowStart,
    windowStart + MAX_VISIBLE_SUGGESTIONS,
  );

  const beforeCursor = state.value.slice(0, state.cursor);
  const cursorChar = state.value[state.cursor] ?? " ";
  const afterCursor = state.value.slice(state.cursor + 1);

  return (
    <Box flexDirection="column">
      {visibleSuggestions.length > 0 ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
        >
          {visibleSuggestions.map((cmd, index) => {
            const isSelected = windowStart + index === clampedSuggestionIndex;
            return (
              <Box key={cmd.name} flexDirection="row" gap={1}>
                <Text color={isSelected ? "cyan" : undefined} bold={isSelected}>
                  {isSelected ? "❯" : " "} /{cmd.name}
                  {cmd.hint ? ` <${cmd.hint}>` : ""}
                </Text>
                <Text dimColor>{cmd.description}</Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      <Box
        flexDirection="row"
        borderStyle="round"
        borderColor={disabled ? "gray" : "cyan"}
        paddingX={1}
      >
        <Text color={disabled ? "gray" : "cyan"} bold>
          {"> "}
        </Text>
        <Text>
          {beforeCursor}
          <Text inverse={!disabled}>{cursorChar}</Text>
          {afterCursor}
        </Text>
        {state.value.length === 0 ? (
          <Text dimColor>Type a message or /command...</Text>
        ) : null}
      </Box>
    </Box>
  );
}
