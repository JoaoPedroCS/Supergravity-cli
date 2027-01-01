import { useMemo, useRef } from "react";
import type { Key } from "ink";
import { fuzzyFilter } from "../util/fuzzy.js";
import { prevGraphemeBoundary, type DraftSnapshot } from "./prompt-editing.js";
import { cellWidth, graphemes, truncateCells } from "./text-layout.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import { splitSingleLineCursor, useSingleLineInput } from "./use-single-line-input.js";

export type SavedHistoryDraft = DraftSnapshot;

export interface HistorySearchPreviewSegment {
  text: string;
  matched: boolean;
}

export interface FormattedHistorySearchLine {
  head: string;
  headBeforeCursor: string;
  headAtCursor: string;
  headAfterCursor: string;
  previewSegments: readonly HistorySearchPreviewSegment[];
  suffix: string;
  before: string;
  matched: string;
  after: string;
}

export interface HistorySearchController {
  active: boolean;
  isActive: () => boolean;
  query: string;
  queryCursor: number;
  match: string | null;
  matchPosition: number;
  matchCount: number;
  open: (draft: SavedHistoryDraft) => void;
  close: () => void;
  accept: () => void;
  appendQuery: (text: string) => void;
  handleKey: (input: string, key: Key) => boolean;
}

export interface UseHistorySearchOptions {
  entries: readonly string[];
  onAccept: (text: string, cursor: number) => void;
  onCancel: (draft: SavedHistoryDraft) => void;
}

export function filterHistoryMatches(entries: readonly string[], query: string): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const text = entries[i]!;
    if (!seen.has(text)) {
      seen.add(text);
      deduped.push(text);
    }
  }
  if (query.length === 0) {
    return deduped;
  }
  return fuzzyFilter(deduped, query, (entry) => entry);
}

const HEAD_LEAD = "reverse-i-search `";
const HEAD_TAIL = "`: ";
const BOUNDARY_CHARS = new Set(["/", "-", "_", ".", " "]);

function isPreviewBoundary(parts: readonly string[], index: number): boolean {
  if (index === 0) return true;
  const prev = parts[index - 1]!;
  if (BOUNDARY_CHARS.has(prev)) return true;
  const curr = parts[index]!;
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function canFinishSubsequence(
  previewLower: readonly string[],
  queryLower: readonly string[],
  fromPreview: number,
  fromQuery: number,
): boolean {
  let pos = fromPreview;
  for (let qi = fromQuery; qi < queryLower.length; qi += 1) {
    const target = queryLower[qi]!;
    let found = -1;
    for (let pi = pos; pi < previewLower.length; pi += 1) {
      if (previewLower[pi] === target) {
        found = pi;
        break;
      }
    }
    if (found === -1) return false;
    pos = found + 1;
  }
  return true;
}

function buildPreviewHighlights(
  preview: string,
  query: string,
  truncated: boolean,
): { segments: HistorySearchPreviewSegment[]; before: string; matched: string; after: string } {
  if (preview.length === 0 || query.length === 0) {
    return {
      segments: preview.length > 0 ? [{ text: preview, matched: false }] : [],
      before: preview,
      matched: "",
      after: "",
    };
  }
  const searchable = truncated && preview.endsWith("…") ? preview.slice(0, -1) : preview;
  const ellipsis = truncated && preview.endsWith("…") ? "…" : "";
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const contiguous = new RegExp(escaped, "iu").exec(searchable);
  if (contiguous && contiguous[0].length > 0) {
    const start = contiguous.index;
    const end = start + contiguous[0].length;
    const before = searchable.slice(0, start);
    const matched = searchable.slice(start, end);
    const after = searchable.slice(end) + ellipsis;
    const segments: HistorySearchPreviewSegment[] = [];
    if (before.length > 0) segments.push({ text: before, matched: false });
    segments.push({ text: matched, matched: true });
    if (after.length > 0) segments.push({ text: after, matched: false });
    return { segments, before, matched, after };
  }

  const previewParts = graphemes(searchable);
  const queryParts = graphemes(query);
  const previewLower = previewParts.map((part) => part.toLowerCase());
  const queryLower = queryParts.map((part) => part.toLowerCase());
  const matchedIndices = new Set<number>();
  let pos = 0;
  for (let qi = 0; qi < queryLower.length; qi += 1) {
    const target = queryLower[qi]!;
    let boundaryHit = -1;
    let firstHit = -1;
    for (let pi = pos; pi < previewLower.length; pi += 1) {
      if (previewLower[pi] !== target) continue;
      if (firstHit === -1) firstHit = pi;
      if (isPreviewBoundary(previewParts, pi) && canFinishSubsequence(previewLower, queryLower, pi + 1, qi + 1)) {
        boundaryHit = pi;
        break;
      }
    }
    const chosen = boundaryHit !== -1 ? boundaryHit : firstHit;
    if (chosen === -1) {
      if (!truncated) {
        return {
          segments: [{ text: preview, matched: false }],
          before: preview,
          matched: "",
          after: "",
        };
      }
      break;
    }
    matchedIndices.add(chosen);
    pos = chosen + 1;
  }

  if (matchedIndices.size === 0) {
    return {
      segments: [{ text: preview, matched: false }],
      before: preview,
      matched: "",
      after: "",
    };
  }

  const segments: HistorySearchPreviewSegment[] = [];
  for (let i = 0; i < previewParts.length; i += 1) {
    const matched = matchedIndices.has(i);
    const part = previewParts[i]!;
    const last = segments[segments.length - 1];
    if (last && last.matched === matched) {
      last.text += part;
    } else {
      segments.push({ text: part, matched });
    }
  }
  if (ellipsis.length > 0) {
    const last = segments[segments.length - 1];
    if (last && !last.matched) last.text += ellipsis;
    else segments.push({ text: ellipsis, matched: false });
  }
  const firstMatchIdx = segments.findIndex((seg) => seg.matched);
  const before = segments
    .slice(0, firstMatchIdx)
    .map((s) => s.text)
    .join("");
  const matched = segments[firstMatchIdx]?.text ?? "";
  const after = segments
    .slice(firstMatchIdx + 1)
    .map((s) => s.text)
    .join("");
  return { segments, before, matched, after };
}

function fitQueryForWidth(query: string, cursor: number, maxWidth: number): { shown: string; cursor: number } {
  if (cellWidth(query) <= maxWidth) {
    return { shown: query, cursor };
  }
  if (maxWidth <= 1) {
    return { shown: maxWidth === 1 ? "…" : "", cursor: 0 };
  }
  const clamped = Math.max(0, Math.min(cursor, query.length));
  const prefix = query.slice(0, clamped);
  if (cellWidth(prefix) < maxWidth) {
    const shown = truncateCells(query, maxWidth);
    return { shown, cursor: Math.min(clamped, shown.length) };
  }
  const budget = maxWidth - 1;
  const parts = graphemes(prefix);
  let tail = "";
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const w = cellWidth(parts[i]!);
    if (used + w > budget) break;
    tail = parts[i]! + tail;
    used += w;
  }
  const shown = `…${tail}`;
  return { shown, cursor: shown.length };
}

