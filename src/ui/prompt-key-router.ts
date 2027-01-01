import type { Key } from "ink";
import { isChordAllowedForOwner } from "./app/interaction-state.js";
import {
  EMPTY_STATE,
  getSelectionRange,
  handleEditingKey,
  insertAt,
  isCtrlShiftC,
  isEmptyDraft,
  moveCursor,
  prevGraphemeBoundary,
  promptCharWidth,
  restoreDraftSnapshot,
  sanitizeInput,
  snapshotFromState,
  type DraftSnapshot,
  type InputState,
} from "./prompt-editing.js";
import {
  extractPastedText,
  isCtrlEnterSequence,
  isEnterReleaseSequence,
  isShiftEnterSequence,
  splitTrailingEnter,
} from "./prompt-keys.js";
import { stepHistory, type HistoryEntry, type HistoryNav } from "./prompt-history.js";
import {
  breakKillState,
  recordKill,
  yankLatest,
  yankPop,
  type KillDirection,
  type KillRingState,
} from "./prompt-kill-ring.js";
import type { UndoEditKind } from "./prompt-undo.js";
import { isSoftWrappedRow, moveCursorVerticallyVisual, visualRowOf, type VisualRow } from "./prompt-wrap.js";
import { extractPrintableInput } from "./terminal.js";

export type SessionSwitchRequest =
  { readonly kind: "slot"; readonly index: number } | { readonly kind: "previous" } | { readonly kind: "attention" };

export interface PromptKeyRouteContext {
  shellActive: boolean;
  hasOpenHelp: boolean;
  hasIdleNavigate: boolean;
  hasSwitchSession?: boolean;
}

export type PromptKeyAction =
  | { kind: "open_history_search" }
  | { kind: "escape" }
  | { kind: "ctrl_x" }
  | { kind: "open_editor" }
  | { kind: "force_send" }
  | { kind: "insert_newline" }
  | { kind: "return" }
  | { kind: "cycle_mode" }
  | { kind: "tab" }
  | { kind: "vertical_arrow"; direction: -1 | 1; shift: boolean }
  | { kind: "copy_selection" }
  | { kind: "paste_clipboard" }
  | { kind: "open_switcher" }
  | { kind: "idle_right" }
  | { kind: "home_or_end"; toEnd: boolean; shift: boolean }
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "stash_toggle" }
  | { kind: "focus_queue" }
  | { kind: "switch_session"; request: SessionSwitchRequest }
  | { kind: "yank" }
  | { kind: "yank_pop" }
  | {
      kind: "edit";
      next: InputState;
      killed?: string;
      killDirection?: KillDirection;
      editKind?: "delete_backward" | "delete_forward";
    }
  | { kind: "open_help" }
  | { kind: "paste_text"; text: string }
  | { kind: "insert_and_return"; text: string }
  | { kind: "insert_text"; text: string };

export function isEmptyPromptInput(state: InputState): boolean {
  return state.value.length === 0 && state.images.length === 0;
}

