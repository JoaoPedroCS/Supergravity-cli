import type { DraftSnapshot } from "./prompt-editing.js";

export const MAX_UNDO_ENTRIES = 50;

export type UndoEditKind = "insert" | "delete_backward" | "delete_forward" | "separate";

export interface UndoGroup {
  kind: "insert" | "delete_backward" | "delete_forward";
  cursor: number;
}

export interface UndoStack {
  undo: readonly DraftSnapshot[];
  redo: readonly DraftSnapshot[];
  group: UndoGroup | null;
}

export const EMPTY_UNDO_STACK: UndoStack = {
  undo: [],
  redo: [],
  group: null,
};

function isSameContent(a: DraftSnapshot, b: DraftSnapshot): boolean {
  return a.value === b.value && a.images === b.images && a.pastes === b.pastes;
}

function pushBounded(entries: readonly DraftSnapshot[], entry: DraftSnapshot): readonly DraftSnapshot[] {
  return entries.length >= MAX_UNDO_ENTRIES
    ? [...entries.slice(entries.length - MAX_UNDO_ENTRIES + 1), entry]
    : [...entries, entry];
}

export function breakUndoGroup(stack: UndoStack): UndoStack {
  return stack.group === null ? stack : { ...stack, group: null };
}

export function recordUndoEdit(
  stack: UndoStack,
  before: DraftSnapshot,
  after: DraftSnapshot,
  kind: UndoEditKind,
): UndoStack {
  if (isSameContent(before, after)) {
    return before.cursor !== after.cursor ? breakUndoGroup(stack) : stack;
  }
  const canCoalesce =
    kind !== "separate" &&
    stack.group !== null &&
    stack.group.kind === kind &&
    stack.group.cursor === before.cursor &&
    stack.undo.length > 0;
  if (canCoalesce) {
    return {
      undo: stack.undo,
      redo: [],
      group: { kind, cursor: after.cursor },
    };
  }
  return {
    undo: pushBounded(stack.undo, before),
    redo: [],
    group: kind === "separate" ? null : { kind, cursor: after.cursor },
  };
}

export function applyUndo(
  stack: UndoStack,
  current: DraftSnapshot,
): { snapshot: DraftSnapshot; stack: UndoStack } | null {
  if (stack.undo.length === 0) {
    return null;
  }
  const snapshot = stack.undo[stack.undo.length - 1]!;
  return {
    snapshot,
    stack: {
      undo: stack.undo.slice(0, -1),
      redo: pushBounded(stack.redo, current),
      group: null,
    },
  };
}

export function applyRedo(
  stack: UndoStack,
  current: DraftSnapshot,
): { snapshot: DraftSnapshot; stack: UndoStack } | null {
  if (stack.redo.length === 0) {
    return null;
  }
  const snapshot = stack.redo[stack.redo.length - 1]!;
  return {
    snapshot,
    stack: {
      undo: pushBounded(stack.undo, current),
      redo: stack.redo.slice(0, -1),
      group: null,
    },
  };
}
