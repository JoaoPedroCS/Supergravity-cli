import { useShowHints } from "./hint-preference.js";
import type { Chrome } from "../store/local-config.js";
import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useStdin, type DOMElement } from "ink";
import type { AvailableCommand, PromptAttachments, PromptImage } from "../types/acp.js";
import { writeClipboardText as defaultWriteClipboardText, type ClipboardContent } from "../input/clipboard.js";
import { imageFromPastedTextAsync } from "../input/image-path.js";
import { resolveSessionColorInk } from "./session-colors.js";
import {
  listWorkspaceEntries as listWorkspaceFiles,
  probeWorkspacePath as probeWorkspaceFile,
  readWorkspaceFileLineCount as readWorkspaceLineCount,
  type WorkspaceListing,
  type WorkspaceEntry,
} from "../input/workspace-files.js";
import type { FileIconMode } from "../store/local-config.js";
import { PromptDropdown } from "./PromptDropdown.js";
import { usePromptDropdown } from "./use-prompt-dropdown.js";
import { formatHistorySearchLine, useHistorySearch } from "./use-history-search.js";
import {
  EMPTY_STATE,
  collectAttachments,
  draftToState,
  expandPastes,
  getSelectionRange,
  insertAt,
  nextGraphemeBoundary,
  promptCharWidth,
  type InputState,
} from "./prompt-editing.js";
import { isEnterReleaseSequence } from "./prompt-keys.js";
import { dispatchPromptKeyAction, routePromptKey } from "./prompt-key-router.js";
import { usePromptMouseSelection } from "./prompt-mouse-selection.js";
import { computeVisualRows, visualRowOf, type VisualRow } from "./prompt-wrap.js";
import { IDLE_HISTORY_NAV, type HistoryNav } from "./prompt-history.js";
import { PromptWindow, promptInsets, promptBodyRows, promptPlaceholder } from "./prompt-window.js";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { useTerminalSize } from "./text-layout.js";
import { usePromptPaste } from "./use-prompt-paste.js";
import { useDraftEditor, type EditDraft } from "./use-external-editor.js";
import { useKeyChord } from "./use-key-chord.js";
import { useShellMode, type SessionShellState } from "./use-shell-mode.js";
import { useTheme } from "./theme.js";

/** Imperative handle the App uses for Ctrl+C. */
export interface PromptInputHandle {
  /**
   * Close Ctrl+R search and clear the typed text and attached images, keeping the text
   * for ↑; returns false if there was nothing to close or clear.
   */
  clear(): boolean;
  /**
   * Put a draft back (e.g. after a failed send). `text` is the text the user saw, with
   * `[Image #N]` placeholders standing in for `images` in order. Returns false, changing
   * nothing, when the input already holds a new draft.
   */
  restore(draft: { text: string; images?: PromptImage[] }): boolean;
  /** Copy the selected text to the clipboard; returns false when nothing is selected. */
  copySelection(): boolean;
  /** Whether the input holds any unsent text or attachments. */
  hasDraft(): boolean;
}

export interface PendingDraft {
  id: number;
  text: string;
  images?: PromptImage[];
}