export function formatHistorySearchLine(
  query: string,
  match: string | null,
  matchPosition: number,
  matchCount: number,
  columns: number,
  queryCursor = query.length,
): FormattedHistorySearchLine {
  const innerWidth = Math.max(1, columns - 2);
  const rawSuffix = matchCount > 0 ? ` (${matchPosition}/${matchCount})` : " (no match)";
  const suffixWidth = cellWidth(rawSuffix);
  if (suffixWidth > innerWidth) {
    const clippedSuffix = truncateCells(rawSuffix, innerWidth);
    return {
      head: "",
      headBeforeCursor: "",
      headAtCursor: "",
      headAfterCursor: "",
      previewSegments: [],
      suffix: clippedSuffix,
      before: "",
      matched: "",
      after: clippedSuffix,
    };
  }

  const remaining = innerWidth - suffixWidth;
  const lead = remaining >= cellWidth(HEAD_LEAD + HEAD_TAIL) + 4 ? HEAD_LEAD : "R `";
  const leadWidth = cellWidth(lead);
  const tailWidth = cellWidth(HEAD_TAIL);
  const fullHead = `${lead}${query}${HEAD_TAIL}`;

  let head = "";
  let headBeforeCursor = "";
  let headAtCursor = "";
  let headAfterCursor = "";
  let previewBudget = 0;

  if (cellWidth(fullHead) <= remaining) {
    head = fullHead;
    const parts = splitSingleLineCursor(query, queryCursor);
    if (parts.atEnd) {
      headBeforeCursor = `${lead}${query}`;
      headAtCursor = "`";
      headAfterCursor = ": ";
    } else {
      headBeforeCursor = `${lead}${parts.before}`;
      headAtCursor = parts.atCursor;
      headAfterCursor = `${parts.after}${HEAD_TAIL}`;
    }
    previewBudget = remaining - cellWidth(fullHead);
  } else if (leadWidth + tailWidth < remaining) {
    const fitted = fitQueryForWidth(query, queryCursor, remaining - leadWidth - tailWidth);
    head = `${lead}${fitted.shown}${HEAD_TAIL}`;
    const parts = splitSingleLineCursor(fitted.shown, fitted.cursor);
    if (parts.atEnd) {
      headBeforeCursor = `${lead}${fitted.shown}`;
      headAtCursor = "`";
      headAfterCursor = ": ";
    } else {
      headBeforeCursor = `${lead}${parts.before}`;
      headAtCursor = parts.atCursor;
      headAfterCursor = `${parts.after}${HEAD_TAIL}`;
    }
    previewBudget = Math.max(0, remaining - cellWidth(head));
  } else {
    head = truncateCells(fullHead, remaining);
    headBeforeCursor = head;
    previewBudget = 0;
  }

  const rawPreview = match ? match.replace(/\n/g, " ↵ ") : "";
  const shownPreview = previewBudget > 0 ? truncateCells(rawPreview, previewBudget) : "";
  const truncated = shownPreview !== rawPreview;
  const highlighted = buildPreviewHighlights(shownPreview, query, truncated);

  return {
    head,
    headBeforeCursor,
    headAtCursor,
    headAfterCursor,
    previewSegments: highlighted.segments,
    suffix: rawSuffix,
    before: highlighted.before,
    matched: highlighted.matched,
    after: `${highlighted.after}${rawSuffix}`,
  };
}

