import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createInMemoryOpenSessionsStore,
  type LocalOpenSessionsStore,
  type PersistedOpenSession,
} from "../../store/local-open-sessions.js";
import type { SessionStore } from "../../store/session-store.js";
import type { SessionState } from "../../types/acp.js";

function sessionSnapshot(session: SessionState): PersistedOpenSession {
  return {
    sessionId: session.sessionId,
    cwd: session.cwd,
    ...(session.title ? { title: session.title } : {}),
    ...(session.firstPrompt ? { firstPrompt: session.firstPrompt } : {}),
    ...(session.modelId ? { modelId: session.modelId } : {}),
    ...(session.thoughtLevel ? { thoughtLevel: session.thoughtLevel } : {}),
    ...(session.modeId ? { modeId: session.modeId } : {}),
  };
}

function hasPersistableContent(session: SessionState): boolean {
  return session.entries.length > 0 || session.firstPrompt !== undefined || session.activeTurn !== null;
}

/**
 * Tracks workspace open sessions in `open-sessions.json` so they can be lazily
 * restored in the Agents view on a fresh launch without calling `session/list`
 * or `session/load`.
 */
export function useOpenSessions({
  store,
  openSessionsStore: providedStore,
  workspaceRoot,
  activeSession,
}: {
  store: SessionStore;
  openSessionsStore?: LocalOpenSessionsStore;
  workspaceRoot: string;
  activeSession: SessionState | null;
}): {
  persistedSessions: PersistedOpenSession[];
  removePersistedSession: (sessionId: string) => void;
} {
  const fallbackStore = useMemo(() => createInMemoryOpenSessionsStore(), []);
  const openSessionsStore = providedStore ?? fallbackStore;
  const [persistedSessions, setPersistedSessions] = useState<PersistedOpenSession[]>(() =>
    openSessionsStore.getForWorkspace(workspaceRoot),
  );
  const lastSyncedRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    lastSyncedRef.current.clear();
    setPersistedSessions(openSessionsStore.getForWorkspace(workspaceRoot));
  }, [openSessionsStore, workspaceRoot]);

  const syncLiveSessions = useCallback(() => {
    let latestList: PersistedOpenSession[] | null = null;
    for (const sess of store.listSessions()) {
      if (!hasPersistableContent(sess)) {
        continue;
      }
      const snap = sessionSnapshot(sess);
      const fingerprint = JSON.stringify(snap);
      const alreadySynced = lastSyncedRef.current.has(sess.sessionId);
      if (alreadySynced && lastSyncedRef.current.get(sess.sessionId) === fingerprint) {
        continue;
      }
      lastSyncedRef.current.set(sess.sessionId, fingerprint);
      latestList = openSessionsStore.upsert(workspaceRoot, snap, alreadySynced ? { ifPresent: true } : undefined);
    }
    if (latestList !== null) {
      setPersistedSessions(latestList);
    }
  }, [store, openSessionsStore, workspaceRoot]);

  useEffect(() => {
    syncLiveSessions();
  }, [syncLiveSessions, activeSession]);

  useEffect(() => {
    const unsubBadges = store.subscribeBadges(() => {
      syncLiveSessions();
    });
    const unsubMeta = store.subscribeLocalMeta(() => {
      syncLiveSessions();
    });
    return () => {
      unsubBadges();
      unsubMeta();
    };
  }, [store, syncLiveSessions]);

  const removePersistedSession = useCallback(
    (sessionId: string) => {
      lastSyncedRef.current.delete(sessionId);
      setPersistedSessions(openSessionsStore.remove(workspaceRoot, sessionId));
    },
    [openSessionsStore, workspaceRoot],
  );

  return { persistedSessions, removePersistedSession };
}
