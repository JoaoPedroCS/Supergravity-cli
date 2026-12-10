import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useStdin, type DOMElement } from "ink";
import type { AvailableCommand, PromptAttachments, PromptImage } from "../types/acp.js";
import {
  IMAGES_UNSUPPORTED_MESSAGE,
  readClipboardContent as readSystemClipboardContent,
  writeClipboardText as defaultWriteClipboardText,
  type ClipboardContent,
} from "../input/clipboard.js";
import {
  imageFromPastedTextAsync,
  isCandidateImagePath,
} from "../input/image-path.js";
import { resolveSessionColorInk } from "./session-colors.js";
import {
  listWorkspaceEntries as listWorkspaceFiles,
  type WorkspaceEntry,
} from "../input/workspace-files.js";
import type { FileIconMode } from "../store/local-config.js";
import { PromptDropdown } from "./PromptDropdown.js";
import { usePromptDropdown } from "./use-prompt-dropdown.js";
import {
  formatHistorySearchLine,
  useHistorySearch,
  type SavedHistoryDraft,
} from "./use-history-search.js";
import {
  EMPTY_STATE,
  attachImage,
  collectAttachments,
  draftToState,
  expandChips,
  expandSelectionForCopy,
  getSelectionRange,
  handleEditingKey,
  insertAt,
  insertPasted,
  isCtrlShiftC,
  makeChipCharWidth,
  moveCursor,
  normalizeNewlines,
  sanitizeInput,
  type InputState,
} from "./prompt-editing.js";
import { usePromptMouseSelection } from "./prompt-mouse-selection.js";
import {
  computePromptViewport,
  maxPromptTextRows,
  moveCursorVerticallyVisual,
  sliceVisualRowSegments,
} from "./prompt-wrap.js";
import { extractPrintableInput } from "./terminal.js";
import { useTerminalSize } from "./text-layout.js";
import { useTheme } from "./theme.js";

export { normalizeNewlines } from "./prompt-editing.js";