export function routePromptKey(
  current: InputState,
  input: string,
  key: Key,
  ctx: PromptKeyRouteContext,
): PromptKeyAction | null {
  if (key.eventType === "release" || isEnterReleaseSequence(input)) {
    return null;
  }

  if (key.ctrl && !key.shift && !key.meta && input === "r") {
    return { kind: "open_history_search" };
  }

  if (key.escape) {
    return { kind: "escape" };
  }

  if (key.ctrl && input === "x") {
    return { kind: "ctrl_x" };
  }

  if (key.ctrl && !key.shift && !key.meta && input === "g") {
    return { kind: "open_editor" };
  }

  if ((key.return && key.ctrl && !key.shift && !key.meta) || isCtrlEnterSequence(input)) {
    return { kind: "force_send" };
  }

  if (
    (key.return && key.shift && !key.ctrl && !key.meta) ||
    isShiftEnterSequence(input) ||
    (input === "\n" && !key.return && !key.ctrl && !key.shift && !key.meta) ||
    (key.return && key.meta)
  ) {
    return { kind: "insert_newline" };
  }

  if (key.return) {
    return { kind: "return" };
  }

  if (key.tab && key.shift) {
    return { kind: "cycle_mode" };
  }

  if (key.tab) {
    return { kind: "tab" };
  }

  if (key.upArrow || key.downArrow) {
    return { kind: "vertical_arrow", direction: key.upArrow ? -1 : 1, shift: key.shift };
  }

  if (isCtrlShiftC(input, key)) {
    return { kind: "copy_selection" };
  }

  if (key.ctrl && !key.shift && !key.meta && input === "v") {
    return { kind: "paste_clipboard" };
  }

  if (
    key.leftArrow &&
    !key.ctrl &&
    !key.shift &&
    !key.meta &&
    getSelectionRange(current) === null &&
    current.value.length === 0
  ) {
    return { kind: "open_switcher" };
  }

  if (key.rightArrow && !key.ctrl && !key.shift && !key.meta && isEmptyPromptInput(current) && ctx.hasIdleNavigate) {
    return { kind: "idle_right" };
  }

  if ((key.home || key.end) && !key.ctrl && !key.meta) {
    return { kind: "home_or_end", toEnd: key.end, shift: key.shift };
  }

  if (!key.meta && ((key.ctrl && input === "_") || input === "\x1f")) {
    return { kind: "undo" };
  }

  if (key.meta && !key.ctrl && (input === "Z" || (key.shift && input.toLowerCase() === "z"))) {
    return { kind: "redo" };
  }

  if (key.meta && !key.ctrl && !key.shift && input === "z") {
    return { kind: "undo" };
  }

  if (key.meta && !key.ctrl && !key.shift && input === "s") {
    return { kind: "stash_toggle" };
  }

  if (key.meta && !key.ctrl && !key.shift && input === "q" && isEmptyPromptInput(current) && !ctx.shellActive) {
    return { kind: "focus_queue" };
  }

  if (key.meta && !key.ctrl && !key.shift && !ctx.shellActive && ctx.hasSwitchSession && input.length === 1) {
    if (input >= "1" && input <= "9") {
      return { kind: "switch_session", request: { kind: "slot", index: input.charCodeAt(0) - 49 } };
    }
    if (input === "0") {
      return { kind: "switch_session", request: { kind: "previous" } };
    }
    if (input === "a") {
      return { kind: "switch_session", request: { kind: "attention" } };
    }
  }

  if (key.ctrl && !key.shift && !key.meta && input === "y") {
    return { kind: "yank" };
  }

  if (key.meta && !key.ctrl && !key.shift && input === "y") {
    return { kind: "yank_pop" };
  }

  const edited = handleEditingKey(current, input, key);
  if (edited !== null) {
    const { killed, killDirection, editKind, ...next } = edited;
    return {
      kind: "edit",
      next,
      ...(killed ? { killed } : {}),
      ...(killDirection ? { killDirection } : {}),
      ...(editKind ? { editKind } : {}),
    };
  }

  if (key.ctrl && !key.shift && !key.meta && input === "p" && !ctx.shellActive && ctx.hasOpenHelp) {
    return { kind: "open_help" };
  }

  if (input === "?" && !key.ctrl && !key.meta && isEmptyPromptInput(current) && !ctx.shellActive && ctx.hasOpenHelp) {
    return { kind: "open_help" };
  }

  if (key.ctrl || key.meta || !input) {
    return null;
  }

  if (/^\r+$/.test(input)) {
    return { kind: "return" };
  }

  const printableInput = extractPrintableInput(input);
  if (!printableInput) {
    return null;
  }

  if (input.length > 1) {
    const typedLine = splitTrailingEnter(input);
    if (typedLine === null) {
      return { kind: "paste_text", text: extractPastedText(input) };
    }
    return { kind: "insert_and_return", text: sanitizeInput(extractPrintableInput(typedLine)) };
  }

  return { kind: "insert_text", text: sanitizeInput(printableInput) };
}

