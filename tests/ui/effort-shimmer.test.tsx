import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnimationClock } from "../../src/ui/animation-clock.js";
import { resolveModelTheme, ThemeProvider } from "../../src/ui/theme.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Force truecolor output before Ink is imported so rendered ANSI escape codes can be asserted.
process.env.FORCE_COLOR = "3";
process.env.COLORTERM = "truecolor";
process.env.TERM = "xterm-256color";
delete process.env.NO_COLOR;

const { cleanup, render } = await import("ink-testing-library");
const { EffortBar } = await import("../../src/ui/EffortPicker.js");
const {
  ShimmerText,
  shimmerColorAt,
  shimmerStrengthForEffort,
} = await import("../../src/ui/EffortShimmer.js");

const LEVELS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "XHigh" },
];

describe("shimmerStrengthForEffort", () => {
  it("maps low, medium, and undefined to none", () => {
    expect(shimmerStrengthForEffort(undefined)).toBe("none");
    expect(shimmerStrengthForEffort("low")).toBe("none");
    expect(shimmerStrengthForEffort("medium")).toBe("none");
    expect(shimmerStrengthForEffort("")).toBe("none");
  });

  it("maps high to high and xhigh/max to xhigh", () => {
    expect(shimmerStrengthForEffort("high")).toBe("high");
    expect(shimmerStrengthForEffort("HIGH")).toBe("high");
    expect(shimmerStrengthForEffort("xhigh")).toBe("xhigh");
    expect(shimmerStrengthForEffort("max")).toBe("xhigh");
    expect(shimmerStrengthForEffort("MAX")).toBe("xhigh");
  });
});

describe("shimmerColorAt", () => {
  const palette = resolveModelTheme("gemini-4-neon", "xhigh", {
    colorMode: "truecolor",
  }).shimmerPalette;

  it("returns undefined on empty palette (NO_COLOR) or strength none", () => {
    expect(shimmerColorAt([], 0, 0, "high")).toBeUndefined();
    expect(shimmerColorAt([], 2, 1, "xhigh")).toBeUndefined();
    expect(shimmerColorAt(palette, 0, 0, "none")).toBeUndefined();
  });

  it("varies across ticks for high and xhigh, with xhigh stepping stronger/differently", () => {
    const highSeq = [0, 1, 2, 3, 4].map((t) => shimmerColorAt(palette, t, 0, "high"));
    const xhighSeq = [0, 1, 2, 3, 4].map((t) => shimmerColorAt(palette, t, 0, "xhigh"));

    expect(new Set(highSeq).size).toBeGreaterThan(1);
    expect(new Set(xhighSeq).size).toBeGreaterThan(1);
    expect(highSeq).not.toEqual(xhighSeq);
    // xhigh reaches the extremes of the palette (highest contrast)
    expect(xhighSeq).toContain(palette[0]);
    expect(xhighSeq).toContain(palette[palette.length - 1]);
  });

  it("varies across ticks even on a 2-color ansi16 palette", () => {
    const ansiPalette = resolveModelTheme("gemini-4-neon", "xhigh", {
      colorMode: "ansi16",
    }).shimmerPalette;
    expect(ansiPalette).toHaveLength(2);
    const xhighSeq = [0, 1, 2, 3].map((t) => shimmerColorAt(ansiPalette, t, 0, "xhigh"));
    const highSeq = [0, 1, 2, 3].map((t) => shimmerColorAt(ansiPalette, t, 0, "high"));
    expect(new Set(xhighSeq).size).toBe(2);
    expect(new Set(highSeq).size).toBe(2);
    expect(highSeq).not.toEqual(xhighSeq);
  });
});

describe("<EffortBar /> shimmer lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.useRealTimers();
  });

  it("subscribes when on xhigh, changes rendered ANSI colors across ticks, and drops to 0 on medium or unmount", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 100 });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "xhigh", colorMode: "truecolor" },
          React.createElement(EffortBar, {
            levels: LEVELS,
            selectedIndex: 3,
            currentValue: "xhigh",
            modelId: "gemini-4-neon",
            maxWidth: 70,
            clock,
          }),
        ),
        { columns: 70 },
      );
    });

    expect(clock.getSubscriberCount()).toBe(1);
    const frame0 = instance.lastFrame() ?? "";
    expect(frame0).toContain("\x1b[38;2;");

    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    const frame1 = instance.lastFrame() ?? "";
    expect(frame1).not.toBe(frame0);

    // Switching to medium drops subscriber count to 0
    await act(async () => {
      instance.rerender(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "medium", colorMode: "truecolor" },
          React.createElement(EffortBar, {
            levels: LEVELS,
            selectedIndex: 1,
            currentValue: "medium",
            modelId: "gemini-4-neon",
            maxWidth: 70,
            clock,
          }),
        ),
      );
    });
    expect(clock.getSubscriberCount()).toBe(0);

    // Switching back to xhigh resubscribes, and unmounting drops to 0
    await act(async () => {
      instance.rerender(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "xhigh", colorMode: "truecolor" },
          React.createElement(EffortBar, {
            levels: LEVELS,
            selectedIndex: 3,
            currentValue: "xhigh",
            modelId: "gemini-4-neon",
            maxWidth: 70,
            clock,
          }),
        ),
      );
    });
    expect(clock.getSubscriberCount()).toBe(1);

    await act(async () => {
      instance.unmount();
    });
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
  });

  it("renders static text with 0 subscriptions when clock is disabled", async () => {
    const clock = new AnimationClock({ enabled: false, intervalMs: 100 });
    const palette = resolveModelTheme("gemini-4-neon", "xhigh", {
      colorMode: "truecolor",
    }).shimmerPalette;

    let barInst!: ReturnType<typeof render>;
    await act(async () => {
      barInst = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "xhigh", colorMode: "truecolor" },
          React.createElement(EffortBar, {
            levels: LEVELS,
            selectedIndex: 3,
            currentValue: "xhigh",
            modelId: "gemini-4-neon",
            maxWidth: 70,
            clock,
          }),
        ),
        { columns: 70 },
      );
    });
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(barInst.lastFrame()).toContain("xhigh");

    await act(async () => {
      barInst.unmount();
    });

    let textInst!: ReturnType<typeof render>;
    await act(async () => {
      textInst = render(
        React.createElement(ShimmerText, {
          text: "xhigh",
          strength: "xhigh",
          palette,
          fallbackColor: "#FF2E4D",
          clock,
        }),
      );
    });
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(textInst.lastFrame()).toContain("xhigh");
  });
});
