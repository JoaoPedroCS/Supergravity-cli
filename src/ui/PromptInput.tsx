import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useWindowSize } from "ink";
import type { AvailableCommand, PromptAttachments, PromptImage } from "../types/acp.js";
import {
  IMAGES_UNSUPPORTED_MESSAGE,
  readClipboardImage as readSystemClipboardImage,
} from "../input/clipboard.js";
import { imageFromPastedText } from "../input/image-path.js";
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

/** Imperative handle the App uses for Ctrl+C. */
export interface PromptInputHandle {
  /** Clear the typed text and attached images; returns false if there was nothing to clear. */
  clear(): boolean;
  /**
   * Put a draft back (e.g. after a failed send). `text` is the text the user saw, with
   * `[Image #N]` placeholders standing in for `images` in order. Returns false, changing
   * nothing, when the input already holds a new draft.
   */
  restore(draft: { text: string; images?: PromptImage[] }): boolean;
}

export interface PromptInputProps {
  ref?: React.Ref<PromptInputHandle>;
  disabled?: boolean;
  isTurnRunning: boolean;
  availableCommands: AvailableCommand[];
  /** Optional local session accent color for the prompt border. */
  accentColor?: string;
  /** Optional terminal column override (defaults to `useWindowSize().columns`). */
  columns?: number;
  /**
   * Called with the prompt text. When images are attached, their `[Image #N]` chips are
   * stripped from `text` and passed as `attachments` (with the chip text for the transcript).
   */
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
  onCancel: () => void;
  onOpenSwitcher: () => void;
  onOpenPicker: (kind: PickerKind) => void;
  /** Shift+Tab: cycle the permissions mode (handled by the parent). */
  onCycleMode?: () => void;
  /** Whether `agy acp` accepts image content blocks (`promptCapabilities.image`). */
  imagesSupported?: boolean;
  /** Shows an attachment problem (no image, missing tool, unsupported) to the user. */
  onAttachError?: (message: string) => void;
  /** Clipboard image reader (injectable for tests). */
  readClipboardImage?: () => Promise<PromptImage>;
}

interface ImageAttachment {
  id: number;
  image: PromptImage;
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
  /** Images whose `[Image #N]` chips live in `value`. */
  images: readonly ImageAttachment[];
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
  images: [],
};

function insertAt(state: InputState, text: string): InputState {
  return {
    ...state,
    value: state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor),
    cursor: state.cursor + text.length,
    suggestionIndex: 0,
    windowStart: 0,
  };
}

/*
 * An image chip is stored in `value` as ONE private-use character (U+E000 + id), so the
 * cursor, Backspace and edits treat it as a unit and typed "[Image #1]" text can never be
 * mistaken for it. It is only expanded to `[Image #N]` for display and the transcript.
 */
const CHIP_BASE = 0xe000;
const PRIVATE_USE_REGEX = /[\ue000-\uf8ff]/g;

function chipChar(id: number): string {
  return String.fromCharCode(CHIP_BASE + id);
}

function chipId(char: string | undefined): number | null {
  if (char === undefined || char.length !== 1) {
    return null;
  }
  const code = char.charCodeAt(0);
  return code > CHIP_BASE && code <= 0xf8ff ? code - CHIP_BASE : null;
}

/** Drop private-use characters from typed or pasted text so they can't pose as chips. */
function sanitizeInput(text: string): string {
  return text.replace(PRIVATE_USE_REGEX, "");
}

/** Expand chip characters to the `[Image #N]` text the user sees. */
function expandChips(text: string): string {
  return text.replace(PRIVATE_USE_REGEX, (char) => `[Image #${chipId(char) ?? "?"}]`);
}

/** Insert an `[Image #N] ` chip at the cursor, numbering from 1 per prompt. */
function attachImage(state: InputState, image: PromptImage): InputState {
  const id = state.images.reduce((max, item) => Math.max(max, item.id), 0) + 1;
  return {
    ...insertAt(state, `${chipChar(id)} `),
    images: [...state.images, { id, image }],
  };
}

