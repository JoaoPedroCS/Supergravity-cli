import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionId } from "../../domain/ids.js";
import type { SessionStore } from "../../store/session-store.js";
import { isSessionBusy } from "../../store/session-transitions.js";
import type { PromptAttachments, SessionStatus } from "../../types/acp.js";
import type { DraftSnapshot } from "../prompt-editing.js";

export interface QueuedPrompt {
  readonly id?: number;
  text: string;
  attachments?: PromptAttachments;
  snapshot?: DraftSnapshot;
}

export type PromptQueues = ReadonlyMap<SessionId, readonly QueuedPrompt[]>;

const FLUSH_STATUSES: ReadonlySet<SessionStatus> = new Set(["idle", "done"]);

export { isSessionBusy };

export interface PromptQueue {
  queues: PromptQueues;
  readQueue(sessionId: SessionId): readonly QueuedPrompt[];
  isPaused(sessionId: SessionId): boolean;
  setPaused(sessionId: SessionId, paused: boolean): void;
  enqueue(sessionId: SessionId, prompt: QueuedPrompt): void;
  popLast(sessionId: SessionId): QueuedPrompt | null;
  removeAt(sessionId: SessionId, index: number, expected?: QueuedPrompt): QueuedPrompt | null;
  move(sessionId: SessionId, from: number, to: number, expected?: QueuedPrompt): boolean;
  clear(sessionId: SessionId): void;
  resume(sessionId: SessionId): boolean;
  sendFirst(sessionId: SessionId, prompt: QueuedPrompt): boolean;
  peekHead(sessionId: SessionId): QueuedPrompt | undefined;
  forceSend(sessionId: SessionId, prompt?: QueuedPrompt, alreadyCancelled?: boolean): boolean;
  forceSendAt(sessionId: SessionId, index: number, expected?: QueuedPrompt): boolean;
  clearPendingForceSend(sessionId: SessionId): void;
}

function resolveItemIndex(items: readonly QueuedPrompt[], index: number, expected?: QueuedPrompt): number {
  if (expected !== undefined) {
    const byRef = items.indexOf(expected);
    if (byRef !== -1) return byRef;
    if (expected.id !== undefined) {
      return items.findIndex((item) => item.id === expected.id);
    }
    return -1;
  }
  return index >= 0 && index < items.length ? index : -1;
}

