import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import {
  Mascot,
  MASCOT_CLICK_BURST_TICKS,
  getAbsoluteBoxRect,
  isClickInsideRect,
} from "../../src/mascot/Mascot.js";
import { MASCOT_SPRITES } from "../../src/mascot/sprites.generated.js";
import { AnimationClock } from "../../src/ui/animation-clock.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");
const normalizeFrame = (frame: string): string =>
  frame
    .split("\n")
    .map((line) => stripAnsi(line).trimEnd())
    .join("\n");

describe("getAbsoluteBoxRect & isClickInsideRect", () => {
  it("returns null for null node or node without yogaNode", () => {
    expect(getAbsoluteBoxRect(null)).toBeNull();
  });

  it("converts 1-based SGR coordinates to 0-based and checks bounds", () => {
    const rect = { left: 2, top: 1, width: 18, height: 13 };
    // Inside: 1-based (3, 2) -> 0-based (2, 1)
    expect(isClickInsideRect({ x: 3, y: 2 }, rect)).toBe(true);
    // Bottom-right inclusive: 0-based (19, 13) -> 1-based (20, 14)
    expect(isClickInsideRect({ x: 20, y: 14 }, rect)).toBe(true);
    // Outside: left/top/right/bottom
    expect(isClickInsideRect({ x: 2, y: 2 }, rect)).toBe(false);
    expect(isClickInsideRect({ x: 3, y: 1 }, rect)).toBe(false);
    expect(isClickInsideRect({ x: 21, y: 14 }, rect)).toBe(false);
    expect(isClickInsideRect({ x: 20, y: 15 }, rect)).toBe(false);
  });
});

describe("<Mascot /> animation & click burst", () => {
  const originalColorterm = process.env.COLORTERM;

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.COLORTERM = "truecolor";
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.useRealTimers();
    if (originalColorterm === undefined) {
      delete process.env.COLORTERM;
    } else {
      process.env.COLORTERM = originalColorterm;
    }
  });

  it("renders static frame 0 with 0 clock subscribers when idle", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 120 });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(Mascot, { state: "idle", variant: "small", clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(normalizeFrame(instance.lastFrame() ?? "")).toBe(
      normalizeFrame(MASCOT_SPRITES.idle.small.truecolor[0]!),
    );
  });

  it("subscribes when working, advances through flowing-gas frames, and unsubscribes on idle", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 120 });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(Mascot, { state: "working", variant: "small", clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);
    const frame0 = instance.lastFrame() ?? "";

    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    const frame1 = instance.lastFrame() ?? "";
    expect(frame1).not.toBe(frame0);

    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    const frame2 = instance.lastFrame() ?? "";
    expect(frame2).not.toBe(frame1);
    expect(frame2).not.toBe(frame0);

    await act(async () => {
      instance.rerender(
        React.createElement(Mascot, { state: "idle", variant: "small", clock }),
      );
    });
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(normalizeFrame(instance.lastFrame() ?? "")).toBe(
      normalizeFrame(MASCOT_SPRITES.idle.small.truecolor[0]!),
    );
  });

  it("animates for MASCOT_CLICK_BURST_TICKS on SGR left-click inside rect, then stops", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 120 });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { paddingLeft: 2, paddingTop: 1 },
          React.createElement(Mascot, {
            state: "idle",
            variant: "small",
            mouseEnabled: true,
            clock,
          }),
        ),
      );
    });

    expect(clock.getSubscriberCount()).toBe(0);
    const initialFrame = instance.lastFrame() ?? "";

    // Mascot box is at 0-based (2, 1) -> 1-based (3, 2)
    await act(async () => {
      instance.stdin.write("\x1b[<0;5;4M");
    });

    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(instance.lastFrame() ?? "").not.toBe(initialFrame);
    expect(clock.getSubscriberCount()).toBe(1);

    // Advance remaining ticks to reach MASCOT_CLICK_BURST_TICKS
    await act(async () => {
      vi.advanceTimersByTime(120 * (MASCOT_CLICK_BURST_TICKS - 1));
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame() ?? "").toBe(initialFrame);
  });

  it("ignores clicks outside the mascot rect or when mouseEnabled is false", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 120 });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { paddingLeft: 2, paddingTop: 1 },
          React.createElement(Mascot, {
            state: "idle",
            variant: "small",
            mouseEnabled: true,
            clock,
          }),
        ),
      );
    });

    // Outside rect (0-based 0,0 -> 1-based 1,1)
    await act(async () => {
      instance.stdin.write("\x1b[<0;1;1M");
    });
    expect(clock.getSubscriberCount()).toBe(0);

    // Now disable mouse
    await act(async () => {
      instance.rerender(
        React.createElement(
          Box,
          { paddingLeft: 2, paddingTop: 1 },
          React.createElement(Mascot, {
            state: "idle",
            variant: "small",
            mouseEnabled: false,
            clock,
          }),
        ),
      );
    });

    // Click inside rect while mouseEnabled=false
    await act(async () => {
      instance.stdin.write("\x1b[<0;5;4M");
    });
    expect(clock.getSubscriberCount()).toBe(0);
  });

  it("stays on frame 0 with 0 subscriptions when clock is disabled (NO_COLOR / non-TTY)", async () => {
    const disabledClock = new AnimationClock({ enabled: false, intervalMs: 120 });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(Mascot, {
          state: "working",
          variant: "small",
          mouseEnabled: true,
          clock: disabledClock,
        }),
      );
    });

    expect(disabledClock.getSubscriberCount()).toBe(0);
    expect(disabledClock.isRunning()).toBe(false);
    const frame0 = normalizeFrame(MASCOT_SPRITES.idle.small.truecolor[0]!);
    expect(normalizeFrame(instance.lastFrame() ?? "")).toBe(frame0);

    await act(async () => {
      instance.stdin.write("\x1b[<0;2;2M");
      vi.advanceTimersByTime(600);
    });
    expect(disabledClock.getSubscriberCount()).toBe(0);
    expect(normalizeFrame(instance.lastFrame() ?? "")).toBe(frame0);
  });
});