const CTRL_ENTER_SEQ_RE = /^(?:\u001b)?(?:\[(?:13|57414);5(?::[12])?u|\[27;5;13~)$/;
const CTRL_ENTER_RELEASE_SEQ_RE = /^(?:\u001b)?\[(?:13|57414);5:3u$/;
const SHIFT_ENTER_SEQ_RE = /^(?:\u001b)?(?:\[13;2(?::[12])?u|\[27;2;13~)$/;
const SHIFT_ENTER_RELEASE_SEQ_RE = /^(?:\u001b)?\[13;2:3u$/;

/** Match Ctrl+Enter CSI-u (`\u001b[13;5u`, keypad `57414`) and xterm modifyOtherKeys (`\u001b[27;5;13~`), excluding Kitty key-release (`:3u`). */
export function isCtrlEnterSequence(input: string): boolean {
  return CTRL_ENTER_SEQ_RE.test(input);
}

/** Match Shift+Enter CSI-u (`\u001b[13;2u`) and xterm modifyOtherKeys (`\u001b[27;2;13~`), excluding Kitty key-release (`:3u`). */
export function isShiftEnterSequence(input: string): boolean {
  return SHIFT_ENTER_SEQ_RE.test(input);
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
  /** Whether the input currently holds any unsent draft text or attachments. */
  hasDraft(): boolean;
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
  /** Whether SGR mouse click/drag selection is enabled (default true). */
  mouseEnabled?: boolean;
  /** Label drawn in the top border (the effort, when the header is not sticky). */
  borderLabel?: { text: string; color?: string };
  /** Optional terminal column override (defaults to `useTerminalColumns()`). */
  columns?: number;
  /** Optional terminal row override (defaults to `useTerminalSize()`). */
  rows?: number;
  /** Declarative draft to restore into an empty input (e.g. failed Agents-view submit). */
  pendingDraft?: PendingDraft | null;
  onPendingDraftConsumed?: (id: number) => void;
  /**
   * Called with the prompt text. When images are attached, their `[Image #N]` chips are
   * stripped from `text` and passed as `attachments` (with the chip text for the transcript).
   */
  /** Called on Enter, also while a turn runs (the App queues the prompt then). */
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
  /** Called on Ctrl+G or Ctrl+Enter to interrupt any running turn and send immediately. */
  onForceSend?: (text: string, attachments?: PromptAttachments) => void;
  /** Enter on an empty prompt (resumes a paused queue). */
  onSubmitEmpty?: () => void;
  /** ↑ on an empty prompt; true when a queued prompt was moved back into the input. */
  onRecallQueued?: () => boolean;
  onCancel: () => void;
  onOpenSwitcher: () => void;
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
  /** Asynchronous path-image loader (injectable for tests). */
  loadPastedImage?: (
    text: string,
    options: { imagesSupported: boolean },
  ) => Promise<PromptImage | null>;
  /** Prompt history entries (oldest → newest) for ArrowUp/ArrowDown and Ctrl+R. */
  historyEntries?: readonly string[];
}

const EMPTY_HISTORY: readonly string[] = [];

interface HistoryNavState {
  index: number | null;
  savedDraft: (SavedHistoryDraft & { pastes: InputState["pastes"] }) | null;
}

/**
 * Render the bottom prompt input bar with multi-line cursor editing (`\` + Enter or
 * Alt+Enter insert a line break; pastes use bracketed paste), `/` slash-command autocomplete,
 * `←` session switcher shortcut, and `Esc` cancel.
 */
export const PromptInput = React.memo(function PromptInput({
  disabled = false,
  mouseEnabled = true,
  isTurnRunning,
  availableCommands,
  accentColor,
  borderLabel,
  columns,
  rows,
  pendingDraft = null,
  onPendingDraftConsumed,
  onSubmit,
  onForceSend,
  onSubmitEmpty,
  onRecallQueued,
  onCancel,
  onOpenSwitcher,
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
  loadPastedImage = imageFromPastedTextAsync,
  historyEntries = EMPTY_HISTORY,
  ref,
}: PromptInputProps): React.JSX.Element {
  const { accent, dimAccent, colorMode, semantic } = useTheme();
  const explicitSessionColor = resolveSessionColorInk(accentColor, colorMode);
  const { columns: terminalColumns, rows: terminalRows } = useTerminalSize(columns, rows);
  const { stdin } = useStdin();

  const [state, setState] = useState<InputState>(EMPTY_STATE);
  const hasDraft = state.value.length > 0 || state.images.length > 0;
  const caretColor = disabled
    ? semantic.borderSubtle
    : (explicitSessionColor ?? accent);
  const effectiveBorderColor = disabled
    ? semantic.borderSubtle
    : (explicitSessionColor ?? (hasDraft ? (dimAccent ?? accent) : semantic.borderSubtle));
  const stateRef = useRef<InputState>(state);
  const desiredColRef = useRef<number | null>(null);
  const scrollTopRef = useRef(0);
  const viewportOffsetRef = useRef({ startRow: 0, topIndicatorRows: 0 });
  const historyNavRef = useRef<HistoryNavState>({ index: null, savedDraft: null });
  const historySearchPastesRef = useRef<InputState["pastes"]>([]);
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

  const commitState = (
    next: InputState,
    preserveDesiredCol = false,
    preserveHistoryNav = false,
  ): void => {
    if (!preserveDesiredCol) {
      desiredColRef.current = null;
    }
    if (!preserveHistoryNav && next.value !== stateRef.current.value) {
      historyNavRef.current = { index: null, savedDraft: null };
    }
    if (next.value !== stateRef.current.value) {
      next = {
        ...next,
        dropdownDismissed: false,
        suggestionNavigated: false,
      };
    }
    stateRef.current = next;
    setState(next);
  };
  /** Replace a draft that is being discarded (clear, submit, picker, completion). */
  const resetInput = (next: InputState): void => {
    clipboardGenRef.current += 1;
    desiredColRef.current = null;
    historyNavRef.current = { index: null, savedDraft: null };
    commitState({ ...next, dropdownDismissed: false, suggestionNavigated: false });
  };

  const historySearch = useHistorySearch({
    entries: historyEntries,
    onAccept: (text) => {
      resetInput({
        ...EMPTY_STATE,
        value: text,
        cursor: text.length,
      });
    },
    onCancel: (draft) => {
      historyNavRef.current = { index: null, savedDraft: null };
      commitState({
        ...EMPTY_STATE,
        value: draft.value,
        cursor: draft.cursor,
        images: draft.images,
        pastes: historySearchPastesRef.current,
      });
    },
  });

  const dropdown = usePromptDropdown({
    state,
    availableCommands,
    workspaceRoot,
    listWorkspaceEntries,
    fileIcons,
    commitState,
    resetInput,
    onSubmit,
  });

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
      hasDraft: () => {
        const current = stateRef.current;
        return current.value.trim().length > 0 || current.images.length > 0 || current.pastes.length > 0;
      },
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
    if (!isCandidateImagePath(text)) {
      commitState(insertPasted(stateRef.current, text));
      return;
    }
    const gen = clipboardGenRef.current;
    void loadPastedImage(text, { imagesSupported }).then(
      (image) => {
        if (!mountedRef.current || gen !== clipboardGenRef.current) {
          return;
        }
        if (image) {
          commitState(attachImage(stateRef.current, image));
        } else {
          commitState(insertPasted(stateRef.current, text));
        }
      },
      (error: unknown) => {
        if (!mountedRef.current || gen !== clipboardGenRef.current) {
          return;
        }
        onAttachError?.(error instanceof Error ? error.message : String(error));
        commitState(insertPasted(stateRef.current, text));
      },
    );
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
    const current = stateRef.current;
    const selected = expandSelectionForCopy(current.value.slice(sel.start, sel.end), current);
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
        if (chunk.includes("\u001b[27;2;13~")) {
          commitState(insertAt(stateRef.current, "\n"));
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
      if (
        key.eventType === "release" ||
        CTRL_ENTER_RELEASE_SEQ_RE.test(input) ||
        SHIFT_ENTER_RELEASE_SEQ_RE.test(input)
      ) {
        return;
      }

      if (historySearch.active) {
        historySearch.handleKey(input, key);
        return;
      }

      if (key.ctrl && !key.shift && !key.meta && input === "r") {
        historySearchPastesRef.current = current.pastes;
        historySearch.open({
          value: current.value,
          cursor: current.cursor,
          images: current.images,
        });
        return;
      }

      if (key.escape) {
        if (dropdown.handleEscape(current)) {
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

      if (
        (key.ctrl && !key.shift && !key.meta && input === "g") ||
        (key.return && key.ctrl && !key.shift && !key.meta) ||
        isCtrlEnterSequence(input)
      ) {
        triggerForceSendRef.current();
        return;
      }

      if (
        (key.return && key.shift && !key.ctrl && !key.meta) ||
        isShiftEnterSequence(input) ||
        (input === "\n" && !key.return && !key.ctrl && !key.shift && !key.meta)
      ) {
        commitState(insertAt(current, "\n"));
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
          ...current,
          value:
            current.value.slice(0, current.cursor - 1) +
            "\n" +
            current.value.slice(current.cursor),
          cursor: current.cursor,
          selectionAnchor: null,
          suggestionIndex: 0,
          windowStart: 0,
        });
        return;
      }

      if (key.return) {
        if (dropdown.handleEnter(current)) {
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
        dropdown.handleTab(current);
        return;
      }

      if (key.upArrow || key.downArrow) {
        const direction = key.upArrow ? -1 : 1;
        if (dropdown.handleArrow(current, direction, key.shift)) {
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
        const charWidth = makeChipCharWidth(current);
        const moved = moveCursorVerticallyVisual(
          current.value,
          current.cursor,
          direction,
          innerWidth,
          {
            desiredCol: desiredColRef.current ?? undefined,
            firstLinePrefixCols: 0,
            ...(charWidth ? { charWidth } : {}),
          },
        );
        if (moved !== null) {
          desiredColRef.current = moved.desiredCol;
          commitState(moveCursor(current, moved.cursor, key.shift), true, true);
        } else if (key.shift) {
          const boundary = direction === 1 ? current.value.length : 0;
          if (current.cursor !== boundary) {
            commitState(moveCursor(current, boundary, true), false, true);
          }
        } else if (direction === -1) {
          const nav = historyNavRef.current;
          if (nav.index === null && current.value.length > 0 && current.cursor > 0) {
            commitState(moveCursor(current, 0, false), false, true);
          } else if (nav.index === null && historyEntries.length > 0) {
            const nextIndex = historyEntries.length - 1;
            const entry = historyEntries[nextIndex]!;
            historyNavRef.current = {
              index: nextIndex,
              savedDraft: {
                value: current.value,
                cursor: current.cursor,
                images: current.images,
                pastes: current.pastes,
              },
            };
            commitState(
              { ...EMPTY_STATE, value: entry, cursor: entry.length },
              false,
              true,
            );
          } else if (nav.index !== null && nav.index > 0) {
            const nextIndex = nav.index - 1;
            const entry = historyEntries[nextIndex]!;
            historyNavRef.current = { ...nav, index: nextIndex };
            commitState(
              { ...EMPTY_STATE, value: entry, cursor: entry.length },
              false,
              true,
            );
          } else if (getSelectionRange(current) !== null) {
            commitState({ ...current, selectionAnchor: null }, false, true);
          }
        } else {
          const nav = historyNavRef.current;
          if (nav.index !== null) {
            if (nav.index < historyEntries.length - 1) {
              const nextIndex = nav.index + 1;
              const entry = historyEntries[nextIndex]!;
              historyNavRef.current = { ...nav, index: nextIndex };
              commitState(
                { ...EMPTY_STATE, value: entry, cursor: entry.length },
                false,
                true,
              );
            } else {
              const draft = nav.savedDraft;
              historyNavRef.current = { index: null, savedDraft: null };
              commitState(
                draft
                  ? {
                      ...EMPTY_STATE,
                      value: draft.value,
                      cursor: draft.cursor,
                      images: draft.images,
                      pastes: draft.pastes,
                    }
                  : EMPTY_STATE,
                false,
                true,
              );
            }
          } else {
            const boundary = current.value.length;
            if (current.cursor !== boundary) {
              commitState(moveCursor(current, boundary, false), false, true);
            } else if (getSelectionRange(current) !== null) {
              commitState({ ...current, selectionAnchor: null }, false, true);
            }
          }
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

      if (key.ctrl || key.meta || !input) {
        return;
      }

      // Terminals without bracketed paste deliver a paste as one raw chunk.
      const printableInput = extractPrintableInput(input);
      if (!printableInput) {
        return;
      }
      if (input.length > 1) {
        insertPastedText(printableInput);
        return;
      }
      commitState(insertAt(current, sanitizeInput(printableInput)));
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

  const selection = getSelectionRange(state);
  const hasChips = state.images.length > 0 || state.pastes.length > 0;
  const renderSlice = (slice: string): string =>
    hasChips ? expandChips(slice, state.pastes) : slice;
  const innerWidth = Math.max(1, terminalColumns - 6);
  const viewport = computePromptViewport(
    state.value,
    state.cursor,
    innerWidth,
    maxPromptTextRows(terminalRows),
    scrollTopRef.current,
    makeChipCharWidth(state),
  );
  scrollTopRef.current = viewport.startRow;
  viewportOffsetRef.current = {
    startRow: viewport.startRow,
    topIndicatorRows: viewport.hiddenAbove > 0 ? 1 : 0,
  };
  const isWindowed = viewport.hiddenAbove > 0 || viewport.hiddenBelow > 0;

  const beforeCursor = renderSlice(state.value.slice(0, state.cursor));
  const charAtCursor = state.value[state.cursor];
  // A cursor sitting on a line break is drawn as a highlighted blank before the break.
  const cursorChar =
    charAtCursor === undefined || charAtCursor === "\n" ? " " : renderSlice(charAtCursor);
  const afterCursorValue =
    charAtCursor === "\n"
      ? state.value.slice(state.cursor)
      : state.value.slice(state.cursor + 1);
  const afterCursor = renderSlice(afterCursorValue);

  const labelText = borderLabel?.text ?? "";
  const showBorderLabel =
    borderLabel !== undefined &&
    labelText.length > 0 &&
    terminalColumns >= labelText.length + 6;
  const promptBoxRef = useRef<DOMElement | null>(null);

  usePromptMouseSelection({
    enabled: !disabled && mouseEnabled,
    stdin,
    boxRef: promptBoxRef,
    hasTopBorder: !showBorderLabel,
    stateRef,
    viewportOffsetRef,
    commitState,
    onCopySelection: () => copySelectedTextRef.current(),
  });

  const historySearchBar = historySearch.active
    ? formatHistorySearchLine(
        historySearch.query,
        historySearch.match,
        historySearch.matchPosition,
        historySearch.matchCount,
        terminalColumns,
      )
    : null;

  return (
    <Box flexDirection="column" flexShrink={0} width={columns}>
      {historySearchBar ? (
        <Box flexShrink={0} paddingX={1}>
          <Text wrap="truncate">
            <Text color={caretColor} bold>
              {historySearchBar.head}
            </Text>
            <Text color={historySearch.match !== null ? undefined : semantic.textMuted}>
              {historySearchBar.rest}
            </Text>
          </Text>
        </Box>
      ) : (
        <PromptDropdown
          items={dropdown.items}
          selectedIndex={dropdown.selectedIndex}
          windowStart={dropdown.windowStart}
          columns={terminalColumns}
          maxHeightRows={Math.max(1, terminalRows - 3)}
          accentColor={caretColor}
        />
      )}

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
        ref={promptBoxRef}
        flexDirection="row"
        flexShrink={0}
        borderStyle="round"
        borderTop={!showBorderLabel}
        borderColor={effectiveBorderColor}
        paddingX={1}
      >
        <Box flexShrink={0}>
          <Text color={caretColor} bold>
            {"> "}
          </Text>
        </Box>
        {isWindowed ? (
          <Box flexDirection="column" flexGrow={1}>
            {viewport.hiddenAbove > 0 ? (
              <Text dimColor>{`▲ ${viewport.hiddenAbove} more`}</Text>
            ) : null}
            {viewport.rows.slice(viewport.startRow, viewport.endRow).map((row, offset) => {
              const rowIdx = viewport.startRow + offset;
              const seg = sliceVisualRowSegments(
                state.value,
                row,
                rowIdx,
                viewport.cursorRow,
                state.cursor,
                selection,
              );
              const before = renderSlice(seg.before);
              const after = renderSlice(seg.after);
              return (
                <Text key={rowIdx}>
                  {seg.highlighted !== null ? (
                    <>
                      {before}
                      <Text inverse={!disabled}>{renderSlice(seg.highlighted)}</Text>
                      {after}
                    </>
                  ) : (
                    before || " "
                  )}
                </Text>
              );
            })}
            {viewport.hiddenBelow > 0 ? (
              <Text dimColor>{`▼ ${viewport.hiddenBelow} more`}</Text>
            ) : null}
          </Box>
        ) : (
          <Text>
            {selection ? (
              <>
                {renderSlice(state.value.slice(0, selection.start))}
                <Text inverse={!disabled}>
                  {renderSlice(state.value.slice(selection.start, selection.end))}
                </Text>
                {renderSlice(state.value.slice(selection.end))}
              </>
            ) : (
              <>
                {beforeCursor}
                <Text inverse={!disabled}>{cursorChar}</Text>
                {afterCursor}
              </>
            )}
          </Text>
        )}
        {state.value.length === 0 && state.images.length === 0 ? (
          <Text dimColor>{placeholder}</Text>
        ) : null}
      </Box>
    </Box>
  );
});
