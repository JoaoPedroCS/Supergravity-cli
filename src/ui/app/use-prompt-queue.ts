import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionId } from "../../domain/ids.js";
import type { SessionStore } from "../../store/session-store.js";
import { isSessionBusy } from "../../store/session-transitions.js";
import type { PromptAttachments, SessionStatus } from "../../types/acp.js";

export interface QueuedPrompt {
  text: string;
  attachments?: PromptAttachments;
}

export type PromptQueues = ReadonlyMap<SessionId, readonly QueuedPrompt[]>;

const FLUSH_STATUSES: ReadonlySet<SessionStatus> = new Set(["idle", "done"]);

export { isSessionBusy };

export interface PromptQueue {
  queues: PromptQueues;
  isPaused(sessionId: SessionId): boolean;
  enqueue(sessionId: SessionId, prompt: QueuedPrompt): void;
  popLast(sessionId: SessionId): QueuedPrompt | null;
  resume(sessionId: SessionId): boolean;
  sendFirst(sessionId: SessionId, prompt: QueuedPrompt): boolean;
  peekHead(sessionId: SessionId): QueuedPrompt | undefined;
  forceSend(sessionId: SessionId, prompt?: QueuedPrompt, alreadyCancelled?: boolean): boolean;
  clearPendingForceSend(sessionId: SessionId): void;
}

export function usePromptQueue({
  store,
  send,
  cancelTurn,
}: {
  store: Pick<SessionStore, "getSession" | "subscribeBadges" | "subscribeActive">;
  send: (sessionId: SessionId, prompt: QueuedPrompt) => Promise<boolean>;
  cancelTurn?: (sessionId: SessionId) => Promise<void> | void;
}): PromptQueue {
  const [queues, setQueues] = useState<PromptQueues>(() => new Map());
  const queuesRef = useRef<PromptQueues>(queues);
  const [pausedSessions, setPausedSessions] = useState<ReadonlySet<SessionId>>(() => new Set());
  const pausedRef = useRef<ReadonlySet<SessionId>>(pausedSessions);
  const inFlightRef = useRef(new Set<SessionId>());
  const pendingForceSendRef = useRef<Map<SessionId, QueuedPrompt>>(new Map());
  const mountedRef = useRef(true);
  const sendRef = useRef(send);
  sendRef.current = send;
  const cancelTurnRef = useRef(cancelTurn);
  cancelTurnRef.current = cancelTurn;

  const setPaused = useCallback((sessionId: SessionId, paused: boolean) => {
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
        setPaused(sessionId, false);
      }
      queuesRef.current = next;
      setQueues(next);
    },
    [setPaused],
  );

  const flushRef = useRef<() => void>(() => {});

  const dispatchPrompt = useCallback(
    (sessionId: SessionId, prompt: QueuedPrompt) => {
      inFlightRef.current.add(sessionId);
      void sendRef
        .current(sessionId, prompt)
        .catch(() => false)
        .then((ok) => {
          inFlightRef.current.delete(sessionId);
          if (!mountedRef.current) return;
          if (!ok) {
            setPaused(sessionId, true);
            commit(sessionId, [prompt, ...(queuesRef.current.get(sessionId) ?? [])]);
            return;
          }
          flushRef.current();
        });
    },
    [commit, setPaused],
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
    if (pendingForceSendRef.current.size === 0 && queuesRef.current.size === 0) {
      return;
    }

    for (const [sessionId, pending] of [...pendingForceSendRef.current.entries()]) {
      if (inFlightRef.current.has(sessionId)) continue;
      const session = store.getSession(sessionId);
      if (!session) {
        pendingForceSendRef.current.delete(sessionId);
        continue;
      }
      if (!isSessionBusy(session.status)) {
        pendingForceSendRef.current.delete(sessionId);
        setPaused(sessionId, false);
        dispatchPrompt(sessionId, pending);
      }
    }

    for (const [sessionId, items] of queuesRef.current) {
      if (items.length === 0 || inFlightRef.current.has(sessionId)) continue;
      if (pausedRef.current.has(sessionId)) continue;
      if (pendingForceSendRef.current.has(sessionId)) continue;
      const session = store.getSession(sessionId);
      if (!session) {
        commit(sessionId, []);
        continue;
      }
      if (FLUSH_STATUSES.has(session.status)) dispatchNext(sessionId);
    }
  }, [store, commit, dispatchNext, dispatchPrompt, setPaused]);
  flushRef.current = flush;

  useEffect(() => {
    mountedRef.current = true;
    const offBadges = store.subscribeBadges(flush);
    const offActive = store.subscribeActive(flush);
    return () => {
      mountedRef.current = false;
      offBadges();
      offActive();
    };
  }, [store, flush]);

  const enqueue = useCallback(
    (sessionId: SessionId, prompt: QueuedPrompt) => {
      commit(sessionId, [...(queuesRef.current.get(sessionId) ?? []), prompt]);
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

  const isPaused = useCallback(
    (sessionId: SessionId): boolean => {
      if ((queues.get(sessionId)?.length ?? 0) === 0) return false;
      if (pausedSessions.has(sessionId)) return true;
      const status = store.getSession(sessionId)?.status;
      return status !== undefined && !isSessionBusy(status) && !FLUSH_STATUSES.has(status);
    },
    [queues, pausedSessions, store],
  );

  const resume = useCallback(
    (sessionId: SessionId): boolean => {
      if ((queuesRef.current.get(sessionId)?.length ?? 0) === 0) return false;
      if (inFlightRef.current.has(sessionId)) return false;
      const status = store.getSession(sessionId)?.status;
      if (status === undefined || isSessionBusy(status)) return false;
      setPaused(sessionId, false);
      dispatchNext(sessionId);
      return true;
    },
    [store, dispatchNext, setPaused],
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

  const forceSend = useCallback(
    (sessionId: SessionId, prompt?: QueuedPrompt, alreadyCancelled = false): boolean => {
      const session = store.getSession(sessionId);
      if (!session) return false;

      let target = prompt;
      if (!target) {
        const [head, ...rest] = queuesRef.current.get(sessionId) ?? [];
        if (!head) return false;
        target = head;
        commit(sessionId, rest);
      }

      const prior = pendingForceSendRef.current.get(sessionId);
      if (prior) {
        pendingForceSendRef.current.delete(sessionId);
        commit(sessionId, [prior, ...(queuesRef.current.get(sessionId) ?? [])]);
      }

      setPaused(sessionId, false);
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
    [store, commit, dispatchPrompt, setPaused],
  );

  return {
    queues,
    isPaused,
    enqueue,
    popLast,
    resume,
    sendFirst,
    peekHead,
    forceSend,
    clearPendingForceSend,
  };
}
