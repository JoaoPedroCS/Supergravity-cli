import path from "node:path";
import { errorMessage } from "../util/guards.js";
import { tryAcquireFileLock, type FileLockOptions } from "./state-lock.js";

type WriteErrorListener = (message: string) => void;

const listeners = new Set<WriteErrorListener>();
/** A failure from before anyone listened (startup), kept for the first listener. */
let unreported: string | null = null;

/** Hear about state files that could not be saved: once per file until it saves again. */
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

/** Default nonblocking backoff schedule (ms) when a per-file lock is contended. */
export const DEFAULT_LOCK_RETRY_DELAYS_MS: readonly number[] = [15, 30, 60, 120, 240];

/** Default bounded timeout (ms) for flushing pending state operations during exit. */
export const DEFAULT_STATE_FLUSH_TIMEOUT_MS = 500;

export interface StateFileTransactionHooks<T> {
  /** Optional test seam invoked inside the lock after reading fresh disk state, before applying ops. */
  afterRead?: (fresh: T) => void;
  /** Optional test seam invoked inside the lock right before writing, after applying ops. */
  beforeWrite?: (next: T) => void;
}

export interface StateFileOptions<T> {
  retryDelaysMs?: readonly number[];
  lockOptions?: FileLockOptions;
  hooks?: StateFileTransactionHooks<T>;
}

export interface StateFile<T, Op> {
  /** Current in-memory state (initial/last-committed state with any pending ops applied). */
  get(): T;
  /**
   * Queue `op`, apply it locally immediately, and attempt a nonblocking locked
   * read-replay-write commit. On lock contention, schedules bounded async retries.
   */
  apply(op: Op): T;
  /** Number of operations currently waiting to be committed to disk. */
  pendingCount(): number;
  /** Attempt one nonblocking commit right now. Returns `true` when no pending ops remain. */
  flushSync(): boolean;
  /**
   * Wait (nonblockingly, bounded by `timeoutMs`) for pending operations to commit.
   * Returns `true` when all pending operations are committed, `false` on timeout or error.
   */
  flush(timeoutMs?: number): Promise<boolean>;
  /** Cancel any scheduled retry timer without discarding pending operations. */
  dispose(): void;
}

export interface CreateStateFileParams<T, Op> {
  filePath: string;
  /** Lenient load used once on startup so a corrupt file never crashes launch. */
  loadInitial: (filePath: string) => T;
  /**
   * Strict load used inside the lock before replaying pending ops.
   * Only `ENOENT` may return an empty state; any other error must throw.
   */
  loadStrict: (filePath: string) => T;
  /** Atomically persist `value` to `filePath` with mode `0o600`. */
  save: (value: T, filePath: string) => void;
  /** Pure reducer applying one operation to a state snapshot. */
  reduce: (state: T, op: Op) => { state: T; changed: boolean };
  /** Optional equality check to preserve reference identity when disk state matches memory. */
  equals?: (a: T, b: T) => boolean;
  options?: StateFileOptions<T>;
}

type CommitOutcome = "committed" | "busy" | "error";

/**
 * Best-effort transactional persistence for local state files (`history.json`,
 * `sessions.json`, `open-sessions.json`). Mutations apply locally immediately,
 * queue as ordered operations, and commit under an exclusive per-file lock by
 * reading fresh disk state, replaying pending operations, and writing atomically.
 */
export function createStateFile<T, Op>({
  filePath,
  loadInitial,
  loadStrict,
  save,
  reduce,
  equals,
  options = {},
}: CreateStateFileParams<T, Op>): StateFile<T, Op> {
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_LOCK_RETRY_DELAYS_MS;
  let currentState: T = loadInitial(filePath);
  const pendingOps: Op[] = [];
  let reportedError = false;
  let retryIndex = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const flushWaiters = new Set<(ok: boolean) => void>();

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
    if (pendingOps.length === 0) {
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
      clearRetryTimer();
      notifyFlushWaiters(true);
      return "committed";
    } catch (error) {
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
    if (pendingOps.length === 0) {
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
      const outcome = tryCommitOnce();
      if (outcome === "busy") {
        scheduleNextRetry();
      }
    }, delay);
    retryTimer.unref?.();
  };

  return {
    get(): T {
      return currentState;
    },
    apply(op: Op): T {
      pendingOps.push(op);
      currentState = reduce(currentState, op).state;
      retryIndex = 0;
      clearRetryTimer();
      const outcome = tryCommitOnce();
      if (outcome === "busy") {
        scheduleNextRetry();
      }
      return currentState;
    },
    pendingCount(): number {
      return pendingOps.length;
    },
    flushSync(): boolean {
      if (pendingOps.length === 0) {
        return true;
      }
      return tryCommitOnce() === "committed";
    },
    flush(timeoutMs: number = DEFAULT_STATE_FLUSH_TIMEOUT_MS): Promise<boolean> {
      if (pendingOps.length === 0) {
        return Promise.resolve(true);
      }
      const immediate = tryCommitOnce();
      if (immediate === "committed") {
        return Promise.resolve(true);
      }
      if (immediate === "error" || timeoutMs <= 0) {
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
          if (settled) return;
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
        deadlineTimer = setTimeout(() => finish(false), timeoutMs);
        pollTimer = setTimeout(poll, pollDelayMs);
      });
    },
    dispose(): void {
      clearRetryTimer();
      notifyFlushWaiters(false);
    },
  };
}
