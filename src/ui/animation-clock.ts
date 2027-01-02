import { useCallback, useSyncExternalStore } from "react";
import { resolveColorMode } from "./theme.js";

export const DEFAULT_ANIMATION_INTERVAL_MS = 120;

export function animationsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY),
): boolean {
  const reducedMotion = env.SUPERGRAVITY_REDUCED_MOTION;
  return isTTY && reducedMotion !== "1" && reducedMotion !== "true" && resolveColorMode(env) !== "none";
}

export interface AnimationClockOptions {
  intervalMs?: number;
  enabled?: boolean | (() => boolean);
}

export class AnimationClock {
  private readonly intervalMs: number;
  private readonly enabled: boolean | (() => boolean);
  private readonly listeners = new Set<() => void>();
  private timed = 0;
  private cadence = 0;
  private tick = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: AnimationClockOptions = {}) {
    this.intervalMs = options.intervalMs ?? DEFAULT_ANIMATION_INTERVAL_MS;
    this.enabled = options.enabled ?? true;
  }

  isEnabled(): boolean {
    return typeof this.enabled === "function" ? Boolean(this.enabled()) : Boolean(this.enabled);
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

  sync(): void {
    const previous = this.cadence;
    this.schedule();
    if (previous !== this.cadence) for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void, timed = false): () => void {
    this.listeners.add(listener);
    if (timed) this.timed++;
    this.schedule();
    return () => {
      if (!this.listeners.delete(listener)) return;
      if (timed) this.timed--;
      this.schedule();
    };
  }

  private schedule(): void {
    const interval = this.listeners.size === 0 ? 0 : this.isEnabled() ? this.intervalMs : this.timed ? 1000 : 0;
    if (interval === this.cadence) return;
    this.stop();
    this.cadence = interval;
    if (!interval) return;
    this.timer = setInterval(() => {
      this.tick += 1;
      for (const listener of this.listeners) {
        listener();
      }
    }, interval);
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
  enabled: () => !reducedMotionPreferred && animationsEnabled(process.env, Boolean(process.stdout.isTTY)),
});

export function setReducedMotion(reduced: boolean): void {
  reducedMotionPreferred = reduced;
  sharedAnimationClock.sync();
}

export function useAnimationTick(
  animate: boolean,
  clock: AnimationClock = sharedAnimationClock,
  startedAt?: number,
): number {
  const timed = startedAt !== undefined;
  const active = animate || timed;
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!active) {
        return () => {};
      }
      return clock.subscribe(onStoreChange, timed);
    },
    [clock, active, timed],
  );

  const getSnapshot = useCallback(
    () => (animate && clock.isEnabled() ? clock.getTick() : startedAt === undefined ? 0 : elapsedSeconds(startedAt)),
    [clock, animate, startedAt],
  );

  return useSyncExternalStore(subscribe, getSnapshot, () => 0);
}

export function elapsedSeconds(startedAt: number) {
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
}
