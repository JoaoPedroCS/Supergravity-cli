import { useShowHints } from "./hint-preference.js";
import type { Chrome } from "../store/local-config.js";
import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Box, Text, useInput, usePaste, useStdin, type DOMElement } from "ink";
import type { AvailableCommand, PromptAttachments, PromptImage } from "../types/acp.js";
import type { SessionId } from "../domain/ids.js";
import type { WorkingTreeStatus } from "../git/working-tree.js";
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
  insertPasted,
  isEmptyDraft,
  nextGraphemeBoundary,
  normalizeNewlines,
  promptCharWidth,
  restoreDraftSnapshot,
  sanitizeInput,
  snapshotFromState,
  type DraftBinding,
  type DraftSnapshot,
  type InputState,
} from "./prompt-editing.js";
import { isEnterReleaseSequence } from "./prompt-keys.js";
import { dispatchPromptKeyAction, routePromptKey, type SessionSwitchRequest } from "./prompt-key-router.js";
import { usePromptMouseSelection } from "./prompt-mouse-selection.js";
import { computeVisualRows, visualRowOf, type VisualRow } from "./prompt-wrap.js";
import { IDLE_HISTORY_NAV, type HistoryNav } from "./prompt-history.js";
import { EMPTY_KILL_RING, breakKillState, type KillRingState } from "./prompt-kill-ring.js";
import {
  EMPTY_UNDO_STACK,
  applyRedo,
  applyUndo,
  recordUndoEdit,
  type UndoEditKind,
  type UndoStack,
} from "./prompt-undo.js";
import {
  PromptHistorySearchBar,
  PromptWindow,
  promptBodyRows,
  promptInsets,
  promptPlaceholder,
} from "./prompt-window.js";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { cellWidth, useTerminalSize } from "./text-layout.js";
import { usePromptPaste } from "./use-prompt-paste.js";
import { useDraftEditor, type EditDraft } from "./use-external-editor.js";
import { useKeyChord } from "./use-key-chord.js";
import { useShellMode, type SessionShellState } from "./use-shell-mode.js";
import { useTheme } from "./theme.js";

export type PromptPrefillResult = "prefilled" | "stashed_and_prefilled" | "declined_full";

export interface PromptSubmission {
  text: string;
  attachments?: PromptAttachments;
  snapshot: DraftSnapshot;
  force: boolean;
}

export interface PromptInputHandle {
  clear(options?: { stash?: boolean }): boolean;
  restore(draft: { text: string; images?: PromptImage[]; snapshot?: DraftSnapshot }): boolean;
  prefill(text: string): PromptPrefillResult;
  appendQuotedPaste(text: string): boolean;
  copySelection(): boolean;
  hasDraft(expectedSessionKey?: string): boolean;
}

export interface PendingDraft {
  id: number;
  sessionId?: SessionId;
  text: string;
  images?: PromptImage[];
  snapshot?: DraftSnapshot;
}

export interface PromptChordController {
  isArmed(): boolean;
  arm(): void;
  disarm(): void;
}

