import { getSelectionRange, insertAt, replaceTextRange, sanitizeInput, type InputState } from "./prompt-editing.js";

export const MAX_KILL_RING_ENTRIES = 50;

export type KillDirection = "backward" | "forward";

export interface YankSpan {
  start: number;
  end: number;
  index: number;
}

export interface KillRingState {
  entries: readonly string[];
  chainable: boolean;
  lastYank: YankSpan | null;
}

export const EMPTY_KILL_RING: KillRingState = {
  entries: [],
  chainable: false,
  lastYank: null,
};

export function breakKillState(ring: KillRingState): KillRingState {
  if (!ring.chainable && ring.lastYank === null) {
    return ring;
  }
  return { entries: ring.entries, chainable: false, lastYank: null };
}

export function recordKill(ring: KillRingState, rawText: string, direction: KillDirection): KillRingState {
  const text = sanitizeInput(rawText);
  if (text.length === 0) {
    return ring;
  }
  if (ring.chainable && ring.entries.length > 0) {
    const prev = ring.entries[ring.entries.length - 1]!;
    const merged = direction === "backward" ? text + prev : prev + text;
    return {
      entries: [...ring.entries.slice(0, -1), merged],
      chainable: true,
      lastYank: null,
    };
  }
  const nextEntries =
    ring.entries.length >= MAX_KILL_RING_ENTRIES
      ? [...ring.entries.slice(ring.entries.length - MAX_KILL_RING_ENTRIES + 1), text]
      : [...ring.entries, text];
  return {
    entries: nextEntries,
    chainable: true,
    lastYank: null,
  };
}

export function yankLatest(ring: KillRingState, state: InputState): { state: InputState; ring: KillRingState } | null {
  if (ring.entries.length === 0) {
    return null;
  }
  const index = ring.entries.length - 1;
  const text = sanitizeInput(ring.entries[index]!);
  if (text.length === 0) {
    return null;
  }
  const sel = getSelectionRange(state);
  const start = sel ? sel.start : state.cursor;
  const next = insertAt(state, text);
  return {
    state: next,
    ring: {
      entries: ring.entries,
      chainable: false,
      lastYank: { start, end: start + text.length, index },
    },
  };
}

export function yankPop(ring: KillRingState, state: InputState): { state: InputState; ring: KillRingState } | null {
  if (ring.lastYank === null || ring.entries.length === 0) {
    return null;
  }
  const { start, end, index } = ring.lastYank;
  if (start < 0 || end > state.value.length || state.cursor !== end) {
    return null;
  }
  if (ring.entries.length === 1) {
    return null;
  }
  const nextIndex = (index - 1 + ring.entries.length) % ring.entries.length;
  const text = sanitizeInput(ring.entries[nextIndex]!);
  const next = replaceTextRange(state, start, end, text);
  return {
    state: next,
    ring: {
      entries: ring.entries,
      chainable: false,
      lastYank: { start, end: start + text.length, index: nextIndex },
    },
  };
}