export interface PromptInputProps {
  chrome?: Chrome;
  /** The Agents draft waits for session creation before clearing. */
  clearOnSubmit?: boolean;
  stash?: React.RefObject<string | null>;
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
  /** Most rows the prompt and its dropdown may take together (defaults to the terminal rows). */
  maxRows?: number;
  /** Declarative draft to restore into an empty input (e.g. failed Agents-view submit). */
  pendingDraft?: PendingDraft | null;
  onPendingDraftConsumed?: (id: number) => void;
  /**
   * Called with the prompt text. When images are attached, their `[Image #N]` chips are
   * stripped from `text` and passed as `attachments` (with the chip text for the transcript).
   */
  /** Called on Enter, also while a turn runs (the App queues the prompt then). */
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
  /** Called on `SHORTCUTS.forceSend` to interrupt any running turn and send immediately. */
  onForceSend?: (text: string, attachments?: PromptAttachments) => void;
  /** Enter on an empty prompt (resumes a paused queue). */
  onSubmitEmpty?: () => void;
  /** ↑ on an empty prompt; true when a queued prompt was moved back into the input. */
  onRecallQueued?: () => boolean;
  onCancel: () => void;
  onOpenSwitcher: () => void;
  /** Called when `?` is pressed on an empty prompt. */
  onOpenHelp?: () => void;
  /** Placeholder shown when the prompt is empty (default: the widest hint that fits). */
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
  /**
   * The folder of the session being edited: inline `@` mentions list it and a pasted `./` or
   * `../` image path resolves against it (default: the process cwd).
   */
  workspaceRoot?: string;
  /**
   * Identifies the session and folder being edited. The prompt is not remounted per session,
   * so a change drops clipboard and image-path reads still in flight (the draft is kept).
   */
  sessionKey?: string;
  /** File icon mode for inline `@` mention suggestions. */
  fileIcons?: FileIconMode;
  /** Workspace file lister (injectable for tests). */
  listWorkspaceEntries?: (root: string) => Promise<WorkspaceListing>;
  /** Exact-path lookup for a readdir listing that stopped early (injectable for tests). */
  probeWorkspacePath?: (root: string, query: string) => Promise<WorkspaceEntry | null>;
  /** Bounded line-count reader for `@path#Lx-y` ranges (injectable for tests). */
  readWorkspaceFileLineCount?: (root: string, relPath: string) => Promise<number | null>;
  /** Asynchronous path-image loader (injectable for tests). */
  loadPastedImage?: (text: string, options: { imagesSupported: boolean; cwd?: string }) => Promise<PromptImage | null>;
  /** Prompt history entries (oldest → newest) for ArrowUp/ArrowDown and Ctrl+R. */
  historyEntries?: readonly string[];
  /** false: ↑/↓ stop at the first and last line instead of stepping through history (Ctrl+R still works). */
  historyArrows?: boolean;
  /**
   * ↑, ↓ or → on an empty prompt, once history search and the dropdown declined; true when
   * the parent used it (the Agents view moves its selection). Decided per key, so a key in
   * the same stdin chunk as typed text sees the text.
   */
  onIdleNavigate?: (direction: "up" | "down" | "right") => boolean;
  /** Esc that nothing in the prompt used (no dropdown, no selection, no running turn). */
  onEscapeIdle?: () => void;
  /** Called with the text whenever it changes. */
  onValueChange?: (value: string) => void;
  /** Keeps only the slash suggestions this returns true for. */
  slashFilter?: (name: string) => boolean;
  /** `Ctrl+G` opens the draft in the external editor through this (no editor when omitted). */
  editDraft?: EditDraft;
  /** The active-session prompt: `Ctrl+X` arms the `Ctrl+X Ctrl+S` force-send chord. */
  chordKeys?: boolean;
  /** The running turn's id; a different turn starting expires an armed chord. */
  turnKey?: string | null;
  /** Shows a short-lived hint (the chord's continuations). */
  onNotice?: (message: string) => void;
  /** The active-session prompt: `!` enters command mode, Enter runs it here (false keeps the draft). */
  shellSessions?: Map<string, SessionShellState>;
  onRunCommand?: (command: string) => boolean;
  /** Runs first on a prompt-level Esc; true when it was used (stopping a `!` command). */
  onEscape?: () => boolean;
}

/** A command has no slash menu or `@` mentions. */
const NO_DROPDOWN = {
  items: [],
  selectedIndex: 0,
  emptyLabel: undefined,
  handleEscape: () => false,
  handleEnter: () => false,
  handleTab: () => {},
  handleArrow: () => false,
} as const;

const CHORD_HINT = "Ctrl+X pressed — Ctrl+S sends the draft now";
const CHORD_HINT_RUNNING = "Interrupting… — Ctrl+S sends the draft now";

const EMPTY_HISTORY: readonly string[] = [];

interface VisualRowsCache {
  value: string;
  pastes: InputState["pastes"];
  width: number;
  rows: readonly VisualRow[];
}

/**
 * Render the bottom prompt input bar with multi-line cursor editing (`\` + Enter or
 * Alt+Enter insert a line break; pastes use bracketed paste), `/` slash-command autocomplete,
 * `←` session switcher shortcut, and `Esc` cancel.
 */