export interface PromptKeyDispatchDeps {
  current: InputState;
  stateRef: { readonly current: InputState };
  killRef: { current: KillRingState };
  desiredColRef: { current: number | null };
  historyNavRef: { current: HistoryNav };
  stashRef: { current: DraftSnapshot | null };
  innerWidth: number;
  isTurnRunning: boolean;
  readIsTurnRunning?: () => boolean;
  chordKeys: boolean;
  historyArrows: boolean;
  historyEntries: readonly string[];
  shellActive: boolean;
  shellStash: string | null;
  shellRecall: readonly string[];
  visualRowsOf: (state: Pick<InputState, "value" | "pastes">) => readonly VisualRow[];
  commitState: (
    next: InputState,
    preserveDesiredCol?: boolean,
    preserveHistoryNav?: boolean,
    undoKind?: UndoEditKind | "none",
    preserveLiteral?: boolean,
  ) => void;
  undo: () => void;
  redo: () => void;
  openHistorySearch: () => void;
  dropdownEscape: (current: InputState) => boolean;
  dropdownTab: (current: InputState) => void;
  dropdownArrow: (current: InputState, direction: -1 | 1, shift: boolean) => boolean;
  armChord: () => void;
  openEditor: () => void;
  triggerForceSend: () => void;
  handleReturn: (current: InputState) => void;
  copySelection: () => void;
  pasteClipboard: (shellActive: boolean) => void;
  invalidatePastes: () => void;
  handleShellPaste: (text: string) => boolean;
  insertPastedText: (text: string) => void;
  onCancel: () => void;
  onEscape?: () => boolean;
  onEscapeIdle?: () => void;
  onCycleMode?: () => void;
  onIdleNavigate?: (direction: "up" | "down" | "right") => boolean;
  onRecallQueued?: () => boolean;
  onFocusQueue?: () => boolean;
  onSwitchSession?: (request: SessionSwitchRequest) => boolean;
  onOpenSwitcher: () => void;
  onOpenHelp?: () => void;
  onNotice?: (message: string) => void;
  chordHint: string;
  chordHintRunning: string;
}

