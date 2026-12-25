export interface WaitForQuietOutputOptions {
  quietMs?: number;
  pollMs?: number;
  timeoutMs?: number;
}

export interface PollUntilOptions {
  timeoutMs: number;
  intervalMs?: number;
  signal?: AbortSignal;
  subscribe?: (wake: () => void) => () => void;
  nextDelayMs?: (defaultIntervalMs: number) => number;
  onTimeout: () => Error;
  onAbort?: () => Error;
}

const DEFAULT_QUIET_MS = 200;
const DEFAULT_POLL_MS = 25;
const DEFAULT_QUIET_TIMEOUT_MS = 5000;
const DEFAULT_RESIZE_PACE_MS = 12;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Waits until a monotonically growing byte/character counter stays unchanged for `quietMs`.
 */
export async function waitForQuietOutput(
  getLength: () => number,
  options: WaitForQuietOutputOptions = {},
): Promise<void> {
  const quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUIET_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let lastLength = getLength();
  let lastChange = Date.now();
  while (Date.now() - lastChange < quietMs) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`output never went quiet within ${timeoutMs} ms`);
    }
    await delay(Math.min(pollMs, remaining));
    const length = getLength();
    if (length !== lastLength) {
      lastLength = length;
      lastChange = Date.now();
    }
  }
}

/**
 * Deliberate pacing between rapid PTY resize ioctls so intermediate SIGWINCH deliveries are not coalesced.
 */
export function paceResizeStep(delayMs: number = DEFAULT_RESIZE_PACE_MS): Promise<void> {
  return delay(delayMs);
}

/**
 * Polls `fn` until it returns a defined value or `timeoutMs` elapses.
 */
function delayOrWake(
  ms: number,
  signal: AbortSignal | undefined,
  setWake: (fn: (() => void) | null) => void,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setWake(null);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    timer.unref?.();
    setWake(finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function pollUntil<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  options: PollUntilOptions,
): Promise<T> {
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + options.timeoutMs;
  const abortError = (): Error => {
    if (options.onAbort) return options.onAbort();
    if (options.signal?.reason instanceof Error) return options.signal.reason;
    return new Error("Polling aborted");
  };
  let woken = false;
  let wakeCurrentWait: (() => void) | null = null;
  const unsubscribe = options.subscribe?.(() => {
    woken = true;
    wakeCurrentWait?.();
  });
  try {
    while (true) {
      if (options.signal?.aborted) {
        throw abortError();
      }
      woken = false;
      const result = await fn();
      if (result !== undefined) {
        return result;
      }
      if (options.signal?.aborted) {
        throw abortError();
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw options.onTimeout();
      }
      if (woken) {
        continue;
      }
      const stepMs = options.nextDelayMs ? options.nextDelayMs(intervalMs) : intervalMs;
      await delayOrWake(Math.min(stepMs, remaining), options.signal, (fnWake) => {
        wakeCurrentWait = fnWake;
      });
    }
  } finally {
    unsubscribe?.();
  }
}

/**
 * Bounds an awaited control-channel promise with a clear deadline error and cleans up its timer.
 */
export async function withControlDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
