import path from "node:path";
import { errorMessage } from "../util/guards.js";
import { tryAcquireFileLock, type FileLockOptions } from "./state-lock.js";

type WriteErrorListener = (message: string) => void;

const listeners = new Set<WriteErrorListener>();
let unreported: string | null = null;

export function onStateWriteError(listener: WriteErrorListener): () => void {
  listeners.add(listener);
  if (unreported !== null) {
    const message = unreported;
    unreported = null;
    listener(message);
  }
  return () => {
    listeners.delete(listener);
  };
}

function report(message: string): void {
  if (listeners.size === 0) {
    unreported = message;
    return;
  }
  for (const listener of listeners) listener(message);
}

export const DEFAULT_LOCK_RETRY_DELAYS_MS: readonly number[] = [15, 30, 60, 120, 240];

export const DEFAULT_STATE_FLUSH_TIMEOUT_MS = 500;

export const DEFAULT_SCHEDULED_COMMIT_DELAY_MS = 25;

export interface StateFileTransactionHooks<T> {
  afterRead?: (fresh: T) => void;
  beforeWrite?: (next: T) => void;
}

export interface StateFileOptions<T> {
  commitDelayMs?: number;
  retryDelaysMs?: readonly number[];
  lockOptions?: FileLockOptions;
  hooks?: StateFileTransactionHooks<T>;
}

export interface StateFile<T, Op> {
  get(): T;
  apply(op: Op): T;
  pendingCount(): number;
  flushSync(): boolean;
  flush(timeoutMs?: number): Promise<boolean>;
  dispose(): void;
}

export interface CreateStateFileParams<T, Op> {
  filePath: string;
  loadInitial: (filePath: string) => T;
  loadStrict: (filePath: string) => T;
  save: (value: T, filePath: string) => void;
  reduce: (state: T, op: Op) => { state: T; changed: boolean };
  equals?: (a: T, b: T) => boolean;
  options?: StateFileOptions<T>;
}

type CommitOutcome = "committed" | "busy" | "error";

