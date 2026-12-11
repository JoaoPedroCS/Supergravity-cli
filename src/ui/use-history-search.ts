import { useMemo, useRef } from "react";
import type { Key } from "ink";
import { prevGraphemeBoundary, type InputState } from "./prompt-editing.js";
import { extractPrintableInput } from "./terminal.js";
import { truncateCells } from "./text-layout.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export interface SavedHistoryDraft {
  value: string;
  cursor: number;
  images: InputState["images"];
  pastes: InputState["pastes"];
}

export interface HistorySearchController {
  active: boolean;
  /** Reads `active` at key time, so keys in the same stdin chunk as Ctrl+R see it. */
  isActive: () => boolean;
  query: string;
  match: string | null;
  matchPosition: number;
  matchCount: number;
  open: (draft: SavedHistoryDraft) => void;
  close: () => void;
  /** Accepts the current match (or restores the saved draft when nothing matches). */
  accept: () => void;
  /** Adds pasted text (its first line) to the query. */
  appendQuery: (text: string) => void;
  handleKey: (input: string, key: Key) => boolean;
}

export interface UseHistorySearchOptions {
  entries: readonly string[];
  /** Accepts the match with the caret at `cursor`. */
  onAccept: (text: string, cursor: number) => void;
  onCancel: (draft: SavedHistoryDraft) => void;
}

/**
 * Filter prompt history entries by case-insensitive substring match, ordered
 * newest → oldest and deduplicated so cycling Ctrl+R never repeats identical lines.
 */
export function filterHistoryMatches(
  entries: readonly string[],
  query: string,
): string[] {
  const needle = query.toLowerCase();
  const seen = new Set<string>();
  const matches: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const text = entries[i]!;
    if (seen.has(text)) {
      continue;
    }
    if (needle.length === 0 || text.toLowerCase().includes(needle)) {
      seen.add(text);
      matches.push(text);
    }
  }
  return matches;
}

export function formatHistorySearchLine(
  query: string,
  match: string | null,
  matchPosition: number,
  matchCount: number,
  columns: number,
): { head: string; before: string; matched: string; after: string } {
  const suffix =
    matchCount > 0 ? ` (${matchPosition}/${matchCount})` : " (no match)";
  const prefix = `reverse-i-search \`${query}\`: `;
  const preview = match ? match.replace(/\n/g, " ↵ ") : "";
  const innerWidth = Math.max(8, columns - 2);
  const full = truncateCells(`${prefix}${preview}${suffix}`, innerWidth);
  const prefixLen = Math.min(prefix.length, full.length);
  const rest = full.slice(prefixLen);
  // Matched on the original text: lower-casing can change a string's length.
  const found =
    query.length > 0
      ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu").exec(
          rest.slice(0, preview.length),
        )
      : null;
  const start = found ? found.index : -1;
  const end = found ? found.index + found[0].length : 0;
  return {
    head: full.slice(0, prefixLen),
    before: start === -1 ? rest : rest.slice(0, start),
    matched: start === -1 ? "" : rest.slice(start, end),
    after: start === -1 ? "" : rest.slice(end),
  };
}

export function useHistorySearch({
  entries,
  onAccept,
  onCancel,
}: UseHistorySearchOptions): HistorySearchController {
  // Chunk-safe: several keys can arrive in one stdin read, before a render.
  const [active, readActive, setActive] = useChunkSafeState(false);
  const [query, readQuery, setQuery] = useChunkSafeState("");
  const [matchIndex, readMatchIndex, setMatchIndex] = useChunkSafeState(0);
  const savedDraftRef = useRef<SavedHistoryDraft | null>(null);

  const matches = useMemo(
    () => (active ? filterHistoryMatches(entries, query) : []),
    [active, entries, query],
  );
  const clampedIndex =
    matches.length === 0 ? 0 : Math.min(matchIndex, matches.length - 1);
  const match = matches[clampedIndex] ?? null;

  /** Matches for the query as of now (not as of the last render). */
  const currentMatches = (): string[] =>
    readActive() === active && readQuery() === query
      ? matches
      : filterHistoryMatches(entries, readQuery());

  const open = (draft: SavedHistoryDraft): void => {
    savedDraftRef.current = draft;
    setActive(true);
    setQuery("");
    setMatchIndex(0);
  };

  const close = (): void => {
    savedDraftRef.current = null;
    setActive(false);
    setQuery("");
    setMatchIndex(0);
  };

  const acceptAt = (cursorAt: "start" | "beforeLast" | "end"): void => {
    const found = currentMatches();
    const accepted =
      found.length === 0 ? null : found[Math.min(readMatchIndex(), found.length - 1)]!;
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
    const firstLine = extractPrintableInput(text.replace(/\r\n?/g, "\n").split("\n")[0] ?? "");
    if (firstLine) {
      setQuery((prev) => prev + firstLine);
      setMatchIndex(0);
    }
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
      setMatchIndex((prev) => Math.max(0, Math.min(prev, count - 1) - 1));
      return true;
    }
    if (key.backspace || key.delete) {
      setQuery((prev) => prev.slice(0, -1));
      setMatchIndex(0);
      return true;
    }
    if (key.ctrl || key.meta || !input) {
      return true;
    }
    // Typed text and Enter batched in one chunk (`fix\r`, `fix\r\n`): search, then accept.
    const enter = /\r\n?$|\n$/.exec(input);
    const printable = extractPrintableInput(enter ? input.slice(0, enter.index) : input);
    if (printable) {
      setQuery((prev) => prev + printable);
      setMatchIndex(0);
    }
    if (enter) {
      acceptAt("end");
    }
    return true;
  };

  return {
    active,
    isActive: readActive,
    query,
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