export function dispatchPromptKeyAction(action: PromptKeyAction, deps: PromptKeyDispatchDeps): void {
  const { current } = deps;
  const keepsKillState =
    action.kind === "yank" || action.kind === "yank_pop" || (action.kind === "edit" && action.killed !== undefined);
  if (!keepsKillState) {
    deps.killRef.current = breakKillState(deps.killRef.current);
  }
  switch (action.kind) {
    case "open_history_search":
      deps.openHistorySearch();
      return;
    case "escape": {
      if (deps.dropdownEscape(current)) return;
      const turnRunning = deps.readIsTurnRunning ? deps.readIsTurnRunning() : deps.isTurnRunning;
      if (!turnRunning && getSelectionRange(current) !== null) {
        deps.commitState({ ...current, selectionAnchor: null });
        return;
      }
      if (deps.onEscape) {
        if (!deps.onEscape() && isEmptyPromptInput(deps.stateRef.current)) {
          deps.onEscapeIdle?.();
        }
        return;
      }
      if (turnRunning) {
        deps.onCancel();
      } else {
        deps.onEscapeIdle?.();
      }
      return;
    }
    case "ctrl_x": {
      const turnRunning = deps.readIsTurnRunning ? deps.readIsTurnRunning() : deps.isTurnRunning;
      if (turnRunning) deps.onCancel();
      if (isChordAllowedForOwner(deps.shellActive ? "shell" : "prompt", deps.chordKeys)) {
        deps.armChord();
        deps.onNotice?.(turnRunning ? deps.chordHintRunning : deps.chordHint);
      }
      return;
    }
    case "open_editor":
      deps.openEditor();
      return;
    case "force_send":
      deps.triggerForceSend();
      return;
    case "insert_newline":
      deps.commitState(insertAt(current, "\n"));
      return;
    case "return":
      deps.handleReturn(current);
      return;
    case "cycle_mode":
      deps.onCycleMode?.();
      return;
    case "tab":
      deps.dropdownTab(current);
      return;
    case "vertical_arrow": {
      const { direction, shift } = action;
      if (deps.dropdownArrow(current, direction, shift)) return;
      if (
        !shift &&
        isEmptyPromptInput(current) &&
        !deps.shellActive &&
        deps.onIdleNavigate?.(direction === -1 ? "up" : "down")
      ) {
        return;
      }
      if (!shift && direction === -1 && isEmptyPromptInput(current) && !deps.shellActive && deps.onRecallQueued?.()) {
        return;
      }
      const moved = moveCursorVerticallyVisual(current.value, current.cursor, direction, deps.innerWidth, {
        desiredCol: deps.desiredColRef.current ?? undefined,
        charWidth: promptCharWidth(current.pastes),
        rows: deps.visualRowsOf(current),
      });
      if (moved !== null) {
        deps.desiredColRef.current = moved.desiredCol;
        deps.commitState(moveCursor(current, moved.cursor, shift), true, true);
      } else if (shift) {
        const boundary = direction === 1 ? current.value.length : 0;
        if (current.cursor !== boundary) {
          deps.commitState(moveCursor(current, boundary, true), false, true);
        }
      } else if (deps.historyArrows) {
        let entries: readonly HistoryEntry[];
        if (deps.shellActive) {
          const stash = deps.shellStash;
          const history = deps.shellRecall;
          entries = stash === null || stash === history.at(-1) ? history : [...history, stash];
        } else {
          const stash = deps.stashRef.current;
          const history = deps.historyEntries;
          const duplicateOfNewest =
            stash !== null && stash.images.length === 0 && stash.pastes.length === 0 && stash.value === history.at(-1);
          entries = stash === null ? history : [...(duplicateOfNewest ? history.slice(0, -1) : history), stash];
        }
        const step = stepHistory(current, direction, deps.historyNavRef.current, entries);
        if (step) {
          deps.invalidatePastes();
          deps.historyNavRef.current = step.nav;
          deps.commitState(step.state, false, true, "separate", step.state.literalInput);
        }
      }
      return;
    }
    case "copy_selection":
      deps.copySelection();
      return;
    case "paste_clipboard":
      deps.pasteClipboard(deps.shellActive);
      return;
    case "open_switcher":
      deps.onOpenSwitcher();
      return;
    case "idle_right":
      deps.onIdleNavigate?.("right");
      return;
    case "home_or_end": {
      const rows = deps.visualRowsOf(current);
      const rowIndex = visualRowOf(rows, current.cursor);
      const row = rows[rowIndex]!;
      const target = !action.toEnd
        ? row.start
        : isSoftWrappedRow(rows, rowIndex)
          ? prevGraphemeBoundary(current.value, row.end)
          : row.end;
      deps.commitState(moveCursor(current, target, action.shift));
      return;
    }
    case "undo":
      if (!deps.shellActive) deps.undo();
      return;
    case "redo":
      if (!deps.shellActive) deps.redo();
      return;
    case "stash_toggle": {
      if (deps.shellActive) return;
      const stashed = deps.stashRef.current;
      const empty = isEmptyDraft(current);
      if (empty && stashed === null) {
        return;
      }
      deps.invalidatePastes();
      if (empty && stashed !== null) {
        deps.stashRef.current = null;
        const restored = restoreDraftSnapshot(stashed);
        deps.commitState(restored, false, false, "separate", restored.literalInput);
        return;
      }
      const nextStash = snapshotFromState(current);
      deps.stashRef.current = nextStash;
      const restored = stashed !== null ? restoreDraftSnapshot(stashed) : EMPTY_STATE;
      deps.commitState(restored, false, false, "separate", restored.literalInput);
      return;
    }
    case "focus_queue":
      deps.onFocusQueue?.();
      return;
    case "switch_session":
      deps.onSwitchSession?.(action.request);
      return;
    case "yank": {
      const yanked = yankLatest(deps.killRef.current, current);
      if (yanked) {
        deps.killRef.current = yanked.ring;
        deps.commitState(yanked.state, false, false, "separate");
      } else {
        deps.killRef.current = breakKillState(deps.killRef.current);
      }
      return;
    }
    case "yank_pop": {
      const popped = yankPop(deps.killRef.current, current);
      if (popped) {
        deps.killRef.current = popped.ring;
        deps.commitState(popped.state, false, false, "separate");
      } else {
        deps.killRef.current = breakKillState(deps.killRef.current);
      }
      return;
    }
    case "edit":
      if (action.killed) {
        deps.killRef.current = recordKill(deps.killRef.current, action.killed, action.killDirection ?? "backward");
      } else {
        deps.killRef.current = breakKillState(deps.killRef.current);
      }
      deps.commitState(action.next, false, false, action.editKind ?? "separate");
      return;
    case "open_help":
      deps.onOpenHelp?.();
      return;
    case "paste_text":
      if (!deps.handleShellPaste(action.text)) deps.insertPastedText(action.text);
      return;
    case "insert_and_return":
      deps.commitState(insertAt(current, action.text), false, false, "separate");
      deps.handleReturn(deps.stateRef.current);
      return;
    case "insert_text":
      deps.commitState(
        insertAt(current, action.text),
        false,
        false,
        getSelectionRange(current) === null ? "insert" : "separate",
      );
      return;
  }
}
