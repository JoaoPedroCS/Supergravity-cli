import type { SessionId } from "../domain/ids.js";
import { fuzzyFilter } from "../util/fuzzy.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import type { SessionLocalMeta, SessionLocalMetaMap } from "./local-session-meta.js";
import { resolveSessionDisplayTitle } from "./session-title.js";
export interface SortablePastSession {
  sessionId: string;
  cwd: string;
  title?: string;
  overrideTitle?: string;
  updatedAt?: string;
}

export function parseUpdatedAtMs(updatedAt: string | undefined): number | null {
  if (!updatedAt) return null;
  const trimmed = updatedAt.trim();
  if (trimmed.length === 0) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortPastSessions<T extends SortablePastSession>(sessions: readonly T[]): T[] {
  return sessions
    .map((session) => ({ session, updatedAtMs: parseUpdatedAtMs(session.updatedAt) }))
    .sort((a, b) => {
      if (a.updatedAtMs !== null && b.updatedAtMs !== null) {
        if (a.updatedAtMs !== b.updatedAtMs) {
          return b.updatedAtMs - a.updatedAtMs;
        }
      } else if (a.updatedAtMs !== null) {
        return -1;
      } else if (b.updatedAtMs !== null) {
        return 1;
      }
      return compareIds(a.session.sessionId, b.session.sessionId);
    })
    .map((entry) => entry.session);
}

export function isResumeCandidate(meta: SessionLocalMeta | undefined, archived = false) {
  return meta?.role !== "builder" && !!meta?.archived === archived;
}

export function resumeCandidates<T extends SortablePastSession & { sessionId: SessionId }>(
  sessions: readonly T[],
  meta: SessionLocalMetaMap = {},
  archived = false,
) {
  return sortPastSessions(sessions.filter(({ sessionId }) => isResumeCandidate(meta[sessionId], archived))).map(
    (session) => {
      const local = meta[session.sessionId];
      const display = resolveSessionDisplayTitle({ ...session, overrideTitle: local?.title ?? session.overrideTitle });
      return {
        session,
        pinned: !!local?.pinned,
        display: { ...display, text: stripTerminalControls(display.text) },
        sanitizedCwd: stripTerminalControls(session.cwd),
        id: stripTerminalControls(session.sessionId),
      };
    },
  );
}
export function filterResumeCandidates<T extends { display: { text: string }; sanitizedCwd: string; id: string }>(
  items: readonly T[],
  query: string,
) {
  const term = query.trim();
  const matches = fuzzyFilter(items, term, (item) => item.display.text);
  if (!term) return matches;
  const seen = new Set(matches);
  const lower = term.toLowerCase();
  return matches.concat(
    items.filter(
      (item) =>
        !seen.has(item) && (item.id.toLowerCase().includes(lower) || item.sanitizedCwd.toLowerCase().includes(lower)),
    ),
  );
}