export interface PromptInputProps {
  chrome?: Chrome;
  clearOnSubmit?: boolean;
  draftBinding?: DraftBinding;
  stash?: React.RefObject<DraftSnapshot | null>;
  ref?: React.Ref<PromptInputHandle>;
  disabled?: boolean;
  isTurnRunning: boolean;
  availableCommands: AvailableCommand[];
  accentColor?: string;
  mouseEnabled?: boolean;
  borderLabel?: { text: string; color?: string };
  columns?: number;
  rows?: number;
  maxRows?: number;
  pendingDraft?: PendingDraft | null;
  onPendingDraftConsumed?: (id: number) => void;
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
  onForceSend?: (text: string, attachments?: PromptAttachments) => void;
  onSubmitDraft?: (submission: PromptSubmission) => void;
  onSubmitEmpty?: () => void;
  onRecallQueued?: () => boolean;
  onFocusQueue?: () => boolean;
  onSwitchSession?: (request: SessionSwitchRequest) => boolean;
  onCancel: () => void;
  onOpenSwitcher: () => void;
  onOpenHelp?: () => void;
  placeholder?: string;
  onCycleMode?: () => void;
  imagesSupported?: boolean;
  onAttachError?: (message: string) => void;
  readClipboardContent?: () => Promise<ClipboardContent>;
  readClipboardImage?: () => Promise<PromptImage>;
  onCopySelection?: (text: string) => void;
  writeClipboardText?: (text: string) => Promise<void>;
  workspaceRoot?: string;
  sessionId?: SessionId | null;
  sessionKey?: string;
  fileIcons?: FileIconMode;
  listWorkspaceEntries?: (root: string) => Promise<WorkspaceListing>;
  probeWorkspacePath?: (root: string, query: string) => Promise<WorkspaceEntry | null>;
  readWorkspaceFileLineCount?: (root: string, relPath: string) => Promise<number | null>;
  suggestDirectories?: (root: string, query: string) => Promise<string[]>;
  readWorkingTreeStatus?: (folder: string, budgetMs?: number) => Promise<WorkingTreeStatus>;
  loadPastedImage?: (text: string, options: { imagesSupported: boolean; cwd?: string }) => Promise<PromptImage | null>;
  historyEntries?: readonly string[];
  historyArrows?: boolean;
  onIdleNavigate?: (direction: "up" | "down" | "right") => boolean;
  onEscapeIdle?: () => void;
  onValueChange?: (value: string) => void;
  slashFilter?: (name: string) => boolean;
  editDraft?: EditDraft;
  chordKeys?: boolean;
  turnKey?: string | null;
  onNotice?: (message: string) => void;
  shellSessions?: Map<string, SessionShellState>;
  onRunCommand?: (command: string) => boolean;
  onEscape?: () => boolean;
  readCanHandleInput?: () => boolean;
  readIsTurnRunning?: () => boolean;
  consumePriorKey?: () => boolean;
  onShellActiveChange?: (active: boolean, options?: { restore?: boolean }) => void;
  chordController?: PromptChordController;
}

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

