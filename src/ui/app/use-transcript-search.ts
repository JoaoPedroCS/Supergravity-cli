import type { Key } from "ink";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionId } from "../../domain/ids.js";
import type { SessionState } from "../../types/acp.js";
import { stripTerminalControls } from "../../util/terminal-text.js";
import type { ChatStreamHandle, ScrollAnchor } from "../ChatStream.js";
import { isSgrMouseSequence, supportsHyperlinks } from "../terminal.js";
import { findTranscriptMatches, SEARCH_SCOPES, SearchCache, type SearchScope } from "../transcript-search.js";
import { useChunkSafeState } from "../use-chunk-safe-state.js";
import {
  canTranscriptSearchHandleKey,
  type InteractionEvent,
  type InteractionOwner,
  type UiEffect,
} from "./interaction-state.js";

export interface Search {
  sessionId: string;
  saved: ScrollAnchor | null;
  end: ReturnType<ChatStreamHandle["viewEnd"]>;
  query: string;
  scope: SearchScope;
  selected?: string;
}

export interface SessionExpansion {
  expanded: boolean;
  overrides: ReadonlyMap<string, boolean>;
}

const collapsed: SessionExpansion = { expanded: false, overrides: new Map() };

export type TranscriptSearchSession = Pick<SessionState, "sessionId" | "entries" | "activeTurn">;

export interface UseTranscriptSearchOptions {
  session: TranscriptSearchSession | null;
  width: number;
  workspaceRoot: string;
  searchActive: boolean;
  readOwner: () => InteractionOwner;
  dispatch: (event: InteractionEvent) => readonly UiEffect[];
  notice: (message: string) => void;
  isInputSuppressed?: () => boolean;
  consumedKeyRef?: RefObject<boolean>;
  expansionStoreRef?: RefObject<Map<string, SessionExpansion>>;
}

