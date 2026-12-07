import { useCallback, useSyncExternalStore } from "react";
import type { QuotaManager, QuotaViewState } from "../../acp/quota.js";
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
