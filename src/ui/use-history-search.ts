import { useMemo, useRef, useState } from "react";
import type { Key } from "ink";
import type { InputState } from "./prompt-editing.js";
import { extractPrintableInput } from "./terminal.js";
import { truncateCells } from "./text-layout.js";

export interface SavedHistoryDraft {
  value: string;
  cursor: number;
  images: InputState["images"];
}

export interface HistorySearchController {
  active: boolean;
  query: string;
  match: string | null;
  matchPosition: number;
  matchCount: number;
  open: (draft: SavedHistoryDraft) => void;
  close: () => void;
  handleKey: (input: string, key: Key) => boolean;
}

export interface UseHistorySearchOptions {
  entries: readonly string[];
  onAccept: (text: string) => void;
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
): { head: string; rest: string } {
  const suffix =
    matchCount > 0 ? ` (${matchPosition}/${matchCount})` : " (no match)";
  const prefix = `reverse-i-search \`${query}\`: `;
  const preview = match ? match.replace(/\n/g, " ↵ ") : "";
  const innerWidth = Math.max(8, columns - 2);
  const full = truncateCells(`${prefix}${preview}${suffix}`, innerWidth);
  const prefixLen = Math.min(prefix.length, full.length);
  return {
    head: full.slice(0, prefixLen),
    rest: full.slice(prefixLen),
  };
}

export function useHistorySearch({
  entries,
  onAccept,
  onCancel,
}: UseHistorySearchOptions): HistorySearchController {
  const [active, setActive] = useState(false);
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const savedDraftRef = useRef<SavedHistoryDraft | null>(null);

  const matches = useMemo(
    () => (active ? filterHistoryMatches(entries, query) : []),
    [active, entries, query],
  );
  const clampedIndex =
    matches.length === 0 ? 0 : Math.min(matchIndex, matches.length - 1);
  const match = matches[clampedIndex] ?? null;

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

  const handleKey = (input: string, key: Key): boolean => {
    if (!active) {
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
    if (key.return) {
      const accepted = match;
      const draft = savedDraftRef.current;
      close();
      if (accepted !== null) {
        onAccept(accepted);
      } else if (draft) {
        onCancel(draft);
      }
      return true;
    }
    if (key.ctrl && !key.meta && !key.shift && input === "r") {
      if (matches.length > 0) {
        setMatchIndex((prev) => (prev + 1) % matches.length);
      }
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
    const printable = extractPrintableInput(input);
    if (printable) {
      setQuery((prev) => prev + printable);
      setMatchIndex(0);
    }
    return true;
  };

  return {
    active,
    query,
    match,
    matchPosition: matches.length === 0 ? 0 : clampedIndex + 1,
    matchCount: matches.length,
    open,
    close,
    handleKey,
  };
}