/** Rebuild an input state from displayed text, turning `[Image #N]` placeholders back into chips. */
function draftToState(text: string, images: readonly PromptImage[]): InputState {
  const attached: ImageAttachment[] = [];
  let value = sanitizeInput(text).replace(/\[Image #\d+\]/g, (match) => {
    const image = images[attached.length];
    if (!image) {
      return match;
    }
    const id = attached.length + 1;
    attached.push({ id, image });
    return chipChar(id);
  });
  for (const image of images.slice(attached.length)) {
    const id = attached.length + 1;
    attached.push({ id, image });
    value += `${chipChar(id)} `;
  }
  return { ...EMPTY_STATE, value, cursor: value.length, images: attached };
}

/** Remove one character; removing a chip also drops its image. */
function deleteCharAt(state: InputState, index: number): InputState {
  const removedId = chipId(state.value[index]);
  return {
    ...state,
    value: state.value.slice(0, index) + state.value.slice(index + 1),
    cursor: index,
    suggestionIndex: 0,
    windowStart: 0,
    images:
      removedId === null ? state.images : state.images.filter((item) => item.id !== removedId),
  };
}

/** Split the input into the text sent to agy (chips removed) and the attached images. */
function collectAttachments(state: InputState): {
  text: string;
  images: PromptImage[];
  displayText: string;
  /** True when a chip leads the input and text follows, so the image should lead the prompt. */
  imagesFirst: boolean;
} {
  const byId = new Map(state.images.map((item) => [item.id, item.image]));
  const images: PromptImage[] = [];
  const stripped = state.value.replace(/[\ue000-\uf8ff] ?/g, (match) => {
    const image = byId.get(chipId(match[0]) ?? -1);
    if (image) {
      images.push(image);
    }
    return "";
  });
  const text = images.length > 0 ? stripped.trim() : stripped;
  const first = state.value.trimStart()[0];
  const leadingChip = first !== undefined && byId.has(chipId(first) ?? -1);
  return {
    text,
    images,
    displayText: expandChips(state.value),
    imagesFirst: leadingChip && text.length > 0,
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
  onCycleMode,
  imagesSupported = false,
  onAttachError,
  readClipboardImage = readSystemClipboardImage,
  ref,
}: PromptInputProps): React.JSX.Element {
  const effectiveBorderColor = disabled
    ? "gray"
    : (resolveValidSessionColor(accentColor) ?? "cyan");
  const { columns: windowColumns } = useWindowSize();
  const terminalColumns = columns ?? windowColumns;

  const [state, setState] = useState<InputState>(EMPTY_STATE);
  const stateRef = useRef<InputState>(state);
  // A clipboard read that finishes after the input was cleared, submitted or unmounted
  // must not revive a chip: reads are tagged with a generation and dropped when stale.
  const clipboardGenRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const commitState = (next: InputState): void => {
    stateRef.current = next;
    setState(next);
  };
  /** Replace a draft that is being discarded (clear, submit, picker, completion). */
  const resetInput = (next: InputState): void => {
    clipboardGenRef.current += 1;
    commitState(next);
  };

  useImperativeHandle(
    ref,
    () => ({
      clear: () => {
        // Invalidate any in-flight clipboard read even when there is nothing to clear.
        clipboardGenRef.current += 1;
        const current = stateRef.current;
        if (current.value.length === 0 && current.images.length === 0) {
          return false;
        }
        resetInput(EMPTY_STATE);
        return true;
      },
      restore: (draft) => {
        const current = stateRef.current;
        if (current.value.length > 0 || current.images.length > 0) {
          return false;
        }
        resetInput(draftToState(draft.text, draft.images ?? []));
        return true;
      },
    }),
    [],
  );

  const triggerClipboardImageRead = (): void => {
    if (!imagesSupported) {
      onAttachError?.(IMAGES_UNSUPPORTED_MESSAGE);
      return;
    }
    const gen = clipboardGenRef.current;
    const isStale = (): boolean => !mountedRef.current || gen !== clipboardGenRef.current;
    void readClipboardImage().then(
      (image) => {
        if (isStale()) {
          return;
        }
        commitState(attachImage(stateRef.current, image));
      },
      (error: unknown) => {
        if (isStale()) {
          return;
        }
        onAttachError?.(error instanceof Error ? error.message : String(error));
      },
    );
  };

  /**
   * Insert pasted text, or attach it as an image when it is a path to a .png/.jpg/.webp
   * file (pasted or dragged in). Without image support the path stays as text.
   */
  const insertPastedText = (raw: string): void => {
    const text = sanitizeInput(normalizeNewlines(raw));
    if (text.length === 0) {
      return;
    }
    let image: PromptImage | null = null;
    try {
      image = imageFromPastedText(text, { imagesSupported });
    } catch (error) {
      onAttachError?.(error instanceof Error ? error.message : String(error));
    }
    if (image) {
      commitState(attachImage(stateRef.current, image));
      return;
    }
    commitState(insertAt(stateRef.current, text));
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
          images: current.images,
        });
        return;
      }

      if (key.return) {
        const trimmed = current.value.trim().toLowerCase();
        const localPicker = LOCAL_PICKER_MAP.get(trimmed);
        if (localPicker) {
          resetInput(EMPTY_STATE);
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
            resetInput(EMPTY_STATE);
            onOpenPicker(highlighted.pickerKind);
            return;
          }
          if (!highlighted.hint) {
            if (isTurnRunning) {
              return;
            }
            resetInput(EMPTY_STATE);
            onSubmit(`/${highlighted.name}`);
            return;
          }
          const completed = completionFor(highlighted);
          resetInput({
            value: completed,
            cursor: completed.length,
            suggestionIndex: 0,
            windowStart: 0,
            images: [],
          });
          return;
        }

        if (isTurnRunning) {
          return;
        }

        if (current.value.trim().length > 0) {
          const { text, images, displayText, imagesFirst } = collectAttachments(current);
          resetInput(EMPTY_STATE);
          if (images.length > 0) {
            onSubmit(text, { images, displayText, ...(imagesFirst ? { imagesFirst } : {}) });
          } else {
            onSubmit(text);
          }
        }
        return;
      }

      if (key.tab && key.shift) {
        onCycleMode?.();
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
            resetInput({
              value: completed,
              cursor: completed.length,
              suggestionIndex: 0,
              windowStart: 0,
              images: [],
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

      if (key.backspace) {
        if (current.cursor > 0) {
          // A chip is one character: Backspace removes the whole chip and its image.
          commitState(deleteCharAt(current, current.cursor - 1));
        }
        return;
      }

      if (key.delete) {
        if (current.cursor < current.value.length) {
          // Forward Delete removes the character (or chip + image) under the cursor.
          commitState(deleteCharAt(current, current.cursor));
        }
        return;
      }

      if (key.ctrl && input === "v") {
        triggerClipboardImageRead();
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
      if (input.length > 1) {
        insertPastedText(input);
        return;
      }
      commitState(insertAt(current, sanitizeInput(input)));
    },
    { isActive: !disabled },
  );

  usePaste(
    (text) => {
      // An empty bracketed paste is how terminals report a non-text (image) clipboard.
      if (text.length === 0) {
        triggerClipboardImageRead();
        return;
      }
      insertPastedText(text);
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

  const beforeCursor = expandChips(state.value.slice(0, state.cursor));
  const charAtCursor = state.value[state.cursor];
  // A cursor sitting on a line break is drawn as a highlighted blank before the break.
  const cursorChar =
    charAtCursor === undefined || charAtCursor === "\n" ? " " : expandChips(charAtCursor);
  const afterCursor = expandChips(
    charAtCursor === "\n"
      ? state.value.slice(state.cursor)
      : state.value.slice(state.cursor + 1),
  );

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
