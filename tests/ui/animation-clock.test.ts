import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { Text } from "ink";
import {
  AnimationClock,
  DEFAULT_ANIMATION_INTERVAL_MS,
  animationsEnabled,
  sharedAnimationClock,
  useAnimationTick,
} from "../../src/ui/animation-clock.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("animationsEnabled", () => {
  it("returns true when color is supported and stdout is a TTY", () => {
    expect(animationsEnabled({ TERM: "xterm-256color" }, true)).toBe(true);
  });

  it("returns false when NO_COLOR is set (non-empty)", () => {
    expect(animationsEnabled({ NO_COLOR: "1", TERM: "xterm-256color" }, true)).toBe(false);
  });

  it("returns false when TERM is dumb", () => {
    expect(animationsEnabled({ TERM: "dumb" }, true)).toBe(false);
  });

  it("returns false when stdout is not a TTY", () => {
    expect(animationsEnabled({ TERM: "xterm-256color" }, false)).toBe(false);
  });
});

describe("AnimationClock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("starts idle with tick 0 and no running timer before any subscriber", () => {
    const clock = new AnimationClock();
    expect(DEFAULT_ANIMATION_INTERVAL_MS).toBe(120);
    expect(clock.isRunning()).toBe(false);
    expect(clock.getTick()).toBe(0);
    expect(clock.getSubscriberCount()).toBe(0);
    expect(sharedAnimationClock).toBeInstanceOf(AnimationClock);
  });

  it("shares one timer across two subscribers and stops when the last unsubscribes", () => {
    const clock = new AnimationClock();
    const listenerA = vi.fn();
    const listenerB = vi.fn();

    const unsubA = clock.subscribe(listenerA);
    const unsubB = clock.subscribe(listenerB);

    expect(clock.getSubscriberCount()).toBe(2);
    expect(clock.isRunning()).toBe(true);

    vi.advanceTimersByTime(360);

    expect(clock.getTick()).toBe(3);
    expect(listenerA).toHaveBeenCalledTimes(3);
    expect(listenerB).toHaveBeenCalledTimes(3);

    unsubA();
    // Unsubscribing twice is a safe no-op.
    unsubA();
    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    unsubB();
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);

    vi.advanceTimersByTime(360);
    expect(clock.getTick()).toBe(3);
  });

  it("never starts a timer and keeps tick at 0 when disabled", () => {
    const clock = new AnimationClock({ enabled: false });
    const listener = vi.fn();

    expect(clock.isEnabled()).toBe(false);
    const unsub = clock.subscribe(listener);

    expect(clock.isRunning()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(clock.getTick()).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    unsub();
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
  });
});

describe("useAnimationTick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function TickProbe({
    active,
    clock,
  }: {
    active: boolean;
    clock: AnimationClock;
  }) {
    const tick = useAnimationTick(active, clock);
    return React.createElement(Text, null, `tick:${tick}`);
  }

  it("does not subscribe when inactive, subscribes when active, and stops on toggle or unmount", async () => {
    const clock = new AnimationClock({ enabled: true });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(
        React.createElement(TickProbe, { active: false, clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(
        React.createElement(TickProbe, { active: true, clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:2");

    await act(async () => {
      instance.rerender(
        React.createElement(TickProbe, { active: false, clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(
        React.createElement(TickProbe, { active: true, clock }),
      );
    });
    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      instance.unmount();
    });
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
  });

  it("returns 0 and does not start a timer when clock is disabled", async () => {
    const clock = new AnimationClock({ enabled: false });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(
        React.createElement(TickProbe, { active: true, clock }),
      );
    });

    expect(clock.isRunning()).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(360);
    });
    expect(clock.getTick()).toBe(0);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.unmount();
    });
  });
});