export function usePromptQueue({
  store,
  send,
  validate,
  cancelTurn,
}: {
  store: Pick<SessionStore, "getSession" | "subscribeBadges" | "subscribeActive"> &
    Partial<Pick<SessionStore, "subscribeTranscriptDrops">>;
  send: (sessionId: SessionId, prompt: QueuedPrompt) => Promise<boolean>;
  validate?: (sessionId: SessionId, prompt: QueuedPrompt) => boolean;
  cancelTurn?: (sessionId: SessionId) => Promise<void> | void;
}): PromptQueue {
  const [queues, setQueues] = useState<PromptQueues>(() => new Map());
  const queuesRef = useRef<PromptQueues>(queues);
  const [pausedSessions, setPausedSessions] = useState<ReadonlySet<SessionId>>(() => new Set());
  const pausedRef = useRef<ReadonlySet<SessionId>>(pausedSessions);
  const inFlightRef = useRef<Map<SessionId, number>>(new Map());
  const pendingForceSendRef = useRef<Map<SessionId, QueuedPrompt>>(new Map());
  const clearGenRef = useRef<Map<SessionId, number>>(new Map());
  const nextIdRef = useRef(0);
  const nextFlightRef = useRef(0);
  const mountedRef = useRef(true);
  const sendRef = useRef(send);
  sendRef.current = send;
  const validateRef = useRef(validate);
  validateRef.current = validate;
  const cancelTurnRef = useRef(cancelTurn);
  cancelTurnRef.current = cancelTurn;

  const setPausedState = useCallback((sessionId: SessionId, paused: boolean) => {
    if (pausedRef.current.has(sessionId) === paused) return;
    const next = new Set(pausedRef.current);
    if (paused) next.add(sessionId);
    else next.delete(sessionId);
    pausedRef.current = next;
    setPausedSessions(next);
  }, []);

  const commit = useCallback(
    (sessionId: SessionId, items: readonly QueuedPrompt[]) => {
      const next = new Map(queuesRef.current);
      if (items.length > 0) next.set(sessionId, items);
      else {
        next.delete(sessionId);
        setPausedState(sessionId, false);
      }
      queuesRef.current = next;
      setQueues(next);
    },
    [setPausedState],
  );

  const flushRef = useRef<() => void>(() => {});

  const pruneClosedSession = useCallback(
    (sessionId: SessionId) => {
      clearGenRef.current.set(sessionId, (clearGenRef.current.get(sessionId) ?? 0) + 1);
      pendingForceSendRef.current.delete(sessionId);
      inFlightRef.current.delete(sessionId);
      setPausedState(sessionId, false);
      if (queuesRef.current.has(sessionId)) {
        commit(sessionId, []);
      }
    },
    [commit, setPausedState],
  );

  const dispatchPrompt = useCallback(
    (sessionId: SessionId, prompt: QueuedPrompt) => {
      const stamped: QueuedPrompt = prompt.id !== undefined ? prompt : { ...prompt, id: ++nextIdRef.current };
      const gen = clearGenRef.current.get(sessionId) ?? 0;
      const flight = ++nextFlightRef.current;
      inFlightRef.current.set(sessionId, flight);
      void sendRef
        .current(sessionId, stamped)
        .catch(() => false)
        .then((ok) => {
          if (inFlightRef.current.get(sessionId) === flight) {
            inFlightRef.current.delete(sessionId);
          }
          if (!mountedRef.current) return;
          if ((clearGenRef.current.get(sessionId) ?? 0) !== gen || !store.getSession(sessionId)) {
            return;
          }
          if (!ok) {
            setPausedState(sessionId, true);
            commit(sessionId, [stamped, ...(queuesRef.current.get(sessionId) ?? [])]);
            return;
          }
          flushRef.current();
        });
    },
    [store, commit, setPausedState],
  );

  const dispatchNext = useCallback(
    (sessionId: SessionId) => {
      const [first, ...rest] = queuesRef.current.get(sessionId) ?? [];
      if (!first) return;
      commit(sessionId, rest);
      dispatchPrompt(sessionId, first);
    },
    [commit, dispatchPrompt],
  );

  const flush = useCallback(() => {
    if (
      pendingForceSendRef.current.size === 0 &&
      queuesRef.current.size === 0 &&
      pausedRef.current.size === 0 &&
      inFlightRef.current.size === 0
    ) {
      return;
    }

    const tracked = new Set<SessionId>([
      ...pendingForceSendRef.current.keys(),
      ...queuesRef.current.keys(),
      ...pausedRef.current,
      ...inFlightRef.current.keys(),
    ]);
    for (const sessionId of tracked) {
      if (!store.getSession(sessionId)) {
        pruneClosedSession(sessionId);
      }
    }

    for (const [sessionId, pending] of [...pendingForceSendRef.current.entries()]) {
      if (inFlightRef.current.has(sessionId)) continue;
      const session = store.getSession(sessionId);
      if (!session) {
        pruneClosedSession(sessionId);
        continue;
      }
      if (!isSessionBusy(session.status)) {
        pendingForceSendRef.current.delete(sessionId);
        setPausedState(sessionId, false);
        dispatchPrompt(sessionId, pending);
      }
    }

    for (const [sessionId, items] of [...queuesRef.current.entries()]) {
      const session = store.getSession(sessionId);
      if (!session) {
        pruneClosedSession(sessionId);
        continue;
      }
      if (items.length === 0 || inFlightRef.current.has(sessionId)) continue;
      if (pausedRef.current.has(sessionId)) continue;
      if (pendingForceSendRef.current.has(sessionId)) continue;
      if (FLUSH_STATUSES.has(session.status)) dispatchNext(sessionId);
    }
  }, [store, dispatchNext, dispatchPrompt, pruneClosedSession, setPausedState]);
  flushRef.current = flush;

  useEffect(() => {
    mountedRef.current = true;
    const offBadges = store.subscribeBadges(flush);
    const offActive = store.subscribeActive(flush);
    const offDrops = store.subscribeTranscriptDrops?.((sessionId) => {
      queueMicrotask(() => {
        if (!mountedRef.current) return;
        if (!store.getSession(sessionId)) {
          pruneClosedSession(sessionId);
        }
      });
    });
    return () => {
      mountedRef.current = false;
      offBadges();
      offActive();
      offDrops?.();
    };
  }, [store, flush, pruneClosedSession]);

  const readQueue = useCallback(
    (sessionId: SessionId): readonly QueuedPrompt[] => queuesRef.current.get(sessionId) ?? [],
    [],
  );

  const enqueue = useCallback(
    (sessionId: SessionId, prompt: QueuedPrompt) => {
      const stamped: QueuedPrompt = prompt.id !== undefined ? prompt : { ...prompt, id: ++nextIdRef.current };
      commit(sessionId, [...(queuesRef.current.get(sessionId) ?? []), stamped]);
      flush();
    },
    [commit, flush],
  );

  const popLast = useCallback(
    (sessionId: SessionId): QueuedPrompt | null => {
      const items = queuesRef.current.get(sessionId) ?? [];
      const last = items[items.length - 1];
      if (!last) return null;
      commit(sessionId, items.slice(0, -1));
      return last;
    },
    [commit],
  );

  const removeAt = useCallback(
    (sessionId: SessionId, index: number, expected?: QueuedPrompt): QueuedPrompt | null => {
      const items = queuesRef.current.get(sessionId) ?? [];
      const resolved = resolveItemIndex(items, index, expected);
      if (resolved === -1) return null;
      const removed = items[resolved]!;
      commit(sessionId, [...items.slice(0, resolved), ...items.slice(resolved + 1)]);
      return removed;
    },
    [commit],
  );

  const move = useCallback(
    (sessionId: SessionId, from: number, to: number, expected?: QueuedPrompt): boolean => {
      const items = queuesRef.current.get(sessionId) ?? [];
      const resolvedFrom = resolveItemIndex(items, from, expected);
      if (resolvedFrom === -1 || to < 0 || to >= items.length || resolvedFrom === to) {
        return false;
      }
      const next = items.slice();
      const [moved] = next.splice(resolvedFrom, 1);
      next.splice(to, 0, moved!);
      commit(sessionId, next);
      return true;
    },
    [commit],
  );

  const clear = useCallback(
    (sessionId: SessionId) => {
      clearGenRef.current.set(sessionId, (clearGenRef.current.get(sessionId) ?? 0) + 1);
      pendingForceSendRef.current.delete(sessionId);
      commit(sessionId, []);
    },
    [commit],
  );

  const isPaused = useCallback(
    (sessionId: SessionId): boolean => {
      if ((queuesRef.current.get(sessionId)?.length ?? 0) === 0) return false;
      if (pausedRef.current.has(sessionId)) return true;
      const status = store.getSession(sessionId)?.status;
      return status !== undefined && !isSessionBusy(status) && !FLUSH_STATUSES.has(status);
    },
    [store],
  );

  const setPaused = useCallback(
    (sessionId: SessionId, paused: boolean) => {
      const items = queuesRef.current.get(sessionId) ?? [];
      if (paused) {
        if (items.length === 0) return;
        setPausedState(sessionId, true);
        return;
      }
      setPausedState(sessionId, false);
      if (items.length === 0 || inFlightRef.current.has(sessionId) || pendingForceSendRef.current.has(sessionId)) {
        return;
      }
      const status = store.getSession(sessionId)?.status;
      if (status !== undefined && !isSessionBusy(status)) {
        dispatchNext(sessionId);
      } else {
        flush();
      }
    },
    [store, setPausedState, dispatchNext, flush],
  );

  const resume = useCallback(
    (sessionId: SessionId): boolean => {
      if ((queuesRef.current.get(sessionId)?.length ?? 0) === 0) return false;
      if (inFlightRef.current.has(sessionId)) return false;
      const status = store.getSession(sessionId)?.status;
      if (status === undefined || isSessionBusy(status)) return false;
      setPausedState(sessionId, false);
      dispatchNext(sessionId);
      return true;
    },
    [store, dispatchNext, setPausedState],
  );

  const sendFirst = useCallback(
    (sessionId: SessionId, prompt: QueuedPrompt): boolean => {
      if (inFlightRef.current.has(sessionId) || pendingForceSendRef.current.has(sessionId)) return false;
      dispatchPrompt(sessionId, prompt);
      return true;
    },
    [dispatchPrompt],
  );

  const clearPendingForceSend = useCallback((sessionId: SessionId) => {
    pendingForceSendRef.current.delete(sessionId);
  }, []);

  const peekHead = useCallback(
    (sessionId: SessionId): QueuedPrompt | undefined => queuesRef.current.get(sessionId)?.[0],
    [],
  );

  const forceSendTarget = useCallback(
    (sessionId: SessionId, target: QueuedPrompt, alreadyCancelled: boolean): boolean => {
      const session = store.getSession(sessionId);
      if (!session) return false;

      const prior = pendingForceSendRef.current.get(sessionId);
      if (prior) {
        pendingForceSendRef.current.delete(sessionId);
        commit(sessionId, [prior, ...(queuesRef.current.get(sessionId) ?? [])]);
      }

      setPausedState(sessionId, false);
      if (!isSessionBusy(session.status) && !inFlightRef.current.has(sessionId)) {
        dispatchPrompt(sessionId, target);
        return true;
      }

      pendingForceSendRef.current.set(sessionId, target);
      if (isSessionBusy(session.status) && !alreadyCancelled) {
        void Promise.resolve(cancelTurnRef.current?.(sessionId)).catch(() => {});
      }
      return true;
    },
    [store, commit, dispatchPrompt, setPausedState],
  );

  const forceSend = useCallback(
    (sessionId: SessionId, prompt?: QueuedPrompt, alreadyCancelled = false): boolean => {
      if (!store.getSession(sessionId)) return false;

      const items = queuesRef.current.get(sessionId) ?? [];
      const target = prompt ?? items[0];
      if (!target) return false;
      if (validateRef.current && !validateRef.current(sessionId, target)) {
        return false;
      }
      if (!prompt) {
        commit(sessionId, items.slice(1));
      }
      return forceSendTarget(sessionId, target, alreadyCancelled);
    },
    [store, commit, forceSendTarget],
  );

  const forceSendAt = useCallback(
    (sessionId: SessionId, index: number, expected?: QueuedPrompt): boolean => {
      if (!store.getSession(sessionId)) return false;
      const items = queuesRef.current.get(sessionId) ?? [];
      const resolved = resolveItemIndex(items, index, expected);
      if (resolved === -1) return false;
      const target = items[resolved]!;
      if (validateRef.current && !validateRef.current(sessionId, target)) {
        return false;
      }
      commit(sessionId, [...items.slice(0, resolved), ...items.slice(resolved + 1)]);
      return forceSendTarget(sessionId, target, false);
    },
    [store, commit, forceSendTarget],
  );

  return {
    queues,
    readQueue,
    isPaused,
    setPaused,
    enqueue,
    popLast,
    removeAt,
    move,
    clear,
    resume,
    sendFirst,
    peekHead,
    forceSend,
    forceSendAt,
    clearPendingForceSend,
  };
}
