import { adjustScrollWindow } from "./slash-menu-layout.js";

export interface WindowedListKey {
  upArrow?: boolean;
  downArrow?: boolean;
  ctrl?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
  home?: boolean;
  end?: boolean;
}

export interface WindowedListMetrics {
  count: number;
  visibleCount: number;
  safeInitialIndex: number;
}

export interface WindowedListNav {
  selectedIndex: number;
  windowStart: number;
}

export function normalizeWindowedListMetrics(
  itemCount: number,
  maxVisible: number,
  initialIndex: number,
): WindowedListMetrics {
  return {
    count: Number.isFinite(itemCount) ? Math.max(0, Math.floor(itemCount)) : 0,
    visibleCount: Number.isFinite(maxVisible) ? Math.max(1, Math.floor(maxVisible)) : 1,
    safeInitialIndex: Number.isFinite(initialIndex) ? Math.floor(initialIndex) : 0,
  };
}

export function clampListIndex(index: number, count: number): number {
  return count > 0 ? Math.min(Math.max(index, 0), count - 1) : 0;
}

export function targetListIndex(
  current: number,
  count: number,
  pageSize: number,
  input: string,
  key: WindowedListKey,
): number | null {
  if (key.upArrow || (key.ctrl && input === "p")) {
    return (current - 1 + count) % count;
  }
  if (key.downArrow || (key.ctrl && input === "n")) {
    return (current + 1) % count;
  }
  if (key.pageUp) {
    return Math.max(0, current - pageSize);
  }
  if (key.pageDown) {
    return Math.min(count - 1, current + pageSize);
  }
  if (key.home) {
    return 0;
  }
  if (key.end) {
    return count - 1;
  }
  return null;
}

export function computeWindowSelection(
  currentNav: WindowedListNav,
  targetIndex: number,
  count: number,
  visibleCount: number,
): WindowedListNav {
  const next = clampListIndex(targetIndex, count);
  const current = clampListIndex(currentNav.selectedIndex, count);
  const currentWindow = adjustScrollWindow(currentNav.windowStart, current, count, visibleCount);
  return {
    selectedIndex: next,
    windowStart: adjustScrollWindow(currentWindow, next, count, visibleCount),
  };
}

export function windowedListIndicators(
  windowStart: number,
  count: number,
  visibleCount: number,
): { above: number; below: number } {
  return {
    above: windowStart,
    below: Math.max(0, count - (windowStart + Math.min(count, visibleCount))),
  };
}

export function formatScrollIndicators(above: number, below: number): string {
  return [above > 0 ? `↑ ${above} more` : null, below > 0 ? `↓ ${below} more` : null].filter(Boolean).join(" · ");
}

export function groupRuns<T, K>(items: readonly T[], keyOf: (item: T) => K): Array<{ key: K; items: T[] }> {
  const groups: Array<{ key: K; items: T[] }> = [];
  for (const item of items) {
    const key = keyOf(item);
    const current = groups.at(-1);
    if (current && Object.is(current.key, key)) {
      current.items.push(item);
    } else {
      groups.push({ key, items: [item] });
    }
  }
  return groups;
}

export function computeScrollStep(
  visibleRows: number,
  arrows: boolean,
  key: WindowedListKey,
): number | "home" | "end" | null {
  if (key.home) return "home";
  if (key.end) return "end";
  const page = Math.max(1, visibleRows - 1);
  if (key.pageUp) return -page;
  if (key.pageDown) return page;
  if (arrows && key.upArrow) return -1;
  if (arrows && key.downArrow) return 1;
  return null;
}

export function applyScrollStep(prev: number, maxScroll: number, step: number | "home" | "end"): number {
  if (step === "home") return 0;
  if (step === "end") return maxScroll;
  return Math.max(0, Math.min(maxScroll, Math.min(prev, maxScroll) + step));
}

export function parseHotkeyDigit(
  input: string,
  key: {
    ctrl?: boolean;
    meta?: boolean;
    shift?: boolean;
    super?: boolean;
    hyper?: boolean;
    eventType?: "press" | "repeat" | "release";
  },
): number | null {
  if (
    key.ctrl ||
    key.meta ||
    key.shift ||
    key.super ||
    key.hyper ||
    (key.eventType !== undefined && key.eventType !== "press") ||
    input.length !== 1
  ) {
    return null;
  }
  const code = input.charCodeAt(0);
  if (code < 49 || code > 57) return null;
  return code - 49;
}
