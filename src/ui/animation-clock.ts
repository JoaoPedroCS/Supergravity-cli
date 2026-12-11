import { useCallback, useSyncExternalStore } from "react";
import { resolveColorMode } from "./theme.js";

export const DEFAULT_ANIMATION_INTERVAL_MS = 120;

interface CachedAnimationsCheck {
  reducedMotion: string | undefined;
  forceColor: string | undefined;
  noColor: string | undefined;
  term: string | undefined;
  colorterm: string | undefined;
  isTTY: boolean;
  result: boolean;
}

let cachedAnimationsCheck: CachedAnimationsCheck | null = null;

/**
 * Determine whether terminal animations should run for the given environment and TTY state.
 */
export function animationsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY),
): boolean {
  const reducedMotion = env.SUPERGRAVITY_REDUCED_MOTION;
  const forceColor = env.FORCE_COLOR;
  const noColor = env.NO_COLOR;
  const term = env.TERM;
  const colorterm = env.COLORTERM;
  if (
    cachedAnimationsCheck !== null &&
    cachedAnimationsCheck.isTTY === isTTY &&
    cachedAnimationsCheck.reducedMotion === reducedMotion &&
    cachedAnimationsCheck.forceColor === forceColor &&
    cachedAnimationsCheck.noColor === noColor &&
    cachedAnimationsCheck.term === term &&
    cachedAnimationsCheck.colorterm === colorterm
  ) {
    return cachedAnimationsCheck.result;
  }
  const result =
    isTTY && reducedMotion !== "1" && reducedMotion !== "true" && resolveColorMode(env) !== "none";
  cachedAnimationsCheck = {
    reducedMotion,
    forceColor,
    noColor,
    term,
    colorterm,
    isTTY,
    result,
  };
  return result;
}

export interface AnimationClockOptions {
  intervalMs?: number;
  enabled?: boolean | (() => boolean);
}

/**
 * Shared auto-stopping animation clock that runs a single interval only while subscribed and enabled.
 */
export class AnimationClock {
  private readonly intervalMs: number;
  private readonly enabled: boolean | (() => boolean);
  private readonly listeners = new Set<() => void>();
  private tick = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: AnimationClockOptions = {}) {
    this.intervalMs = options.intervalMs ?? DEFAULT_ANIMATION_INTERVAL_MS;
    this.enabled = options.enabled ?? true;
  }

  isEnabled(): boolean {
    return typeof this.enabled === "function"
      ? Boolean(this.enabled())
      : Boolean(this.enabled);
  }

  getTick(): number {
    return this.tick;
  }

  getSubscriberCount(): number {
    return this.listeners.size;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  /** Start or stop the timer after `enabled` changed, and let subscribers re-read the tick. */
  sync(): void {
    const wasRunning = this.timer !== null;
    if (this.listeners.size > 0 && this.isEnabled()) {
      this.start();
    } else {
      this.stop();
    }
    if (wasRunning !== (this.timer !== null)) {
      for (const listener of this.listeners) {
        listener();
      }
    }
  }

  subscribe(listener: () => void): () => void {
    let unsubscribed = false;
    this.listeners.add(listener);
    if (this.listeners.size === 1 && this.isEnabled()) {
      this.start();
    }

    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stop();
      }
    };
  }

  private start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      this.tick += 1;
      for (const listener of this.listeners) {
        listener();
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  private stop(): void {
    if (this.timer === null) {
      return;
    }
    clearInterval(this.timer);
    this.timer = null;
  }
}

let reducedMotionPreferred = false;

export const sharedAnimationClock = new AnimationClock({
  enabled: () =>
    !reducedMotionPreferred &&
    animationsEnabled(process.env, Boolean(process.stdout.isTTY)),
});

/** Apply the `reducedMotion` setting to the shared clock. */
export function setReducedMotion(reduced: boolean): void {
  reducedMotionPreferred = reduced;
  sharedAnimationClock.sync();
}

/**
 * Subscribe to the animation clock while `active`. The clock's timer runs only while it is
 * enabled, so a disabled clock costs nothing, and turning it back on resumes every subscriber.
 * Returns `0` when inactive or disabled.
 */
export function useAnimationTick(
  active: boolean,
  clock: AnimationClock = sharedAnimationClock,
): number {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!active) {
        return () => {};
      }
      return clock.subscribe(onStoreChange);
    },
    [clock, active],
  );

  const getSnapshot = useCallback(
    () => (active && clock.isEnabled() ? clock.getTick() : 0),
    [clock, active],
  );

  return useSyncExternalStore(subscribe, getSnapshot, () => 0);
}