export function createStateFile<T, Op>({
  filePath,
  loadInitial,
  loadStrict,
  save,
  reduce,
  equals,
  options = {},
}: CreateStateFileParams<T, Op>): StateFile<T, Op> {
  const commitDelayMs = Math.max(0, options.commitDelayMs ?? 0);
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS;
  let currentState: T = loadInitial(filePath);
  const pendingOps: Op[] = [];
  let reportedError = false;
  let disposed = false;
  let retryIndex = 0;
  let commitTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const flushWaiters = new Set<(ok: boolean) => void>();

  const clearCommitTimer = (): void => {
    if (commitTimer !== null) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
  };

  const clearRetryTimer = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const notifyFlushWaiters = (ok: boolean): void => {
    if (flushWaiters.size === 0) return;
    const waiters = Array.from(flushWaiters);
    flushWaiters.clear();
    for (const resolve of waiters) resolve(ok);
  };

  const reportOnce = (detail: string): void => {
    if (reportedError) return;
    reportedError = true;
    report(`Couldn't save ${path.basename(filePath)}, so its changes last only until sgy exits: ${detail}`);
  };

  const tryCommitOnce = (): CommitOutcome => {
    if (disposed) {
      return pendingOps.length === 0 ? "committed" : "error";
    }
    if (pendingOps.length === 0) {
      clearCommitTimer();
      clearRetryTimer();
      return "committed";
    }
    let lockHandle: ReturnType<typeof tryAcquireFileLock> | null = null;
    try {
      lockHandle = tryAcquireFileLock(filePath, options.lockOptions);
      if (lockHandle.status === "busy") {
        return "busy";
      }
      const fresh = loadStrict(filePath);
      options.hooks?.afterRead?.(fresh);
      let next = fresh;
      let anyChanged = false;
      for (const op of pendingOps) {
        const result = reduce(next, op);
        next = result.state;
        if (result.changed) {
          anyChanged = true;
        }
      }
      if (anyChanged) {
        options.hooks?.beforeWrite?.(next);
        save(next, filePath);
      }
      pendingOps.length = 0;
      if (!equals || !equals(currentState, next)) {
        currentState = next;
      }
      reportedError = false;
      retryIndex = 0;
      clearCommitTimer();
      clearRetryTimer();
      notifyFlushWaiters(true);
      return "committed";
    } catch (error) {
      clearCommitTimer();
      clearRetryTimer();
      reportOnce(errorMessage(error));
      return "error";
    } finally {
      if (lockHandle?.status === "acquired") {
        lockHandle.handle.release();
      }
    }
  };

  const scheduleNextRetry = (): void => {
    clearRetryTimer();
    if (disposed || pendingOps.length === 0) {
      return;
    }
    if (retryIndex >= retryDelaysMs.length) {
      reportOnce("state file lock is held by another process");
      return;
    }
    const delay = retryDelaysMs[retryIndex]!;
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (disposed) return;
      const outcome = tryCommitOnce();
      if (outcome === "busy") {
        scheduleNextRetry();
      }
    }, delay);
    retryTimer.unref?.();
  };

  const scheduleDeferredCommit = (): void => {
    if (disposed || commitTimer !== null || pendingOps.length === 0) {
      return;
    }
    commitTimer = setTimeout(() => {
      commitTimer = null;
      if (disposed) return;
      const outcome = tryCommitOnce();
      if (outcome === "busy") {
        scheduleNextRetry();
      }
    }, commitDelayMs);
    commitTimer.unref?.();
  };

  return {
    get(): T {
      return currentState;
    },
    apply(op: Op): T {
      currentState = reduce(currentState, op).state;
      if (disposed) {
        return currentState;
      }
      pendingOps.push(op);
      retryIndex = 0;
      clearRetryTimer();
      if (commitDelayMs > 0) {
        scheduleDeferredCommit();
      } else {
        const outcome = tryCommitOnce();
        if (outcome === "busy") {
          scheduleNextRetry();
        }
      }
      return currentState;
    },
    pendingCount(): number {
      return pendingOps.length;
    },
    flushSync(): boolean {
      if (disposed) {
        return pendingOps.length === 0;
      }
      clearCommitTimer();
      clearRetryTimer();
      if (pendingOps.length === 0) {
        return true;
      }
      const outcome = tryCommitOnce();
      if (outcome === "busy") {
        scheduleNextRetry();
      }
      return outcome === "committed";
    },
    flush(timeoutMs: number = DEFAULT_STATE_FLUSH_TIMEOUT_MS): Promise<boolean> {
      if (disposed) {
        return Promise.resolve(pendingOps.length === 0);
      }
      clearCommitTimer();
      clearRetryTimer();
      if (pendingOps.length === 0) {
        return Promise.resolve(true);
      }
      const immediate = tryCommitOnce();
      if (immediate === "committed") {
        return Promise.resolve(true);
      }
      if (immediate === "error" || timeoutMs <= 0) {
        if (immediate === "busy") {
          scheduleNextRetry();
        }
        return Promise.resolve(false);
      }

      return new Promise<boolean>((resolve) => {
        let settled = false;
        let pollTimer: ReturnType<typeof setTimeout> | null = null;
        let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
        const pollDelayMs = Math.max(5, Math.min(retryDelaysMs[0] ?? 15, 25));

        const finish = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          if (pollTimer !== null) clearTimeout(pollTimer);
          if (deadlineTimer !== null) clearTimeout(deadlineTimer);
          flushWaiters.delete(onCommitted);
          resolve(ok);
        };

        const onCommitted = (ok: boolean): void => finish(ok);
        flushWaiters.add(onCommitted);

        const poll = (): void => {
          if (settled || disposed) return;
          const outcome = tryCommitOnce();
          if (outcome === "committed") {
            finish(true);
            return;
          }
          if (outcome === "error") {
            finish(false);
            return;
          }
          pollTimer = setTimeout(poll, pollDelayMs);
        };

        // Keep explicit flush timers referenced so Node stays alive through completion
        // or deadline even when no other handles remain (ordinary retry timers stay unref).
        deadlineTimer = setTimeout(() => {
          finish(false);
          if (
            !disposed &&
            pendingOps.length > 0 &&
            commitTimer === null &&
            retryTimer === null &&
            flushWaiters.size === 0
          ) {
            scheduleNextRetry();
          }
        }, timeoutMs);
        pollTimer = setTimeout(poll, pollDelayMs);
      });
    },
    dispose(): void {
      disposed = true;
      clearCommitTimer();
      clearRetryTimer();
      notifyFlushWaiters(false);
    },
  };
}
