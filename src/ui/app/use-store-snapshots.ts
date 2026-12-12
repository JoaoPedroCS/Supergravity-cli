import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { QuotaManager, QuotaViewState } from "../../acp/quota.js";
import type { RemoteControl, RemoteControlStatus } from "../../acp/remote-control.js";
import type { LocalStatsStore, TurnStatRecord } from "../../store/local-stats.js";
import type { SessionLocalMetaMap } from "../../store/local-session-meta.js";
import type { SessionStore } from "../../store/session-store.js";
import type { BadgeSummary, SessionState } from "../../types/acp.js";

const EMPTY_STATS_TURNS: readonly TurnStatRecord[] = [];

/** Latest account quota state, or `null` when no quota manager is wired. */
export function useQuotaState(
  quotaManager: QuotaManager | undefined,
): QuotaViewState | null {
  const subscribe = useCallback(
    (listener: () => void) => quotaManager?.subscribe(listener) ?? (() => {}),
    [quotaManager],
  );
  const getSnapshot = useCallback(
    (): QuotaViewState | null => quotaManager?.getState() ?? null,
    [quotaManager],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Persisted per-turn stats, empty when no stats store is wired. */
export function useStatsTurns(
  statsStore: LocalStatsStore | undefined,
): readonly TurnStatRecord[] {
  const subscribe = useCallback(
    (listener: () => void) => statsStore?.subscribe(listener) ?? (() => {}),
    [statsStore],
  );
  const getSnapshot = useCallback(
    (): readonly TurnStatRecord[] => statsStore?.getTurns() ?? EMPTY_STATS_TURNS,
    [statsStore],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Last known remote-control status, or `null` when unknown or not wired. */
export function useRemoteStatus(
  remoteControl: RemoteControl | undefined,
): RemoteControlStatus | null {
  const subscribe = useCallback(
    (listener: () => void) => remoteControl?.subscribe(listener) ?? (() => {}),
    [remoteControl],
  );
  const getSnapshot = useCallback(
    (): RemoteControlStatus | null => remoteControl?.getLast() ?? null,
    [remoteControl],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useActiveSession(store: SessionStore): SessionState | null {
  const subscribe = useCallback((listener: () => void) => store.subscribeActive(listener), [store]);
  const getSnapshot = useCallback(() => store.getActiveSession(), [store]);
  const session = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const cwd = session?.cwd;
  useEffect(() => {
    if (cwd) store.refreshCheckout(cwd);
  }, [store, cwd, session?.sessionId]);
  return session;
}

export function useLocalMeta(store: SessionStore): SessionLocalMetaMap {
  const subscribe = useCallback((listener: () => void) => store.subscribeLocalMeta(listener), [store]);
  const getSnapshot = useCallback(() => store.getAllLocalMeta(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useBadges(store: SessionStore): readonly BadgeSummary[] {
  const subscribe = useCallback((listener: () => void) => store.subscribeBadges(listener), [store]);
  const getSnapshot = useCallback(() => store.getBadgeSummaries(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
