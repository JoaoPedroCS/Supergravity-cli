import { useEffect, useMemo, useRef, useState } from "react";
import type { Key } from "ink";
import type { SessionState } from "../../types/acp.js";
import { stripTerminalControls } from "../../util/terminal-text.js";
import type { ChatStreamHandle, ScrollAnchor } from "../ChatStream.js";
import { isSgrMouseSequence, supportsHyperlinks } from "../terminal.js";
import { findTranscriptMatches, SEARCH_SCOPES, SearchCache, type SearchScope } from "../transcript-search.js";
import { useChunkSafeState } from "../use-chunk-safe-state.js";
import type { Overlay } from "./overlay.js";

export interface Search {
  sessionId: string;
  saved: ScrollAnchor | null;
  end: ReturnType<ChatStreamHandle["viewEnd"]>;
  query: string;
  scope: SearchScope;
  selected?: string;
}

interface Expansion {
  expanded: boolean;
  overrides: ReadonlyMap<string, boolean>;
}

const collapsed: Expansion = { expanded: false, overrides: new Map() };

export function useTranscriptSearch(
  session: SessionState | null,
  workspaceRoot: string,
  asking: boolean,
  setOverlay: (overlay: Overlay) => void,
  notice: (message: string) => void,
) {
  const stream = useRef<ChatStreamHandle>(null);
  const sid = session?.sessionId;
  const [state, read, set] = useChunkSafeState<Search | null>(null);
  const search = state && state.sessionId === sid && !asking ? state : null;
  const [bySession, setBySession] = useState(() => new Map<string, Expansion>());
  const { expanded, overrides } = (sid && bySession.get(sid)) || collapsed;
  const cache = useMemo(() => new SearchCache(), [sid]);
  useEffect(() => {
    if (state && !search) set(null);
  }, [state, search]);

  const matches = useMemo(
    () =>
      !session || !search
        ? []
        : findTranscriptMatches(session.entries, search.query, search.scope, {
            activeTurn: session.activeTurn,
            workspaceRoot,
            hyperlinksEnabled: supportsHyperlinks(),
            cache,
          }),
    [session?.entries, session?.activeTurn, search?.query, search?.scope, workspaceRoot, cache],
  );

  const last = useMemo(() => {
    if (!search) return -1;
    const { index, prefix } = search.end;
    const last = matches.findLastIndex((m) => m.entryIndex <= index);
    const hit = matches[last];
    if (!prefix || !hit?.needle || hit.entryIndex !== index) return last;
    const first = matches.findIndex((m) => m.entryIndex === index);
    let cursor = 0;
    for (let i = first; i <= last; i++) {
      const needle = matches[i]!.needle;
      const start = prefix.indexOf(needle, cursor);
      if (start < 0) return i - 1;
      cursor = start + needle.length;
    }
    return last;
  }, [matches, search?.end]);
  const selected = search?.selected ? matches.findIndex((m) => m.key === search.selected) : -1;
  const index = selected >= 0 ? selected : last >= 0 ? last : matches.length - 1;
  const match = matches[index];

  function updateExpansion(next: Expansion) {
    if (sid) setBySession((prior) => new Map(prior).set(sid, next));
  }

  // Keep the same occurrence as the live turn grows. Reveal hidden content
  // once on arrival so a manual Ctrl+O collapse sticks until the next jump.
  useEffect(() => {
    if (!search || !match) return;
    set((current) => current && { ...current, selected: match.key });
    if (match.part !== "text" && !(overrides.get(match.entryId) ?? expanded)) {
      updateExpansion({ expanded, overrides: new Map(overrides).set(match.entryId, true) });
    }
  }, [match?.key, search?.scope, search?.query]);

  function find(query: string) {
    if (!sid || asking) return;
    set({
      sessionId: sid,
      query,
      scope: "text",
      saved: stream.current?.getScroll() ?? null,
      end: stream.current?.viewEnd() ?? { index: 0 },
    });
  }

  function handleKey(input: string, key: Key) {
    const current = read();
    if (key.eventType === "release") return;
    if (key.ctrl && input === "t") {
      if (current) set(null);
      else find("");
      return;
    }
    if (key.ctrl && input === "o") {
      if (!current) {
        updateExpansion({ expanded: !expanded, overrides: new Map() });
        notice(
          expanded
            ? "Collapsed transcript details (Ctrl+O to expand)"
            : "Expanded transcript details (Ctrl+O to collapse)",
        );
      } else if (match) {
        const next = new Map(overrides);
        next.set(match.entryId, !(next.get(match.entryId) ?? expanded));
        updateExpansion({ expanded, overrides: next });
      }
      return;
    }
    if (!current) return;
    if (key.escape) {
      stream.current?.setScroll(current.saved);
      set(null);
    } else if (key.tab) {
      const scope = SEARCH_SCOPES[(SEARCH_SCOPES.indexOf(current.scope) + (key.shift ? 2 : 1)) % SEARCH_SCOPES.length]!;
      set({ ...current, scope, selected: undefined });
    } else if (key.return || key.upArrow || key.downArrow) {
      if (!match) return;
      const from = matches.findIndex((m) => m.key === current.selected);
      const start = from < 0 ? index : from;
      const next = (start + (key.downArrow ? 1 : -1) + matches.length) % matches.length;
      set({ ...current, selected: matches[next]!.key });
    } else if (key.rightArrow && match?.toolCallId) {
      setOverlay({
        kind: "tool_view",
        target: {
          sessionId: current.sessionId,
          entryId: match.entryId,
          toolCallId: match.toolCallId,
          initialLine: match.line,
          initialOffset: match.offset,
        },
      });
    } else if (key.backspace || key.delete) {
      set({ ...current, query: Array.from(current.query).slice(0, -1).join(""), selected: undefined });
    } else if (key.ctrl && input === "u") {
      set({ ...current, query: "", selected: undefined });
    } else if (!key.ctrl && !key.meta && input && !input.startsWith("\x1b") && !isSgrMouseSequence(input)) {
      set({ ...current, query: current.query + stripTerminalControls(input), selected: undefined });
    }
  }

  return {
    stream,
    expanded,
    overrides,
    match,
    search,
    find,
    handleKey,
    count: matches.length,
    position: index + 1,
    wrapped: last < 0 && !!match,
  };
}