export const PromptInput = React.memo(function PromptInput({
  chrome = "standard",
  clearOnSubmit = true,
  stash,
  disabled = false,
  mouseEnabled = true,
  isTurnRunning,
  availableCommands,
  accentColor,
  borderLabel,
  columns,
  rows,
  maxRows,
  pendingDraft = null,
  onPendingDraftConsumed,
  onSubmit,
  onForceSend,
  onSubmitEmpty,
  onRecallQueued,
  onCancel,
  onOpenSwitcher,
  onOpenHelp,
  placeholder,
  onCycleMode,
  imagesSupported = false,
  onAttachError,
  readClipboardContent,
  readClipboardImage,
  onCopySelection,
  writeClipboardText,
  workspaceRoot,
  sessionKey,
  fileIcons = "unicode",
  listWorkspaceEntries = listWorkspaceFiles,
  probeWorkspacePath = probeWorkspaceFile,
  readWorkspaceFileLineCount = readWorkspaceLineCount,
  loadPastedImage = imageFromPastedTextAsync,
  historyEntries = EMPTY_HISTORY,
  historyArrows = true,
  onIdleNavigate,
  onEscapeIdle,
  onValueChange,
  slashFilter,
  editDraft,
  chordKeys = false,
  turnKey = null,
  onNotice,
  shellSessions,
  onRunCommand,
  onEscape,
  ref,
}: PromptInputProps): React.JSX.Element {
  const showHints = useShowHints();
  const { accent, dimAccent, colorMode, background, semantic } = useTheme();
  const explicitSessionColor = resolveSessionColorInk(accentColor, colorMode, background);
  const { columns: terminalColumns, rows: terminalRows } = useTerminalSize(columns, rows);
  const { stdin } = useStdin();

  const [state, setState] = useState<InputState>(EMPTY_STATE);
  const hasDraft = state.value.length > 0 || state.images.length > 0;
  const caretColor = disabled ? semantic.borderSubtle : (explicitSessionColor ?? accent);
  const effectiveBorderColor = disabled
    ? semantic.borderSubtle
    : (explicitSessionColor ?? (hasDraft ? (dimAccent ?? accent) : semantic.borderSubtle));
  const stateRef = useRef<InputState>(state);
  const desiredColRef = useRef<number | null>(null);
  const historyNavRef = useRef<HistoryNav>(IDLE_HISTORY_NAV);
  // The draft Ctrl+C last cleared: the newest entry ↑ recalls until the next submit.
  const localStash = useRef<string | null>(null);
  const stashRef = stash ?? localStash;
  // Kill/yank text, kept apart for prompts and `!` commands.
  const promptKillRef = useRef("");
  const consumedDraftIdRef = useRef<number | null>(null);
  const visualRowsRef = useRef<VisualRowsCache | null>(null);
  const windowStartRef = useRef(0);
  const compact = chrome === "compact";
  const innerWidth = Math.max(1, terminalColumns - promptInsets(compact).total);
  const visualRowsOf = ({ value, pastes }: Pick<InputState, "value" | "pastes">): readonly VisualRow[] => {
    const cached = visualRowsRef.current;
    if (cached?.value === value && cached.pastes === pastes && cached.width === innerWidth) {
      return cached.rows;
    }
    const rows = computeVisualRows(value, innerWidth, 0, promptCharWidth(pastes));
    visualRowsRef.current = { value, pastes, width: innerWidth, rows };
    return rows;
  };

  const commitState = (next: InputState, preserveDesiredCol = false, preserveHistoryNav = false): void => {
    if (!preserveDesiredCol) {
      desiredColRef.current = null;
    }
    if (!preserveHistoryNav && next.value !== stateRef.current.value) {
      historyNavRef.current = IDLE_HISTORY_NAV;
    }
    const changed = next.value !== stateRef.current.value;
    if (changed) {
      next = {
        ...next,
        dropdownDismissed: false,
        suggestionNavigated: false,
      };
    }
    stateRef.current = next;
    setState(next);
    if (changed) onValueChange?.(next.value);
  };
  const paste = usePromptPaste({
    stateRef,
    commitState,
    imagesSupported,
    onAttachError,
    readClipboardContent,
    readClipboardImage,
    loadPastedImage,
    ...(workspaceRoot ? { cwd: workspaceRoot } : {}),
  });
  const shell = useShellMode({
    sessions: shellSessions,
    insertCommandText: paste.insertCommandText,
    enabled: onRunCommand !== undefined,
    sessionKey,
    stateRef,
    commitState,
    resetInput: (next) => resetInput(next),
    onRun: onRunCommand,
  });
  const chord = useKeyChord(chordKeys && !disabled && !shell.active, turnKey);
  // A session or folder change must not let a read that started in the old one land in the new draft.
  useEffect(() => {
    paste.invalidate(); // only bumps a generation ref, so a fresh closure each render is fine
    chord.disarm();
    if (historySearchRef.current.isActive()) historySearchRef.current.close();
  }, [sessionKey]);
  /** Replace a draft that is being discarded (clear, submit, picker, completion). */
  const resetInput = (next: InputState): void => {
    paste.invalidate();
    desiredColRef.current = null;
    historyNavRef.current = IDLE_HISTORY_NAV;
    commitState({ ...next, dropdownDismissed: false, suggestionNavigated: false });
  };

  const historySearch = useHistorySearch({
    entries: shell.active ? shell.memory.recall : historyEntries,
    onAccept: (text, cursor) => {
      resetInput({ ...EMPTY_STATE, value: text, cursor });
    },
    onCancel: (draft) => {
      historyNavRef.current = IDLE_HISTORY_NAV;
      commitState({ ...EMPTY_STATE, ...draft });
    },
  });
  const historySearchRef = useRef(historySearch);
  historySearchRef.current = historySearch;
  const openEditor = useDraftEditor({
    editDraft,
    stateRef,
    sessionKey,
    invalidatePastes: paste.invalidate,
    replaceDraft: (next) => resetInput(next),
    onError: onAttachError,
  });

  const promptDropdown = usePromptDropdown({
    state,
    availableCommands,
    workspaceRoot,
    listWorkspaceEntries,
    probeWorkspacePath,
    readWorkspaceFileLineCount,
    fileIcons,
    commitState,
    resetInput,
    onSubmit: (text) => {
      if (clearOnSubmit) resetInput(EMPTY_STATE);
      onSubmit(text);
    },
    slashFilter,
  });
  const dropdown = shell.active ? NO_DROPDOWN : promptDropdown;

  useEffect(() => {
    if (!pendingDraft || consumedDraftIdRef.current === pendingDraft.id) {
      return;
    }
    consumedDraftIdRef.current = pendingDraft.id;
    const current = stateRef.current;
    if (current.value.length === 0 && current.images.length === 0 && shell.yieldToPrompt()) {
      resetInput(draftToState(pendingDraft.text, pendingDraft.images ?? []));
    }
    onPendingDraftConsumed?.(pendingDraft.id);
  }, [pendingDraft, onPendingDraftConsumed]);

  useImperativeHandle(ref, () => ({
    clear: () => {
      // Invalidate any in-flight clipboard read even when there is nothing to clear.
      paste.invalidate();
      const searching = historySearch.isActive();
      if (searching) {
        historySearch.close();
      }
      if (shell.clear()) {
        return true;
      }
      const current = stateRef.current;
      if (current.value.length === 0 && current.images.length === 0) {
        return searching;
      }
      const { text } = collectAttachments(current);
      stashRef.current = text.trim().length > 0 ? text : null;
      resetInput(EMPTY_STATE);
      return true;
    },
    restore: (draft) => {
      const current = stateRef.current;
      if (current.value.length > 0 || current.images.length > 0 || !shell.yieldToPrompt()) {
        return false;
      }
      resetInput(draftToState(draft.text, draft.images ?? []));
      return true;
    },
    copySelection: () => copySelectedTextRef.current(),
    hasDraft: () => {
      const current = stateRef.current;
      return current.value.trim().length > 0 || current.images.length > 0;
    },
  }));

  const dispatchWithAttachments = (
    current: InputState,
    handler: (text: string, attachments?: PromptAttachments) => void,
  ): void => {
    const { text, images, displayText, imagesFirst } = collectAttachments(current);
    stashRef.current = null;
    if (clearOnSubmit) resetInput(EMPTY_STATE);
    if (images.length > 0) {
      handler(text, { images, displayText, ...(imagesFirst ? { imagesFirst } : {}) });
    } else {
      handler(text);
    }
  };

  const handleReturn = (current: InputState): void => {
    if (shell.isActive()) return;
    if (getSelectionRange(current) === null && current.cursor > 0 && current.value[current.cursor - 1] === "\\") {
      // "\" + Enter: replace the backslash with a line break.
      commitState({
        ...current,
        value: current.value.slice(0, current.cursor - 1) + "\n" + current.value.slice(current.cursor),
        selectionAnchor: null,
        suggestionIndex: 0,
      });
      return;
    }
    if (dropdown.handleEnter(current)) {
      return;
    }
    if (current.value.length === 0 && current.images.length === 0) {
      onSubmitEmpty?.();
    } else if (current.value.trim().length > 0) {
      dispatchWithAttachments(current, onSubmit);
    } else {
      resetInput(EMPTY_STATE);
    }
  };

  const triggerForceSendRef = useRef<(fromChord?: boolean) => void>(() => {});
  /** `chord`: the second key of `Ctrl+X Ctrl+S`, which may come after the interrupt settled. */
  triggerForceSendRef.current = (fromChord = false) => {
    if (!onForceSend || shell.isActive()) {
      return;
    }
    const current = stateRef.current;
    if (current.value.trim().length > 0 || current.images.length > 0) {
      dispatchWithAttachments(current, onForceSend);
    } else if (isTurnRunning || fromChord) {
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
    const selected = expandPastes(current.value.slice(sel.start, sel.end), current.pastes);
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
      if (historySearchRef.current.isActive()) {
        // In Ctrl+R search, Ctrl+Enter accepts the match (as Kitty's CSI-u form does);
        // Shift+Enter must not edit the hidden draft.
        if (chunk.includes("\u001b[27;5;13~")) {
          historySearchRef.current.accept();
        }
        return;
      }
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
      if (key.eventType === "release" || isEnterReleaseSequence(input)) {
        return;
      }

      if (historySearch.isActive()) {
        historySearch.handleKey(input, key);
        return;
      }
      if (shell.handleKey(input, key, current)) {
        return;
      }
      const killRef = shell.isActive() ? shell.memory.kill : promptKillRef;

      if (chord.isArmed()) {
        chord.disarm();
        if (key.ctrl && !key.shift && !key.meta && input === "s") {
          triggerForceSendRef.current(true);
          return;
        }
        // Any other key ends the chord and does its usual job.
      }

      const action = routePromptKey(current, input, key, {
        shellActive: shell.isActive(),
        hasOpenHelp: onOpenHelp !== undefined,
        hasIdleNavigate: onIdleNavigate !== undefined,
      });
      if (!action) {
        return;
      }

      dispatchPromptKeyAction(action, {
        current,
        stateRef,
        killRef,
        desiredColRef,
        historyNavRef,
        stashRef,
        innerWidth,
        isTurnRunning,
        chordKeys,
        historyArrows,
        historyEntries,
        shellActive: shell.isActive(),
        shellStash: shell.memory.stash,
        shellRecall: shell.memory.recall,
        visualRowsOf,
        commitState,
        openHistorySearch: () =>
          historySearch.open({
            value: current.value,
            cursor: current.cursor,
            images: current.images,
            pastes: current.pastes,
          }),
        dropdownEscape: dropdown.handleEscape,
        dropdownTab: dropdown.handleTab,
        dropdownArrow: dropdown.handleArrow,
        armChord: chord.arm,
        openEditor,
        triggerForceSend: () => triggerForceSendRef.current(),
        handleReturn,
        copySelection: () => copySelectedTextRef.current(),
        pasteClipboard: paste.pasteClipboard,
        handleShellPaste: shell.handlePaste,
        insertPastedText: paste.insertPastedText,
        onCancel,
        ...(onEscape ? { onEscape } : {}),
        ...(onEscapeIdle ? { onEscapeIdle } : {}),
        ...(onCycleMode ? { onCycleMode } : {}),
        ...(onIdleNavigate ? { onIdleNavigate } : {}),
        ...(onRecallQueued ? { onRecallQueued } : {}),
        onOpenSwitcher,
        ...(onOpenHelp ? { onOpenHelp } : {}),
        ...(onNotice ? { onNotice } : {}),
        chordHint: CHORD_HINT,
        chordHintRunning: CHORD_HINT_RUNNING,
      });
    },
    { isActive: !disabled },
  );

  usePaste(
    (text) => {
      chord.disarm();
      if (historySearch.isActive()) {
        historySearch.appendQuery(text);
        return;
      }
      if (shell.isActive() && !text) {
        paste.pasteClipboard(true);
        return;
      }
      if (shell.handlePaste(text)) {
        return;
      }
      // An empty bracketed paste is how terminals report a non-text (image) clipboard.
      if (text.length === 0) {
        paste.pasteClipboard();
        return;
      }
      paste.insertPastedText(text);
    },
    { isActive: !disabled },
  );

  const selection = getSelectionRange(state);
  const cursorEnd = nextGraphemeBoundary(state.value, state.cursor);
  const visualRows = visualRowsOf(state);
  const borderRows = compact ? 1 : 2;
  const bodyRows = Math.max(1, Math.min(promptBodyRows(terminalRows), (maxRows ?? terminalRows) - borderRows));
  const cursorRow = visualRowOf(visualRows, state.cursor);
  // A scrolling draft gives one body row to the hidden-lines count.
  const windowHeight = visualRows.length > bodyRows ? Math.max(1, bodyRows - 1) : visualRows.length;
  const promptRows = Math.min(visualRows.length, bodyRows) + borderRows;
  const windowStart = adjustScrollWindow(windowStartRef.current, cursorRow, visualRows.length, windowHeight);
  useLayoutEffect(() => {
    windowStartRef.current = windowStart;
  });

  const labelText = borderLabel?.text ?? "";
  const showBorderLabel = borderLabel !== undefined && labelText.length > 0 && terminalColumns >= labelText.length + 6;
  const promptBoxRef = useRef<DOMElement | null>(null);

  usePromptMouseSelection({
    enabled: !disabled && mouseEnabled,
    stdin,
    boxRef: promptBoxRef,
    hasTopBorder: !showBorderLabel,
    compact,
    stateRef,
    commitState,
    onCopySelection: () => copySelectedTextRef.current(),
    firstVisibleRow: windowStart,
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
              {historySearchBar.before}
              <Text bold>{historySearchBar.matched}</Text>
              {historySearchBar.after}
            </Text>
          </Text>
        </Box>
      ) : (
        <PromptDropdown
          items={dropdown.items}
          selectedIndex={dropdown.selectedIndex}
          columns={terminalColumns}
          maxHeightRows={(maxRows ?? terminalRows) - promptRows}
          accentColor={caretColor}
          emptyLabel={dropdown.emptyLabel}
        />
      )}

      {showBorderLabel ? (
        <Text wrap="truncate">
          <Text color={effectiveBorderColor}>
            {`${compact ? "─" : "╭"}${"─".repeat(terminalColumns - labelText.length - 5)}`}
          </Text>
          <Text {...(borderLabel?.color ? { color: borderLabel.color } : {})}>{` ${labelText} `}</Text>
          <Text color={effectiveBorderColor}>{compact ? "──" : "─╮"}</Text>
        </Text>
      ) : null}
      <Box
        ref={promptBoxRef}
        flexDirection="row"
        flexShrink={0}
        borderStyle="round"
        borderTop={!showBorderLabel}
        borderBottom={!compact}
        borderLeft={!compact}
        borderRight={!compact}
        borderColor={effectiveBorderColor}
        paddingX={1}
      >
        <Box flexShrink={0}>
          <Text color={caretColor} bold>
            {shell.active ? "! " : "> "}
          </Text>
        </Box>
        <PromptWindow
          value={state.value}
          pastes={state.pastes}
          rows={visualRows}
          start={windowStart}
          height={windowHeight}
          showHiddenCount={bodyRows > 1}
          cursorRow={cursorRow}
          cursor={state.cursor}
          cursorEnd={cursorEnd}
          selection={selection}
          inverse={!disabled}
        />
        {state.value.length === 0 && state.images.length === 0 ? (
          <Text dimColor wrap="truncate-end">
            {shell.active
              ? "a local shell command · never sent to agy"
              : (placeholder ?? (showHints ? promptPlaceholder(innerWidth - 1 /* caret cell */) : ""))}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
});