export const PromptInput = React.memo(function PromptInput({
  chrome = "standard",
  clearOnSubmit = true,
  draftBinding,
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
  onSubmitDraft,
  onSubmitEmpty,
  onRecallQueued,
  onFocusQueue,
  onSwitchSession,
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
  sessionId,
  sessionKey,
  fileIcons = "unicode",
  listWorkspaceEntries = listWorkspaceFiles,
  probeWorkspacePath = probeWorkspaceFile,
  readWorkspaceFileLineCount = readWorkspaceLineCount,
  suggestDirectories,
  readWorkingTreeStatus,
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
  readCanHandleInput,
  readIsTurnRunning,
  consumePriorKey,
  onShellActiveChange,
  chordController,
  ref,
}: PromptInputProps): React.JSX.Element {
  const showHints = useShowHints();
  const { accent, dimAccent, colorMode, background, semantic } = useTheme();
  const explicitSessionColor = resolveSessionColorInk(accentColor, colorMode, background);
  const { columns: terminalColumns, rows: terminalRows } = useTerminalSize(columns, rows);
  const { stdin } = useStdin();

  const [state, setState] = useState<InputState>(() => restoreDraftSnapshot(draftBinding?.read()));
  const hasDraft = state.value.length > 0 || state.images.length > 0;
  const caretColor = disabled ? semantic.borderSubtle : (explicitSessionColor ?? accent);
  const effectiveBorderColor = disabled
    ? semantic.borderSubtle
    : (explicitSessionColor ?? (hasDraft ? (dimAccent ?? accent) : semantic.borderSubtle));
  const stateRef = useRef<InputState>(state);
  const activeDraftBindingRef = useRef<DraftBinding | undefined>(draftBinding);
  const activeSlotKeyRef = useRef<string | undefined>(draftBinding?.slotKey?.() ?? sessionKey);
  const shellIsActiveRef = useRef<() => boolean>(() => false);
  const desiredColRef = useRef<number | null>(null);
  const historyNavRef = useRef<HistoryNav>(IDLE_HISTORY_NAV);
  const localStash = useRef<DraftSnapshot | null>(null);
  const stashRef = stash ?? localStash;
  const promptKillRef = useRef<KillRingState>(EMPTY_KILL_RING);
  const undoStackRef = useRef<UndoStack>(EMPTY_UNDO_STACK);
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

  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;
  const readCanHandleInputRef = useRef(readCanHandleInput);
  readCanHandleInputRef.current = readCanHandleInput;
  const consumePriorKeyRef = useRef(consumePriorKey);
  consumePriorKeyRef.current = consumePriorKey;

  const commitStateInternal = useCallback(
    (
      next: InputState,
      preserveDesiredCol = false,
      preserveHistoryNav = false,
      persist = true,
      undoKind: UndoEditKind | "none" = "separate",
      preserveLiteral = false,
    ): void => {
      const prev = stateRef.current;
      if (!preserveDesiredCol) {
        desiredColRef.current = null;
      }
      if (!preserveHistoryNav && next.value !== prev.value) {
        historyNavRef.current = IDLE_HISTORY_NAV;
      }
      const changed = next.value !== prev.value;
      if (changed) {
        next = {
          ...next,
          dropdownDismissed: false,
          suggestionNavigated: false,
          literalInput: preserveLiteral ? next.literalInput : false,
        };
      }
      if (undoKind !== "none" && !shellIsActiveRef.current()) {
        undoStackRef.current = recordUndoEdit(
          undoStackRef.current,
          snapshotFromState(prev),
          snapshotFromState(next),
          undoKind,
        );
      }
      stateRef.current = next;
      setState(next);
      if (persist && !shellIsActiveRef.current()) {
        activeDraftBindingRef.current?.write(isEmptyDraft(next) ? null : snapshotFromState(next));
      }
      if (changed) onValueChangeRef.current?.(next.value);
    },
    [],
  );
  const commitState = useCallback(
    (
      next: InputState,
      preserveDesiredCol = false,
      preserveHistoryNav = false,
      undoKind: UndoEditKind | "none" = "separate",
      preserveLiteral = false,
    ): void => {
      commitStateInternal(next, preserveDesiredCol, preserveHistoryNav, true, undoKind, preserveLiteral);
    },
    [commitStateInternal],
  );
  const commitShellState = useCallback(
    (next: InputState): void => {
      commitStateInternal(next, false, false, false, "none");
    },
    [commitStateInternal],
  );
  const paste = usePromptPaste({
    stateRef,
    commitState: (next, preserveLiteral) => commitStateInternal(next, false, false, true, "separate", preserveLiteral),
    imagesSupported,
    onAttachError,
    readClipboardContent,
    readClipboardImage,
    loadPastedImage,
    ...(workspaceRoot ? { cwd: workspaceRoot } : {}),
  });
  const resetEditState = useCallback((): void => {
    undoStackRef.current = EMPTY_UNDO_STACK;
    promptKillRef.current = EMPTY_KILL_RING;
  }, []);
  const resetInputInternal = useCallback(
    (next: InputState, persist: boolean, undoKind: UndoEditKind | "none" = "separate"): void => {
      paste.invalidate();
      desiredColRef.current = null;
      historyNavRef.current = IDLE_HISTORY_NAV;
      commitStateInternal(
        { ...next, dropdownDismissed: false, suggestionNavigated: false },
        false,
        false,
        persist,
        undoKind,
        next.literalInput,
      );
    },
    [commitStateInternal, paste.invalidate],
  );
  const resetInput = useCallback(
    (next: InputState): void => {
      resetInputInternal(next, true, "separate");
    },
    [resetInputInternal],
  );
  const resetShellInput = useCallback(
    (next: InputState): void => {
      resetInputInternal(next, false, "none");
    },
    [resetInputInternal],
  );
  const shell = useShellMode({
    sessions: shellSessions,
    insertCommandText: paste.insertCommandText,
    enabled: onRunCommand !== undefined,
    sessionKey,
    stateRef,
    commitState: commitShellState,
    commitPromptState: commitState,
    resetInput: resetShellInput,
    onRun: onRunCommand,
    ...(onShellActiveChange ? { onActiveChange: onShellActiveChange } : {}),
  });
  shellIsActiveRef.current = shell.isActive;
  const localChord = useKeyChord(chordController ? false : chordKeys && !disabled && !shell.active, turnKey);
  const chord = chordController ?? localChord;
  const disarmChord = chord.disarm;
  const mountedSessionInitRef = useRef(false);
  const prevSessionKeyRef = useRef(sessionKey);
  const sessionSwitchTokenRef = useRef(0);
  const sessionSwitchPendingRef = useRef<number | null>(null);
  const syncSessionSlot = useCallback(
    (nextSessionKey: string | undefined, nextBinding: DraftBinding | undefined): void => {
      const previousKey = prevSessionKeyRef.current;
      const nextSlotKey = nextBinding?.slotKey?.() ?? nextSessionKey;
      if (activeDraftBindingRef.current === nextBinding && activeSlotKeyRef.current === nextSlotKey) {
        prevSessionKeyRef.current = nextSessionKey;
        return;
      }
      prevSessionKeyRef.current = nextSessionKey;
      activeSlotKeyRef.current = nextSlotKey;
      resetEditState();
      paste.invalidate();
      disarmChord();
      if (historySearchRef.current.isActive()) historySearchRef.current.close();
      const wasShell = shell.parkCurrent(previousKey);
      activeDraftBindingRef.current = nextBinding;
      const nextPromptState = nextBinding ? restoreDraftSnapshot(nextBinding.read()) : null;
      const promptIsEmpty =
        nextPromptState !== null ? isEmptyDraft(nextPromptState) : wasShell || isEmptyDraft(stateRef.current);
      if (!shell.restoreParked(nextSessionKey, promptIsEmpty)) {
        if (nextPromptState !== null) {
          resetInputInternal(nextPromptState, false, "none");
        } else if (wasShell) {
          resetInputInternal(EMPTY_STATE, false, "none");
        }
      }
    },
    [resetEditState, paste.invalidate, disarmChord, shell.parkCurrent, shell.restoreParked, resetInputInternal],
  );
  const syncSessionSlotRef = useRef<() => void>(() => {});
  syncSessionSlotRef.current = () => {
    syncSessionSlot(sessionKey, draftBinding);
  };
  useLayoutEffect(() => {
    const isInitialMount = !mountedSessionInitRef.current;
    mountedSessionInitRef.current = true;
    if (isInitialMount) {
      shell.restoreParked(sessionKey, isEmptyDraft(stateRef.current));
      return;
    }
    syncSessionSlot(sessionKey, draftBinding);
  }, [sessionKey, draftBinding, shell.restoreParked, syncSessionSlot]);

  const historySearch = useHistorySearch({
    entries: shell.active ? shell.memory.recall : historyEntries,
    onAccept: (text, cursor) => {
      resetInput({ ...EMPTY_STATE, value: text, cursor });
    },
    onCancel: (draft) => {
      historyNavRef.current = IDLE_HISTORY_NAV;
      const restored = restoreDraftSnapshot(draft);
      commitState(restored, false, false, "separate", restored.literalInput);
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
    sessionKey,
    listWorkspaceEntries,
    probeWorkspacePath,
    readWorkspaceFileLineCount,
    ...(suggestDirectories ? { suggestDirectories } : {}),
    ...(readWorkingTreeStatus ? { readWorkingTreeStatus } : {}),
    fileIcons,
    commitState,
    resetInput,
    onSubmit: (text) => {
      if (stashRef.current?.ephemeral) stashRef.current = null;
      resetEditState();
      if (clearOnSubmit) resetInputInternal(EMPTY_STATE, true, "none");
      onSubmit(text);
    },
    onSubmitState: (next) => dispatchWithAttachments(next, onSubmit, false),
    slashFilter,
  });
  const dropdown = shell.active ? NO_DROPDOWN : promptDropdown;

  useEffect(() => {
    if (!pendingDraft || consumedDraftIdRef.current === pendingDraft.id) {
      return;
    }
    if (pendingDraft.sessionId !== undefined && sessionId !== undefined && pendingDraft.sessionId !== sessionId) {
      return;
    }
    syncSessionSlotRef.current();
    const current = stateRef.current;
    if (!hasDraft && current.value.length === 0 && current.images.length === 0 && shell.yieldToPrompt()) {
      consumedDraftIdRef.current = pendingDraft.id;
      resetInput(
        pendingDraft.snapshot
          ? restoreDraftSnapshot(pendingDraft.snapshot)
          : draftToState(pendingDraft.text, pendingDraft.images ?? []),
      );
      onPendingDraftConsumed?.(pendingDraft.id);
    }
  }, [pendingDraft, sessionId, hasDraft, onPendingDraftConsumed, resetInput, shell.yieldToPrompt]);

  useImperativeHandle(ref, () => ({
    clear: (options) => {
      syncSessionSlotRef.current();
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
      if (options?.stash !== false) {
        const hasContent = current.value.trim().length > 0 || current.images.length > 0;
        stashRef.current = hasContent ? { ...snapshotFromState(current), ephemeral: true } : null;
        resetInput(EMPTY_STATE);
      } else {
        resetEditState();
        resetInputInternal(EMPTY_STATE, true, "none");
      }
      return true;
    },
    restore: (draft) => {
      syncSessionSlotRef.current();
      const current = stateRef.current;
      if (current.value.length > 0 || current.images.length > 0 || !shell.yieldToPrompt()) {
        return false;
      }
      resetInput(draft.snapshot ? restoreDraftSnapshot(draft.snapshot) : draftToState(draft.text, draft.images ?? []));
      return true;
    },
    prefill: (text) => {
      syncSessionSlotRef.current();
      if (!shell.yieldToPrompt()) {
        return "declined_full";
      }
      const current = stateRef.current;
      const next: InputState = { ...EMPTY_STATE, value: text, cursor: text.length };
      if (isEmptyDraft(current)) {
        resetInput(next);
        return "prefilled";
      }
      if (stashRef.current !== null) {
        return "declined_full";
      }
      stashRef.current = snapshotFromState(current);
      resetInput(next);
      return "stashed_and_prefilled";
    },
    appendQuotedPaste: (text) => {
      syncSessionSlotRef.current();
      if (!shell.yieldToPrompt()) {
        return false;
      }
      const clean = sanitizeInput(normalizeNewlines(text));
      if (clean.length === 0) {
        return false;
      }
      const current = stateRef.current;
      const atEnd: InputState = { ...current, cursor: current.value.length, selectionAnchor: null };
      const withSeparator = atEnd.value.length > 0 && !/\s$/.test(atEnd.value) ? insertAt(atEnd, " ") : atEnd;
      resetInput(insertPasted(withSeparator, clean, { fold: true }));
      return true;
    },
    copySelection: () => copySelectedTextRef.current(),
    hasDraft: (expectedSessionKey) => {
      if (expectedSessionKey !== undefined && prevSessionKeyRef.current !== expectedSessionKey) {
        return false;
      }
      const current = stateRef.current;
      return current.value.trim().length > 0 || current.images.length > 0;
    },
  }));

  const dispatchWithAttachments = (
    current: InputState,
    handler: (text: string, attachments?: PromptAttachments) => void,
    force: boolean,
  ): void => {
    const { text, images, displayText, imagesFirst } = collectAttachments(current);
    const snapshot = snapshotFromState(current);
    if (stashRef.current?.ephemeral) stashRef.current = null;
    resetEditState();
    if (clearOnSubmit) resetInputInternal(EMPTY_STATE, true, "none");
    const attachments =
      images.length > 0 ? { images, displayText, ...(imagesFirst ? { imagesFirst } : {}) } : undefined;
    if (onSubmitDraft) {
      onSubmitDraft({ text, ...(attachments ? { attachments } : {}), snapshot, force });
    } else if (attachments) {
      handler(text, attachments);
    } else {
      handler(text);
    }
  };

  const handleReturn = (current: InputState): void => {
    if (shell.isActive()) return;
    if (getSelectionRange(current) === null && current.cursor > 0 && current.value[current.cursor - 1] === "\\") {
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
      dispatchWithAttachments(current, onSubmit, false);
    } else {
      resetInput(EMPTY_STATE);
    }
  };

  const triggerForceSendRef = useRef<(fromChord?: boolean) => void>(() => {});
  triggerForceSendRef.current = (fromChord = false) => {
    if (!onForceSend || shell.isActive()) {
      return;
    }
    const current = stateRef.current;
    if (current.value.trim().length > 0 || current.images.length > 0) {
      dispatchWithAttachments(current, onForceSend, true);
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
      if (consumePriorKeyRef.current?.()) {
        return;
      }
      if (readCanHandleInputRef.current && !readCanHandleInputRef.current()) {
        return;
      }
      if (sessionSwitchPendingRef.current !== null) {
        return;
      }
      const chunk = typeof raw === "string" ? raw : raw.toString("utf8");
      if (historySearchRef.current.isActive()) {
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
  }, [disabled, stdin, commitState]);

  useInput(
    (input, key) => {
      if (consumePriorKeyRef.current?.()) {
        return;
      }
      if (readCanHandleInputRef.current && !readCanHandleInputRef.current()) {
        return;
      }
      if (sessionSwitchPendingRef.current !== null) {
        return;
      }
      syncSessionSlotRef.current();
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

      const chordWasArmed = chord.isArmed();
      if (chordWasArmed) {
        chord.disarm();
        if (key.ctrl && !key.shift && !key.meta && input === "s") {
          triggerForceSendRef.current(true);
          return;
        }
      }

      const action = routePromptKey(current, input, key, {
        shellActive: shell.isActive(),
        hasOpenHelp: onOpenHelp !== undefined,
        hasIdleNavigate: onIdleNavigate !== undefined,
        hasSwitchSession: onSwitchSession !== undefined && !chordWasArmed,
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
        ...(readIsTurnRunning ? { readIsTurnRunning } : {}),
        chordKeys,
        historyArrows,
        historyEntries,
        shellActive: shell.isActive(),
        shellStash: shell.memory.stash,
        shellRecall: shell.memory.recall,
        visualRowsOf,
        commitState,
        undo: () => {
          const applied = applyUndo(undoStackRef.current, snapshotFromState(stateRef.current));
          if (!applied) return;
          undoStackRef.current = applied.stack;
          const restored = restoreDraftSnapshot(applied.snapshot);
          commitStateInternal(restored, false, false, true, "none", restored.literalInput);
        },
        redo: () => {
          const applied = applyRedo(undoStackRef.current, snapshotFromState(stateRef.current));
          if (!applied) return;
          undoStackRef.current = applied.stack;
          const restored = restoreDraftSnapshot(applied.snapshot);
          commitStateInternal(restored, false, false, true, "none", restored.literalInput);
        },
        openHistorySearch: () => historySearch.open(snapshotFromState(current)),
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
        ...(onFocusQueue ? { onFocusQueue } : {}),
        ...(onSwitchSession
          ? {
              onSwitchSession,
              onSessionSwitched: () => {
                const token = ++sessionSwitchTokenRef.current;
                sessionSwitchPendingRef.current = token;
                queueMicrotask(() => {
                  if (sessionSwitchPendingRef.current === token) {
                    sessionSwitchPendingRef.current = null;
                  }
                });
              },
            }
          : {}),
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
      if (readCanHandleInputRef.current && !readCanHandleInputRef.current()) {
        return;
      }
      if (sessionSwitchPendingRef.current !== null) {
        return;
      }
      syncSessionSlotRef.current();
      chord.disarm();
      if (shell.isActive()) {
        shell.memory.kill.current = breakKillState(shell.memory.kill.current);
      } else {
        promptKillRef.current = breakKillState(promptKillRef.current);
      }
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
      paste.insertPastedText(text, { suppressDropdown: true });
    },
    { isActive: !disabled },
  );

  const selection = getSelectionRange(state);
  const cursorEnd = nextGraphemeBoundary(state.value, state.cursor);
  const visualRows = visualRowsOf(state);
  const borderRows = compact ? 1 : 2;
  const bodyRows = Math.max(1, Math.min(promptBodyRows(terminalRows), (maxRows ?? terminalRows) - borderRows));
  const cursorRow = visualRowOf(visualRows, state.cursor);
  const windowHeight = visualRows.length > bodyRows ? Math.max(1, bodyRows - 1) : visualRows.length;
  const promptRows = Math.min(visualRows.length, bodyRows) + borderRows;
  const windowStart = adjustScrollWindow(windowStartRef.current, cursorRow, visualRows.length, windowHeight);
  useLayoutEffect(() => {
    windowStartRef.current = windowStart;
  });

  const labelText = borderLabel?.text ?? "";
  const labelWidth = cellWidth(labelText);
  const showBorderLabel = borderLabel !== undefined && labelWidth > 0 && terminalColumns >= labelWidth + 6;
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
        historySearch.queryCursor,
      )
    : null;

  return (
    <Box flexDirection="column" flexShrink={0} width={columns}>
      {historySearchBar ? (
        <PromptHistorySearchBar
          bar={historySearchBar}
          caretColor={caretColor}
          matched={historySearch.match !== null}
          mutedColor={semantic.textMuted}
        />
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
            {`${compact ? "─" : "╭"}${"─".repeat(Math.max(0, terminalColumns - labelWidth - 5))}`}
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
              : (placeholder ??
                (showHints ? promptPlaceholder(innerWidth - 1, { skills: slashFilter === undefined }) : ""))}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
});