export function useTranscriptSearch({
  session,
  width,
  workspaceRoot,
  searchActive,
  readOwner,
  dispatch,
  notice,
  isInputSuppressed,
  consumedKeyRef,
  expansionStoreRef,
}: UseTranscriptSearchOptions) {
  const stream = useRef<ChatStreamHandle>(null);
  const sid = session?.sessionId;
  const [state, read, set] = useChunkSafeState<Search | null>(null);
  const search = state && state.sessionId === sid && searchActive ? state : null;
  const [bySession, setBySessionState] = useState(() => new Map<string, SessionExpansion>(expansionStoreRef?.current));
  const bySessionRef = useRef(bySession);
  const setBySession = useCallback(
    (updater: (prev: Map<string, SessionExpansion>) => Map<string, SessionExpansion>) => {
      const current = bySessionRef.current;
      const next = updater(current);
      if (next === current) {
        return;
      }
      bySessionRef.current = next;
      if (expansionStoreRef) {
        expansionStoreRef.current = next;
      }
      setBySessionState(next);
    },
    [expansionStoreRef],
  );
  const { expanded, overrides } = (sid && bySession.get(sid)) || collapsed;
  const cacheRef = useRef<{ sid: string | undefined; cache: SearchCache }>({ sid, cache: new SearchCache() });
  if (cacheRef.current.sid !== sid) {
    cacheRef.current = { sid, cache: new SearchCache() };
  }
  const cache = cacheRef.current.cache;

  useEffect(() => {
    if (state && !search) set(null);
  }, [state, search, set]);

  const sessionEntries = session?.entries;
  const sessionActiveTurn = session?.activeTurn;
  const searchQuery = search?.query;
  const searchScope = search?.scope;
  const searchEnd = search?.end;

  const matches = useMemo(
    () =>
      !sessionEntries || searchQuery === undefined || searchScope === undefined
        ? []
        : findTranscriptMatches(sessionEntries, searchQuery, searchScope, {
            activeTurn: sessionActiveTurn ?? null,
            width,
            workspaceRoot,
            hyperlinksEnabled: supportsHyperlinks(),
            cache,
          }),
    [sessionEntries, sessionActiveTurn, searchQuery, searchScope, workspaceRoot, width, cache],
  );

  const last = useMemo(() => {
    if (!searchEnd) return -1;
    const { index, prefix } = searchEnd;
    const lastHit = matches.findLastIndex((m) => m.entryIndex <= index);
    const hit = matches[lastHit];
    if (!prefix || !hit?.needle || hit.entryIndex !== index) return lastHit;
    const first = matches.findIndex((m) => m.entryIndex === index);
    let cursor = 0;
    for (let i = first; i <= lastHit; i++) {
      const needle = matches[i]!.needle;
      const start = prefix.indexOf(needle, cursor);
      if (start < 0) return i - 1;
      cursor = start + needle.length;
    }
    return lastHit;
  }, [matches, searchEnd]);
  const selected = search?.selected ? matches.findIndex((m) => m.key === search.selected) : -1;
  const index = selected >= 0 ? selected : last >= 0 ? last : matches.length - 1;
  const match = matches[index];

  const matchKey = match?.key;
  const matchPart = match?.part;
  const matchEntryId = match?.entryId;
  const revealToken =
    search && matchKey !== undefined ? `${sid ?? ""}\0${searchScope}\0${searchQuery}\0${matchKey}` : null;
  const lastRevealRef = useRef<string | null>(null);

  // Keep the same occurrence as the live turn grows. Reveal hidden content
  // once on arrival so a manual Ctrl+O collapse sticks until the next jump.
  useEffect(() => {
    if (!revealToken || !sid || !matchKey || !matchEntryId) {
      lastRevealRef.current = null;
      return;
    }
    set((current) => (current && current.selected !== matchKey ? { ...current, selected: matchKey } : current));
    if (lastRevealRef.current === revealToken) {
      return;
    }
    lastRevealRef.current = revealToken;
    if (matchPart !== "text") {
      setBySession((prior) => {
        const current = prior.get(sid) ?? collapsed;
        if (current.overrides.get(matchEntryId) ?? current.expanded) {
          return prior;
        }
        const nextOverrides = new Map(current.overrides).set(matchEntryId, true);
        return new Map(prior).set(sid, { expanded: current.expanded, overrides: nextOverrides });
      });
    }
  }, [revealToken, sid, matchKey, matchPart, matchEntryId, set, setBySession]);

  const captureAndOpen = useCallback(
    (sessionId: SessionId, query: string) => {
      set({
        sessionId,
        query,
        scope: "text",
        saved: stream.current?.getScroll() ?? null,
        end: stream.current?.viewEnd() ?? { index: 0 },
      });
    },
    [set],
  );

  const restoreScroll = useCallback(() => {
    const current = read();
    if (current) {
      stream.current?.setScroll(current.saved);
    }
  }, [read]);

  const clearSearch = useCallback(() => {
    if (read() !== null) {
      set(null);
    }
  }, [read, set]);

  const find = useCallback(
    (query: string) => {
      dispatch({ kind: "open_search", query });
    },
    [dispatch],
  );

  const clearConsumedKey = useCallback(() => {
    if (consumedKeyRef) {
      consumedKeyRef.current = false;
    }
  }, [consumedKeyRef]);

  const handleKey = useCallback(
    (input: string, key: Key) => {
      if (consumedKeyRef) consumedKeyRef.current = false;
      if (isInputSuppressed?.() || key.eventType === "release") return;
      const owner = readOwner();
      if (!canTranscriptSearchHandleKey(owner)) return;
      if (key.ctrl && input === "t") {
        if (consumedKeyRef) consumedKeyRef.current = true;
        dispatch({ kind: "toggle_search" });
        return;
      }
      if (key.ctrl && input === "o") {
        if (consumedKeyRef) consumedKeyRef.current = true;
        const current = read();
        if (owner !== "search" || !current) {
          if (sid) {
            setBySession((prior) => {
              const prev = prior.get(sid) ?? collapsed;
              return new Map(prior).set(sid, { expanded: !prev.expanded, overrides: new Map() });
            });
          }
          notice(
            expanded
              ? "Collapsed transcript details (Ctrl+O to expand)"
              : "Expanded transcript details (Ctrl+O to collapse)",
          );
        } else if (match && sid) {
          setBySession((prior) => {
            const prev = prior.get(sid) ?? collapsed;
            const nextOverrides = new Map(prev.overrides);
            nextOverrides.set(match.entryId, !(nextOverrides.get(match.entryId) ?? prev.expanded));
            return new Map(prior).set(sid, { expanded: prev.expanded, overrides: nextOverrides });
          });
        }
        return;
      }
      if (owner !== "search") return;
      if (consumedKeyRef) consumedKeyRef.current = true;
      if (key.escape) {
        dispatch({ kind: "close_search", restoreScroll: true });
        return;
      }
      const current = read();
      if (!current) return;
      if (key.tab) {
        const scope =
          SEARCH_SCOPES[(SEARCH_SCOPES.indexOf(current.scope) + (key.shift ? 2 : 1)) % SEARCH_SCOPES.length]!;
        set({ ...current, scope, selected: undefined });
      } else if (key.return || key.upArrow || key.downArrow) {
        if (!match) return;
        const from = matches.findIndex((m) => m.key === current.selected);
        const start = from < 0 ? index : from;
        const next = (start + (key.downArrow ? 1 : -1) + matches.length) % matches.length;
        set({ ...current, selected: matches[next]!.key });
      } else if (key.rightArrow && match?.toolCallId) {
        dispatch({
          kind: "open_search_tool_view",
          overlay: {
            kind: "tool_view",
            target: {
              sessionId: current.sessionId,
              entryId: match.entryId,
              toolCallId: match.toolCallId,
              initialLine: match.line,
              initialOffset: match.offset,
            },
          },
        });
      } else if (key.backspace || key.delete) {
        set({ ...current, query: Array.from(current.query).slice(0, -1).join(""), selected: undefined });
      } else if (key.ctrl && input === "u") {
        set({ ...current, query: "", selected: undefined });
      } else if (!key.ctrl && !key.meta && input && !input.startsWith("\x1b") && !isSgrMouseSequence(input)) {
        set({ ...current, query: current.query + stripTerminalControls(input), selected: undefined });
      }
    },
    [
      consumedKeyRef,
      dispatch,
      expanded,
      index,
      isInputSuppressed,
      match,
      matches,
      notice,
      read,
      readOwner,
      set,
      setBySession,
      sid,
    ],
  );

  return {
    stream,
    expanded,
    overrides,
    match,
    search,
    find,
    handleKey,
    clearConsumedKey,
    captureAndOpen,
    restoreScroll,
    clearSearch,
    count: matches.length,
    position: index + 1,
    wrapped: last < 0 && !!match,
  };
}
