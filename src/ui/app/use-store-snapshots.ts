import { useCallback, useSyncExternalStore } from "react";
import type { QuotaManager, QuotaViewState } from "../../acp/quota.js";
import type { RemoteControl, RemoteControlStatus } from "../../acp/remote-control.js";
import type { LocalStatsStore, TurnStatRecord } from "../../store/local-stats.js";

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