export function useHistorySearch({ entries, onAccept, onCancel }: UseHistorySearchOptions): HistorySearchController {
  const [active, readActive, setActive] = useChunkSafeState(false);
  const [matchIndex, readMatchIndex, setMatchIndex] = useChunkSafeState(0);
  const queryInput = useSingleLineInput({
    allowArrows: false,
    onChange: () => setMatchIndex(0),
  });
  const savedDraftRef = useRef<SavedHistoryDraft | null>(null);

  const query = queryInput.value;
  const matches = useMemo(() => (active ? filterHistoryMatches(entries, query) : []), [active, entries, query]);
  const clampedIndex = matches.length === 0 ? 0 : Math.min(matchIndex, matches.length - 1);
  const match = matches[clampedIndex] ?? null;

  const currentMatches = (): string[] =>
    readActive() === active && queryInput.readValue() === query
      ? matches
      : filterHistoryMatches(entries, queryInput.readValue());

  const open = (draft: SavedHistoryDraft): void => {
    savedDraftRef.current = draft;
    setActive(true);
    queryInput.clear();
    setMatchIndex(0);
  };

  const close = (): void => {
    savedDraftRef.current = null;
    setActive(false);
    queryInput.clear();
    setMatchIndex(0);
  };

  const acceptAt = (cursorAt: "start" | "beforeLast" | "end"): void => {
    const found = currentMatches();
    const accepted = found.length === 0 ? null : found[Math.min(readMatchIndex(), found.length - 1)]!;
    const draft = savedDraftRef.current;
    close();
    if (accepted !== null) {
      const cursor =
        cursorAt === "start"
          ? 0
          : cursorAt === "beforeLast"
            ? prevGraphemeBoundary(accepted, accepted.length)
            : accepted.length;
      onAccept(accepted, cursor);
    } else if (draft) {
      onCancel(draft);
    }
  };

  const appendQuery = (text: string): void => {
    if (!readActive()) {
      return;
    }
    queryInput.insertText(text);
  };

  const handleKey = (input: string, key: Key): boolean => {
    if (!readActive()) {
      return false;
    }
    if (key.escape || (key.ctrl && input === "g")) {
      const draft = savedDraftRef.current;
      close();
      if (draft) {
        onCancel(draft);
      }
      return true;
    }
    if (key.return || key.leftArrow || key.rightArrow || key.home || key.end) {
      acceptAt(key.home ? "start" : key.leftArrow ? "beforeLast" : "end");
      return true;
    }
    const plainCtrl = key.ctrl && !key.meta && !key.shift;
    if ((plainCtrl && input === "r") || key.upArrow) {
      const count = currentMatches().length;
      if (count > 0) {
        setMatchIndex((prev) => (Math.min(prev, count - 1) + 1) % count);
      }
      return true;
    }
    if ((plainCtrl && input === "s") || key.downArrow) {
      const count = currentMatches().length;
      if (count > 0) {
        setMatchIndex((prev) => (Math.min(prev, count - 1) - 1 + count) % count);
      }
      return true;
    }
    if (!key.ctrl && !key.meta && input) {
      const enter = /\r\n?$|\n$/.exec(input);
      if (enter) {
        queryInput.insertText(input.slice(0, enter.index));
        acceptAt("end");
        return true;
      }
    }
    queryInput.handleKey(input, key);
    return true;
  };

  return {
    active,
    isActive: readActive,
    query,
    queryCursor: queryInput.cursor,
    match,
    matchPosition: matches.length === 0 ? 0 : clampedIndex + 1,
    matchCount: matches.length,
    open,
    close,
    accept: () => acceptAt("end"),
    appendQuery,
    handleKey,
  };
}
