import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useStdin } from "ink";
import type { AvailableCommand, PromptAttachments, PromptImage } from "../types/acp.js";
import {
  IMAGES_UNSUPPORTED_MESSAGE,
  readClipboardContent as readSystemClipboardContent,
  writeClipboardText as defaultWriteClipboardText,
  type ClipboardContent,
} from "../input/clipboard.js";
import { imageFromPastedText } from "../input/image-path.js";
import {
  buildSlashSuggestions,
  LOCAL_SLASH_COMMANDS,
  SLASH_GROUP_LABELS,
  type PickerKind,
  type SlashSuggestion,
} from "./slash-commands.js";
import { resolveValidSessionColor } from "./session-colors.js";
import {
  adjustScrollWindow,
  formatSlashCommandLabel,
  MAX_VISIBLE_SUGGESTIONS,
} from "./slash-menu-layout.js";
import {
  filterWorkspaceEntries,
  findActiveMention,
  formatMentionInsertion,
  listWorkspaceEntries as listWorkspaceFiles,
  type ActiveMention,
  type WorkspaceEntry,
} from "../input/workspace-files.js";
import type { FileIconMode } from "../store/local-config.js";
import { iconForPath } from "./file-icons.js";
import { PromptDropdown, type DropdownItem } from "./PromptDropdown.js";
import {
  EMPTY_STATE,
  attachImage,
  chipId,
  collectAttachments,
  draftToState,
  expandChips,
  getSelectionRange,
  handleEditingKey,
  insertAt,
  isCtrlShiftC,
  moveCursor,
  normalizeNewlines,
  sanitizeInput,
  type InputState,
} from "./prompt-editing.js";
import { moveCursorVerticallyVisual } from "./prompt-wrap.js";
import { isSgrMouseSequence } from "./terminal.js";
import { useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";

export { normalizeNewlines } from "./prompt-editing.js";

const CTRL_ENTER_SEQ_RE = /^(?:\u001b)?(?:\[13;5u|\[27;5;13~)$/;

/** Match Ctrl+Enter CSI-u (`\u001b[13;5u`) and xterm modifyOtherKeys (`\u001b[27;5;13~`), with or without Ink-stripped ESC. */
export function isCtrlEnterSequence(input: string): boolean {
  return CTRL_ENTER_SEQ_RE.test(input);
}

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
  /** Copy the selected text to the clipboard; returns false when nothing is selected. */
  copySelection(): boolean;
}

export interface PendingDraft {
  id: number;
  text: string;
  images?: PromptImage[];
}

export interface PromptInputProps {
  ref?: React.Ref<PromptInputHandle>;
  disabled?: boolean;
  isTurnRunning: boolean;
  availableCommands: AvailableCommand[];
  /** Optional local session accent color for the prompt border. */
  accentColor?: string;
  /** Label drawn in the top border (the effort, when the header is not sticky). */
  borderLabel?: { text: string; color?: string };
  /** Optional terminal column override (defaults to `useTerminalColumns()`). */
  columns?: number;
  /** Declarative draft to restore into an empty input (e.g. failed Agents-view submit). */
  pendingDraft?: PendingDraft | null;
  onPendingDraftConsumed?: (id: number) => void;
  /**
   * Called with the prompt text. When images are attached, their `[Image #N]` chips are
   * stripped from `text` and passed as `attachments` (with the chip text for the transcript).
   */
  /** Called on Enter, also while a turn runs (the App queues the prompt then). */
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
  /** Called on Ctrl+Enter to interrupt any running turn and send immediately. */
  onForceSend?: (text: string, attachments?: PromptAttachments) => void;
  /** Enter on an empty prompt (resumes a paused queue). */
  onSubmitEmpty?: () => void;
  /** ↑ on an empty prompt; true when a queued prompt was moved back into the input. */
  onRecallQueued?: () => boolean;
  onCancel: () => void;
  onOpenSwitcher: () => void;
  onOpenPicker: (kind: PickerKind) => void;
  /** Called when `?` is pressed on an empty prompt. */
  onOpenHelp?: () => void;
  /** Placeholder shown when the prompt is empty. */
  placeholder?: string;
  /** Shift+Tab: cycle the permissions mode (handled by the parent). */
  onCycleMode?: () => void;
  /** Whether `agy acp` accepts image content blocks (`promptCapabilities.image`). */
  imagesSupported?: boolean;
  /** Shows an attachment problem (no image, missing tool, unsupported) to the user. */
  onAttachError?: (message: string) => void;
  /** Unified clipboard reader (injectable for tests). */
  readClipboardContent?: () => Promise<ClipboardContent>;
  /** Legacy clipboard image reader (injectable for tests; wrapped when readClipboardContent is omitted). */
  readClipboardImage?: () => Promise<PromptImage>;
  /** Called when the user copies selected prompt text with Ctrl+Shift+C. */
  onCopySelection?: (text: string) => void;
  /** Clipboard text writer (injectable for tests when `onCopySelection` is not provided). */
  writeClipboardText?: (text: string) => Promise<void>;
  /** Workspace root used for inline `@` file/folder mention autocomplete. */
  workspaceRoot?: string;
  /** File icon mode for inline `@` mention suggestions. */
  fileIcons?: FileIconMode;
  /** Workspace file lister (injectable for tests). */
  listWorkspaceEntries?: (root: string) => Promise<WorkspaceEntry[]>;
}

const LOCAL_PICKER_MAP = new Map<string, PickerKind>(
  LOCAL_SLASH_COMMANDS.filter((cmd) => cmd.pickerKind !== undefined).map((cmd) => [
    `/${cmd.name}`,
    cmd.pickerKind!,
  ]),
);

const HIDDEN_LOCAL_PICKER_MAP = new Map<string, PickerKind>(
  LOCAL_SLASH_COMMANDS.filter(
    (cmd) => cmd.pickerKind !== undefined && cmd.hiddenFromAutocomplete === true,
  ).map((cmd) => [`/${cmd.name}`, cmd.pickerKind!]),
);

const MAX_MENTION_RESULTS = 50;

function getSlashSuggestions(
  value: string,
  availableCommands: AvailableCommand[],
): SlashSuggestion[] {
  if (!value.startsWith("/") || /\s/.test(value)) {
    return [];
  }
  return buildSlashSuggestions(value.slice(1), availableCommands);
}

interface ActiveMentionMatches {
  mention: ActiveMention;
  matches: WorkspaceEntry[];
}

function getActiveMentionMatches(
  value: string,
  cursor: number,
  workspaceRoot: string | undefined,
  entries: readonly WorkspaceEntry[],
): ActiveMentionMatches | null {
  if (workspaceRoot === undefined) {
    return null;
  }
  const mention = findActiveMention(value, cursor);
  if (!mention) {
    return null;
  }
  return {
    mention,
    matches: filterWorkspaceEntries(entries, mention.query, MAX_MENTION_RESULTS),
  };
}

function completionFor(suggestion: SlashSuggestion): string {
  return suggestion.pickerKind ? `/${suggestion.name}` : `/${suggestion.name} `;
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}

/**
 * Render the bottom prompt input bar with multi-line cursor editing (`\` + Enter or
 * Alt+Enter insert a line break; pastes use bracketed paste), `/` slash-command autocomplete,
 * local `/model` `/mode` `/thought` pickers, `←` session switcher shortcut, and `Esc` cancel.
 */
export const PromptInput = React.memo(function PromptInput({
  disabled = false,
  isTurnRunning,
  availableCommands,
  accentColor,
  borderLabel,
  columns,
  pendingDraft = null,
  onPendingDraftConsumed,
  onSubmit,
  onForceSend,
  onSubmitEmpty,
  onRecallQueued,
  onCancel,
  onOpenSwitcher,
  onOpenPicker,
  onOpenHelp,
  placeholder = "/commands to see available commands",
  onCycleMode,
  imagesSupported = false,
  onAttachError,
  readClipboardContent,
  readClipboardImage,
  onCopySelection,
  writeClipboardText,
  workspaceRoot,
  fileIcons = "unicode",
  listWorkspaceEntries = listWorkspaceFiles,
  ref,
}: PromptInputProps): React.JSX.Element {
  const { accent } = useTheme();
  const effectiveBorderColor = disabled
    ? "gray"
    : (resolveValidSessionColor(accentColor) ?? accent);
  const terminalColumns = useTerminalColumns(columns);
  const { stdin } = useStdin();

  const [state, setState] = useState<InputState>(EMPTY_STATE);
  const stateRef = useRef<InputState>(state);
  const desiredColRef = useRef<number | null>(null);
  const [dropdownDismissed, setDropdownDismissed] = useState(false);
  const dropdownDismissedRef = useRef(false);
  const suggestionNavigatedRef = useRef(false);
  const [workspaceEntries, setWorkspaceEntries] = useState<WorkspaceEntry[]>([]);
  const workspaceEntriesRef = useRef<WorkspaceEntry[]>([]);
  const loadedRootRef = useRef<string | null>(null);
  const fetchGenRef = useRef(0);
  // A clipboard read that finishes after the input was cleared, submitted or unmounted
  // must not revive a chip: reads are tagged with a generation and dropped when stale.
  const clipboardGenRef = useRef(0);
  const consumedDraftIdRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    fetchGenRef.current += 1;
    loadedRootRef.current = null;
    workspaceEntriesRef.current = [];
    setWorkspaceEntries([]);
  }, [workspaceRoot]);

  const commitState = (next: InputState, preserveDesiredCol = false): void => {
    if (!preserveDesiredCol) {
      desiredColRef.current = null;
    }
    if (next.value !== stateRef.current.value) {
      suggestionNavigatedRef.current = false;
      if (dropdownDismissedRef.current) {
        dropdownDismissedRef.current = false;
        setDropdownDismissed(false);
      }
    }
    stateRef.current = next;
    setState(next);
  };
  /** Replace a draft that is being discarded (clear, submit, picker, completion). */
  const resetInput = (next: InputState): void => {
    clipboardGenRef.current += 1;
    desiredColRef.current = null;
    suggestionNavigatedRef.current = false;
    if (dropdownDismissedRef.current) {
      dropdownDismissedRef.current = false;
      setDropdownDismissed(false);
    }
    commitState(next);
  };

  useEffect(() => {
    if (!pendingDraft || consumedDraftIdRef.current === pendingDraft.id) {
      return;
    }
    consumedDraftIdRef.current = pendingDraft.id;
    const current = stateRef.current;
    if (current.value.length === 0 && current.images.length === 0) {
      resetInput(draftToState(pendingDraft.text, pendingDraft.images ?? []));
    }
    onPendingDraftConsumed?.(pendingDraft.id);
  }, [pendingDraft, onPendingDraftConsumed]);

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
      copySelection: () => copySelectedTextRef.current(),
    }),
    [],
  );

  const triggerClipboardPaste = (): void => {
    if (!readClipboardContent && readClipboardImage && !imagesSupported) {
      onAttachError?.(IMAGES_UNSUPPORTED_MESSAGE);
      return;
    }
    const read =
      readClipboardContent ??
      (readClipboardImage
        ? async (): Promise<ClipboardContent> => ({
            kind: "image",
            image: await readClipboardImage(),
          })
        : readSystemClipboardContent);
    const gen = clipboardGenRef.current;
    const isStale = (): boolean => !mountedRef.current || gen !== clipboardGenRef.current;
    void read().then(
      (content) => {
        if (isStale()) {
          return;
        }
        if (content.kind === "image") {
          if (!imagesSupported) {
            onAttachError?.(IMAGES_UNSUPPORTED_MESSAGE);
            return;
          }
          commitState(attachImage(stateRef.current, content.image));
          return;
        }
        insertPastedText(content.text);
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
    () => getSlashSuggestions(state.value, availableCommands),
    [state.value, availableCommands],
  );
  const mentionState = useMemo(
    () =>
      suggestions.length > 0
        ? null
        : getActiveMentionMatches(state.value, state.cursor, workspaceRoot, workspaceEntries),
    [suggestions.length, state.value, state.cursor, workspaceRoot, workspaceEntries],
  );

  useEffect(() => {
    if (
      !mentionState ||
      dropdownDismissed ||
      workspaceRoot === undefined ||
      loadedRootRef.current === workspaceRoot
    ) {
      return;
    }
    loadedRootRef.current = workspaceRoot;
    const gen = ++fetchGenRef.current;
    void listWorkspaceEntries(workspaceRoot).then(
      (entries) => {
        if (!mountedRef.current || gen !== fetchGenRef.current) {
          return;
        }
        workspaceEntriesRef.current = entries;
        setWorkspaceEntries(entries);
      },
      () => {
        // listWorkspaceEntries is expected never to throw, but ignore rejections safely.
      },
    );
  }, [mentionState, dropdownDismissed, workspaceRoot, listWorkspaceEntries]);

  const applyMentionCompletion = (
    current: InputState,
    mention: ActiveMention,
    entry: WorkspaceEntry,
  ): void => {
    const insertion = formatMentionInsertion(entry);
    const nextValue =
      current.value.slice(0, mention.start) + insertion + current.value.slice(mention.end);
    commitState({
      ...current,
      value: nextValue,
      cursor: mention.start + insertion.length,
      selectionAnchor: null,
      suggestionIndex: 0,
      windowStart: 0,
    });
  };

  const dispatchWithAttachments = (
    current: InputState,
    handler: (text: string, attachments?: PromptAttachments) => void,
  ): void => {
    const { text, images, displayText, imagesFirst } = collectAttachments(current);
    resetInput(EMPTY_STATE);
    if (images.length > 0) {
      handler(text, { images, displayText, ...(imagesFirst ? { imagesFirst } : {}) });
    } else {
      handler(text);
    }
  };

  const triggerForceSendRef = useRef<() => void>(() => {});
  triggerForceSendRef.current = () => {
    if (!onForceSend) {
      return;
    }
    const current = stateRef.current;
    if (current.value.trim().length > 0 || current.images.length > 0) {
      dispatchWithAttachments(current, onForceSend);
    } else if (isTurnRunning) {
      onForceSend("");
    }
  };

  const copySelectedTextRef = useRef<() => boolean>(() => false);
  copySelectedTextRef.current = () => {
    const sel = getSelectionRange(stateRef.current);
    if (!sel) {
      return false;
    }
    const selected = expandChips(stateRef.current.value.slice(sel.start, sel.end));
    if (onCopySelection) {
      onCopySelection(selected);
      return true;
    }
    const write = writeClipboardText ?? defaultWriteClipboardText;
    void write(selected).catch((error: unknown) => {
      onAttachError?.(error instanceof Error ? error.message : String(error));
    });
    return true;
  };

  // Ink drops unrecognized CSI sequences (xterm modifyOtherKeys Ctrl+Enter `\u001b[27;5;13~`
  // and Ctrl+Shift+C `\u001b[27;6;67~`) before `useInput`, so observe them on `stdin` data events.
  useEffect(() => {
    if (disabled || !stdin) {
      return undefined;
    }
    const onData = (raw: Buffer | string) => {
      const chunk = typeof raw === "string" ? raw : raw.toString("utf8");
      if (!chunk.includes("\u001b[200~")) {
        if (chunk.includes("\u001b[27;5;13~")) {
          triggerForceSendRef.current();
          return;
        }
        if (chunk.includes("\u001b[27;6;67~") || chunk.includes("\u001b[27;6;99~")) {
          copySelectedTextRef.current();
        }
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [disabled, stdin]);

  useInput(
    (input, key) => {
      const current = stateRef.current;
      const currentSuggestions = dropdownDismissedRef.current
        ? []
        : getSlashSuggestions(current.value, availableCommands);
      const currentMention =
        dropdownDismissedRef.current || currentSuggestions.length > 0
          ? null
          : getActiveMentionMatches(
              current.value,
              current.cursor,
              workspaceRoot,
              workspaceEntriesRef.current,
            );
      const currentMentionMatches = currentMention?.matches ?? [];

      if (key.escape) {
        if (currentSuggestions.length > 0 || currentMentionMatches.length > 0) {
          dropdownDismissedRef.current = true;
          setDropdownDismissed(true);
          return;
        }
        if (!isTurnRunning && getSelectionRange(current) !== null) {
          commitState({ ...current, selectionAnchor: null });
          return;
        }
        if (isTurnRunning) {
          onCancel();
        }
        return;
      }

      if (key.ctrl && input === "x") {
        if (isTurnRunning) {
          onCancel();
        }
        return;
      }

      if ((key.return && key.ctrl) || isCtrlEnterSequence(input)) {
        triggerForceSendRef.current();
        return;
      }

      if (key.return && key.meta) {
        commitState(insertAt(current, "\n"));
        return;
      }

      if (
        key.return &&
        getSelectionRange(current) === null &&
        current.cursor > 0 &&
        current.value[current.cursor - 1] === "\\"
      ) {
        // "\" + Enter: replace the backslash with a line break.
        commitState({
          value:
            current.value.slice(0, current.cursor - 1) +
            "\n" +
            current.value.slice(current.cursor),
          cursor: current.cursor,
          selectionAnchor: null,
          suggestionIndex: 0,
          windowStart: 0,
          images: current.images,
        });
        return;
      }

      if (key.return) {
        // Hidden local picker aliases (e.g. /mode) are omitted from the dropdown, so
        // typing the exact alias + Enter opens its picker unless the user arrow-navigated.
        if (!suggestionNavigatedRef.current) {
          const hiddenPicker = HIDDEN_LOCAL_PICKER_MAP.get(current.value.trim().toLowerCase());
          if (hiddenPicker) {
            resetInput(EMPTY_STATE);
            onOpenPicker(hiddenPicker);
            return;
          }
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
            resetInput(EMPTY_STATE);
            onSubmit(`/${highlighted.name}`);
            return;
          }
          const completed = completionFor(highlighted);
          resetInput({
            value: completed,
            cursor: completed.length,
            selectionAnchor: null,
            suggestionIndex: 0,
            windowStart: 0,
            images: [],
          });
          return;
        }

        // Fall back to exact local picker commands when no slash dropdown is active (e.g. after Esc).
        const localPicker = LOCAL_PICKER_MAP.get(current.value.trim().toLowerCase());
        if (localPicker) {
          resetInput(EMPTY_STATE);
          onOpenPicker(localPicker);
          return;
        }

        if (currentMention && currentMentionMatches.length > 0) {
          const chosen =
            currentMentionMatches[
              wrapIndex(current.suggestionIndex, currentMentionMatches.length)
            ];
          if (chosen) {
            applyMentionCompletion(current, currentMention.mention, chosen);
          }
          return;
        }

        if (current.value.length === 0 && current.images.length === 0) {
          onSubmitEmpty?.();
          return;
        }

        if (current.value.trim().length > 0) {
          dispatchWithAttachments(current, onSubmit);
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
              selectionAnchor: null,
              suggestionIndex: 0,
              windowStart: 0,
              images: [],
            });
          }
        } else if (currentMention && currentMentionMatches.length > 0) {
          const chosen =
            currentMentionMatches[
              wrapIndex(current.suggestionIndex, currentMentionMatches.length)
            ];
          if (chosen) {
            applyMentionCompletion(current, currentMention.mention, chosen);
          }
        }
        return;
      }

      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1;
        const activeCount =
          currentSuggestions.length > 0
            ? currentSuggestions.length
            : currentMentionMatches.length;
        if (!key.shift && activeCount > 0) {
          suggestionNavigatedRef.current = true;
          const nextIndex = wrapIndex(current.suggestionIndex + direction, activeCount);
          const nextWindowStart = adjustScrollWindow(
            current.windowStart,
            nextIndex,
            activeCount,
            MAX_VISIBLE_SUGGESTIONS,
          );
          commitState({
            ...current,
            suggestionIndex: nextIndex,
            windowStart: nextWindowStart,
          });
          return;
        }
        if (
          !key.shift &&
          key.upArrow &&
          current.value.length === 0 &&
          current.images.length === 0 &&
          onRecallQueued?.()
        ) {
          return;
        }
        // Border (2) + paddingX={1} (2) + "> " gutter (2) leaves terminalColumns - 6 cols for the text flex item.
        const innerWidth = Math.max(1, terminalColumns - 6);
        const moved = moveCursorVerticallyVisual(
          current.value,
          current.cursor,
          direction,
          innerWidth,
          {
            desiredCol: desiredColRef.current ?? undefined,
            firstLinePrefixCols: 0,
            charWidth: (ch) => (chipId(ch) !== null ? expandChips(ch).length : 1),
          },
        );
        if (moved !== null) {
          desiredColRef.current = moved.desiredCol;
          commitState(moveCursor(current, moved.cursor, key.shift), true);
        } else if (!key.shift && getSelectionRange(current) !== null) {
          commitState({ ...current, selectionAnchor: null });
        }
        return;
      }

      if (isCtrlShiftC(input, key)) {
        copySelectedTextRef.current();
        return;
      }

      if (key.ctrl && !key.shift && !key.meta && input === "v") {
        triggerClipboardPaste();
        return;
      }

      if (
        key.leftArrow &&
        !key.ctrl &&
        !key.shift &&
        !key.meta &&
        getSelectionRange(current) === null &&
        current.value.length === 0
      ) {
        onOpenSwitcher();
        return;
      }

      const edited = handleEditingKey(current, input, key);
      if (edited !== null) {
        commitState(edited);
        return;
      }

      if (
        input === "?" &&
        !key.ctrl &&
        !key.meta &&
        current.value.length === 0 &&
        current.images.length === 0 &&
        onOpenHelp
      ) {
        onOpenHelp();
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
        triggerClipboardPaste();
        return;
      }
      insertPastedText(text);
    },
    { isActive: !disabled },
  );

  const activeSuggestions = dropdownDismissed ? [] : suggestions;
  const activeMentions =
    dropdownDismissed || activeSuggestions.length > 0 ? [] : (mentionState?.matches ?? []);
  const activeCount =
    activeSuggestions.length > 0 ? activeSuggestions.length : activeMentions.length;
  const clampedSuggestionIndex =
    activeCount > 0 ? wrapIndex(state.suggestionIndex, activeCount) : 0;
  const effectiveWindowStart = adjustScrollWindow(
    state.windowStart,
    clampedSuggestionIndex,
    activeCount,
    MAX_VISIBLE_SUGGESTIONS,
  );
  const dropdownItems: DropdownItem[] = useMemo(() => {
    if (activeSuggestions.length > 0) {
      return activeSuggestions.map((cmd) => ({
        id: cmd.name,
        label: formatSlashCommandLabel(cmd),
        description: cmd.description,
        group: SLASH_GROUP_LABELS[cmd.group],
        singleLineDescription: cmd.group === "skills",
      }));
    }
    return activeMentions.map((entry) => {
      const icon = iconForPath(entry.path, fileIcons, entry.isDir);
      const displayPath = entry.isDir ? `${entry.path}/` : entry.path;
      return {
        id: displayPath,
        label: icon.length > 0 ? `${icon} ${displayPath}` : displayPath,
      };
    });
  }, [activeSuggestions, activeMentions, fileIcons]);

  const selection = getSelectionRange(state);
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

  const labelText = borderLabel?.text ?? "";
  const showBorderLabel =
    borderLabel !== undefined &&
    labelText.length > 0 &&
    terminalColumns >= labelText.length + 6;

  return (
    <Box flexDirection="column" flexShrink={0} width={columns}>
      <PromptDropdown
        items={dropdownItems}
        selectedIndex={clampedSuggestionIndex}
        windowStart={effectiveWindowStart}
        columns={terminalColumns}
        accentColor={effectiveBorderColor}
      />

      {showBorderLabel ? (
        <Text wrap="truncate">
          <Text color={effectiveBorderColor}>
            {`╭${"─".repeat(terminalColumns - labelText.length - 5)}`}
          </Text>
          <Text {...(borderLabel?.color ? { color: borderLabel.color } : {})}>
            {` ${labelText} `}
          </Text>
          <Text color={effectiveBorderColor}>{"─╮"}</Text>
        </Text>
      ) : null}
      <Box
        flexDirection="row"
        flexShrink={0}
        borderStyle="round"
        borderTop={!showBorderLabel}
        borderColor={effectiveBorderColor}
        paddingX={1}
      >
        <Box flexShrink={0}>
          <Text color={effectiveBorderColor} bold>
            {"> "}
          </Text>
        </Box>
        <Text>
          {selection ? (
            <>
              {expandChips(state.value.slice(0, selection.start))}
              <Text inverse={!disabled}>
                {expandChips(state.value.slice(selection.start, selection.end))}
              </Text>
              {expandChips(state.value.slice(selection.end))}
            </>
          ) : (
            <>
              {beforeCursor}
              <Text inverse={!disabled}>{cursorChar}</Text>
              {afterCursor}
            </>
          )}
        </Text>
        {state.value.length === 0 && state.images.length === 0 ? (
          <Text dimColor>{placeholder}</Text>
        ) : null}
      </Box>
    </Box>
  );
});
