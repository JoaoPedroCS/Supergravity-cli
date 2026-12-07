import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { filterSessionsByRoot } from "../../acp/workspace.js";
import type { SessionStore } from "../../store/session-store.js";
import {
  getFirstUserPrompt,
  resolveSessionDisplayTitle,
} from "../../store/session-title.js";
import type { MascotState } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import { SessionSwitcher, type PastSessionSummary } from "../SessionSwitcher.js";

/**
 * Snapshot a closing session's resume metadata before removing it from `SessionStore`
 * so it can appear in `Resume Past Session` immediately before `session/list` resolves.
 */
function buildOptimisticPastSession(
  store: SessionStore,
  sessionId: string,
  workspaceRoot: string,
): PastSessionSummary {
  const closingSession = store.getSession(sessionId);
  const firstPrompt = closingSession
    ? getFirstUserPrompt(closingSession.entries)
    : undefined;
  const resolved = resolveSessionDisplayTitle({
    sessionId,
    title: closingSession?.title,
    firstPrompt,
  });
  return {
    sessionId,
    cwd: closingSession?.cwd || workspaceRoot,
    ...(resolved.isPlaceholder ? {} : { title: resolved.text }),
    updatedAt: new Date().toISOString(),
  };
}

export interface SessionsOverlayProps {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: string;
  activeSessionId: string | null;
  mascotState: MascotState;
  columns: number;
  rows: number;
  initialFocus?: "open" | "resume";
  resumeFilter?: string;
  onClose: () => void;
  onError: (message: string) => void;
}

/**
 * Isolated subscriber for throttled switcher badges so background session updates
 * never re-render the active chat stream while the Home Screen is closed.
 */
export function SessionsOverlay({
  store,
  client,
  workspaceRoot,
  activeSessionId,
  mascotState,
  columns,
  rows,
  initialFocus,
  resumeFilter,
  onClose,
  onError,
}: SessionsOverlayProps): React.JSX.Element {
  const subscribeBadges = useCallback(
    (listener: () => void) => store.subscribeBadges(listener),
    [store],
  );
  const getBadgesSnapshot = useCallback(
    () => store.getBadgeSummaries(),
    [store],
  );
  const badges = useSyncExternalStore(
    subscribeBadges,
    getBadgesSnapshot,
    getBadgesSnapshot,
  );

  const subscribeLocalMeta = useCallback(
    (listener: () => void) => store.subscribeLocalMeta(listener),
    [store],
  );
  const getLocalMetaSnapshot = useCallback(
    () => store.getAllLocalMeta(),
    [store],
  );
  const localMeta = useSyncExternalStore(
    subscribeLocalMeta,
    getLocalMetaSnapshot,
    getLocalMetaSnapshot,
  );

  const [pastSessions, setPastSessions] = useState<PastSessionSummary[]>([]);
  const [loadingPast, setLoadingPast] = useState(true);
  const mountedRef = useRef(true);
  const listRequestSeqRef = useRef(0);

  const refreshPastSessions = useCallback(async () => {
    const reqId = ++listRequestSeqRef.current;
    setLoadingPast(true);
    try {
      const listed = await client.listSessions();
      if (!mountedRef.current || reqId !== listRequestSeqRef.current) {
        return;
      }
      const scoped = filterSessionsByRoot(listed, workspaceRoot).filter(
        (s) => !store.getSession(s.sessionId),
      );
      setPastSessions(scoped);
    } catch (error) {
      if (mountedRef.current && reqId === listRequestSeqRef.current) {
        onError(`Failed to list sessions: ${errorMessage(error)}`);
      }
    } finally {
      if (mountedRef.current && reqId === listRequestSeqRef.current) {
        setLoadingPast(false);
      }
    }
  }, [client, store, workspaceRoot, onError]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshPastSessions();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshPastSessions]);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      store.setActiveSession(sessionId);
      onClose();
    },
    [store, onClose],
  );

  const handleNewSession = useCallback(() => {
    onClose();
    void client
      .createSession(workspaceRoot)
      .then((newId) => {
        store.setActiveSession(newId);
      })
      .catch((error) => {
        onError(`Failed to create session: ${errorMessage(error)}`);
      });
  }, [client, store, workspaceRoot, onClose, onError]);

  const handleResumeSession = useCallback(
    (sessionId: string, cwd: string) => {
      onClose();
      void client
        .loadSession(sessionId, cwd)
        .then(() => {
          store.setActiveSession(sessionId);
        })
        .catch((error) => {
          onError(`Failed to resume session: ${errorMessage(error)}`);
        });
    },
    [client, store, onClose, onError],
  );

  const handleCancelSession = useCallback(
    (sessionId: string) => {
      void client.cancelTurn(sessionId).catch((error) => {
        onError(`Failed to cancel turn: ${errorMessage(error)}`);
      });
    },
    [client, onError],
  );

  const handleCloseSession = useCallback(
    (sessionId: string) => {
      const optimisticEntry = buildOptimisticPastSession(
        store,
        sessionId,
        workspaceRoot,
      );
      // closeSession captures the session state synchronously, so the entry can
      // move from Open Sessions to Resume Past Session right away while
      // session/close completes and session/list reconciles in the background.
      const closing = client.closeSession(sessionId);
      store.removeSession(sessionId);
      listRequestSeqRef.current += 1;
      setPastSessions((prev) => [
        optimisticEntry,
        ...prev.filter((item) => item.sessionId !== sessionId),
      ]);
      void closing
        .then(() => {
          if (mountedRef.current) {
            void refreshPastSessions();
          }
        })
        .catch((error) => {
          if (mountedRef.current) {
            // The seq bump above may have orphaned an in-flight list; reconcile it
            // (refreshPastSessions also settles loadingPast).
            void refreshPastSessions();
          }
          onError(`Failed to close session: ${errorMessage(error)}`);
        });
    },
    [client, store, workspaceRoot, refreshPastSessions, onError],
  );

  return (
    <SessionSwitcher
      badges={badges}
      activeSessionId={activeSessionId}
      pastSessions={pastSessions}
      localMeta={localMeta}
      mascotState={mascotState}
      columns={columns}
      rows={rows}
      initialFocus={initialFocus}
      resumeFilter={resumeFilter}
      loadingPast={loadingPast}
      onSelectSession={handleSelectSession}
      onNewSession={handleNewSession}
      onResumeSession={handleResumeSession}
      onCancelSession={handleCancelSession}
      onCloseSession={handleCloseSession}
      onClose={onClose}
    />
  );
}
