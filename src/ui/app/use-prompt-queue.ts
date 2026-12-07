import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionStore } from "../../store/session-store.js";
import type { PromptAttachments, SessionStatus } from "../../types/acp.js";

/** A prompt typed while its session was busy, sent verbatim once the turn ends. */
export interface QueuedPrompt {
  text: string;
  attachments?: PromptAttachments;
}

export type PromptQueues = ReadonlyMap<string, readonly QueuedPrompt[]>;

const RUNNING_STATUSES: ReadonlySet<SessionStatus> = new Set([
  "thinking",
  "working",
  "waiting_approval",
  "waiting_input",
]);
/** A turn that ended normally sends the next queued prompt; any other end pauses the queue. */
const FLUSH_STATUSES: ReadonlySet<SessionStatus> = new Set(["idle", "done"]);

export function isSessionBusy(status: SessionStatus): boolean {
  return RUNNING_STATUSES.has(status);
}

export interface PromptQueue {
  queues: PromptQueues;
  /** Sessions whose queue waits for the user (interrupted, errored or a failed send). */
  isPaused(sessionId: string): boolean;
  enqueue(sessionId: string, prompt: QueuedPrompt): void;
  /** Removes and returns the newest queued prompt, for editing. */
  popLast(sessionId: string): QueuedPrompt | null;
  /** Sends the next queued prompt now if the session is not busy; false when nothing was sent. */
  resume(sessionId: string): boolean;
}

/**
 * Per-session prompt queue. Each session drains on its own (parallel sessions are
 * never serialized behind each other), one prompt per turn, with no added text.
 * `send` resolves `false` when the prompt never reached agy; the prompt then goes
 * back to the front of the queue and the queue pauses.
 */
export function usePromptQueue({
  store,
  send,
}: {
  store: Pick<SessionStore, "getSession" | "subscribeBadges" | "subscribeActive">;
  send: (sessionId: string, prompt: QueuedPrompt) => Promise<boolean>;
}): PromptQueue {
  const [queues, setQueues] = useState<PromptQueues>(() => new Map());
  const queuesRef = useRef<PromptQueues>(queues);
  const inFlightRef = useRef(new Set<string>());
  const pausedRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const sendRef = useRef(send);
  sendRef.current = send;

  const commit = useCallback((sessionId: string, items: readonly QueuedPrompt[]) => {
    const next = new Map(queuesRef.current);
    if (items.length > 0) next.set(sessionId, items);
    else {
      next.delete(sessionId);
      pausedRef.current.delete(sessionId);
    }
    queuesRef.current = next;
    setQueues(next);
  }, []);

  const flushRef = useRef<() => void>(() => {});

  const dispatchNext = useCallback(
    (sessionId: string) => {
      const [first, ...rest] = queuesRef.current.get(sessionId) ?? [];
      if (!first) return;
      commit(sessionId, rest);
      inFlightRef.current.add(sessionId);
      void sendRef
        .current(sessionId, first)
        .catch(() => false)
        .then((ok) => {
          inFlightRef.current.delete(sessionId);
          if (!mountedRef.current) return;
          if (!ok) {
            commit(sessionId, [first, ...(queuesRef.current.get(sessionId) ?? [])]);
            pausedRef.current.add(sessionId);
            return;
          }
          flushRef.current();
        });
    },
    [commit],
  );

  const flush = useCallback(() => {
    for (const [sessionId, items] of queuesRef.current) {
      if (items.length === 0 || inFlightRef.current.has(sessionId)) continue;
      if (pausedRef.current.has(sessionId)) continue;
      const session = store.getSession(sessionId);
      if (!session) {
        commit(sessionId, []);
        continue;
      }
      if (FLUSH_STATUSES.has(session.status)) dispatchNext(sessionId);
    }
  }, [store, commit, dispatchNext]);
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
    (sessionId: string, prompt: QueuedPrompt) => {
      commit(sessionId, [...(queuesRef.current.get(sessionId) ?? []), prompt]);
      // The turn may already have ended between the keypress and this call.
      flush();
    },
    [commit, flush],
  );

  const popLast = useCallback(
    (sessionId: string): QueuedPrompt | null => {
      const items = queuesRef.current.get(sessionId) ?? [];
      const last = items[items.length - 1];
      if (!last) return null;
      commit(sessionId, items.slice(0, -1));
      return last;
    },
    [commit],
  );

  const isPaused = useCallback(
    (sessionId: string): boolean => {
      if ((queuesRef.current.get(sessionId)?.length ?? 0) === 0) return false;
      if (pausedRef.current.has(sessionId)) return true;
      const status = store.getSession(sessionId)?.status;
      return status !== undefined && !isSessionBusy(status) && !FLUSH_STATUSES.has(status);
    },
    [store],
  );

  const resume = useCallback(
    (sessionId: string): boolean => {
      if ((queuesRef.current.get(sessionId)?.length ?? 0) === 0) return false;
      if (inFlightRef.current.has(sessionId)) return false;
      const status = store.getSession(sessionId)?.status;
      if (status === undefined || isSessionBusy(status)) return false;
      pausedRef.current.delete(sessionId);
      dispatchNext(sessionId);
      return true;
    },
    [store, dispatchNext],
  );

  return { queues, isPaused, enqueue, popLast, resume };
}
